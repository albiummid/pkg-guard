# Publishing

Releases publish to three registries from `.github/workflows/release.yml`:

- **VS Code Marketplace**, used by Microsoft's VS Code.
- **Open VSX**, used by Cursor, VSCodium, Windsurf and other VS Code forks.
- **JetBrains Marketplace**, for the `albiummid.pkg-guard` plugin (IntelliJ IDEA, WebStorm and other JetBrains IDEs).

The VS Code extension uses the publisher/namespace `albiummid` (`publisher` in `platforms/vscode/package.json`).

## Terms

Three kinds of build are published. Testers' install steps for each are in the [tester guide](tester-guide.md).

- **Release**: a final version `x.y.z`, tagged `vx.y.z`. `pnpm cli release patch|minor|major --push` makes it. It gets a GitHub release with the `.vsix`, the JetBrains `.zip` and `SHA256SUMS.txt`, and it is published to the three marketplaces above (see [Releasing](#releasing)).
- **Release candidate**: a preview `x.y.z-rc.N`, tagged `vx.y.z-rc.N`, of the next minor version. `pnpm cli release rc --push` makes it. It gets a GitHub prerelease with the same files, `CHANGELOG.md` is not changed, and nothing reaches a marketplace (see [Release candidates](#release-candidates)).
- **Next build**: the rolling `next` prerelease, version `<last release>+1 patch -next.<run number>` (for example `0.1.4-next.57` after `v0.1.3`). `.github/workflows/next.yml` builds it from every passing CI run on `master` and replaces its files and its `next` tag. It gets the same files and nothing reaches a marketplace (see [Next builds](#next-builds)).

## One-time setup

### VS Code Marketplace
CI publishes with [Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) (`vsce publish --oidc`): GitHub's OIDC token is exchanged for a short-lived Marketplace credential, so there is no PAT or secret to store or rotate.

1. Create the publisher `albiummid` at https://marketplace.visualstudio.com/manage.
2. Open the publisher, select **Trusted Publishing**, expand **Create**, and enter:
   - Repository owner: `albiummid`
   - Repository: `pkg-guard`
   - Workflow: `release.yml`
   - Environment: leave empty

Without a policy, the `publish-marketplace` job fails (it does not skip). For a one-off manual publish, use `pnpm exec vsce login albiummid` with a PAT, or upload the `.vsix` on the publisher page.

### Open VSX
1. Sign in at https://open-vsx.org with GitHub, then link your Eclipse account and sign the Publisher Agreement (Settings > Profile).
2. Create an access token under Settings > Access Tokens.
3. Create the namespace once: `pnpm exec ovsx create-namespace albiummid --pat <token>`.
4. Add the token as the repo secret `OVSX_PAT`.

Check the token locally with `pnpm exec ovsx verify-pat albiummid`.

### JetBrains Marketplace
The plugin must already exist on the Marketplace (the first version is uploaded by hand at https://plugins.jetbrains.com/plugin/add); CI only publishes new versions.

The upload API only updates a plugin that already exists, so the first version of `albiummid.pkg-guard` has to be uploaded by hand on the Marketplace website (**Upload plugin**). The id changed from `dev.pkgguard` after 0.2.1: remove or hide that old listing, or the two share a name.

1. Create a token at https://plugins.jetbrains.com/author/me/tokens and add it as the repo secret `JETBRAINS_PUBLISH_TOKEN`.
2. Create a signing key and certificate (keep the files and passphrase somewhere safe; every release must be signed with the same key):
   ```
   openssl genpkey -aes-256-cbc -algorithm RSA -out private_encrypted.pem -pkeyopt rsa_keygen_bits:4096
   openssl rsa -in private_encrypted.pem -out private.pem
   openssl req -key private.pem -new -x509 -days 3650 -out chain.crt
   ```
3. Add the repo secrets `JETBRAINS_CERTIFICATE_CHAIN` (the whole of `chain.crt`), `JETBRAINS_PRIVATE_KEY` (the whole of `private.pem`) and `JETBRAINS_PRIVATE_KEY_PASSWORD` (the passphrase).

With a token but no signing secrets, the JetBrains job fails instead of publishing an unsigned plugin. The listing's "What's New" comes from this version's CHANGELOG.md section (`pnpm cli changelog notes <version> --html`).

### OpenIDEA

The release workflow builds the `.oiplugin` and attaches it to the GitHub release. To sign it, add two repository secrets:

- `OPENIDEA_PUBLISHER_KEY`: the contents of a key file from `openidea-plugin keygen <key-file>`. Keep a copy; a lost key needs a new publisher key.
- `OPENIDEA_PUBLISHER`: `albiummid`. OpenIDEA lets a publisher sign only plugins whose id starts with its name, hence the id `albiummid.pkg-guard`, the same as the VS Code and JetBrains plugins.

With neither set the package is unsigned. With only one set the job fails.

Listing on the OpenIDEA marketplace is manual and has not been done: see the
[publishing guide](https://openidea.sh/en/plugins/publishing/marketplace.md) and its policy. Ask the maintainers whether a plugin with the
High-risk `process:node` permission is accepted before submitting.

## Releasing
```
pnpm cli release patch|minor|major --push
```
The `v*` tag starts the Release workflow. It builds, tests and runs the JetBrains plugin verifier, creates the GitHub release, then runs `publish-marketplace`, `publish-openvsx` and `publish-jetbrains` as independent jobs. Every registry gets the exact files from the build job: `publish-jetbrains` signs the built zip with JetBrains' `marketplace-zip-signer` and uploads it through the Marketplace upload API, so it runs no Gradle build of its own. The Open VSX and JetBrains jobs log a warning and skip when their token secret is missing. Tags with a `-` suffix (prereleases) are never published.

### Release candidates
```
pnpm cli release rc --push
```
Cuts a candidate testers can try before a real release: a release version becomes the next minor's first candidate (`0.1.3` gives `0.2.0-rc.1`), and a candidate becomes the next one (`0.2.0-rc.1` gives `0.2.0-rc.2`). It commits, tags `v0.2.0-rc.1` and pushes like any release, but leaves `CHANGELOG.md` untouched, so Unreleased stays in place. The `-rc.N` tag only creates a GitHub prerelease (its files are attached; nothing reaches the stores). Its release notes are the Unreleased entries, or commit-generated notes when Unreleased is empty (if there are no commits since the previous tag either, the candidate is refused for lack of notes). To ship, run `release patch|minor|major` from the candidate: all three finish it as `0.2.0` and move Unreleased into the dated `0.2.0` section.

### Next builds
Testers can always get the newest `master` build from one fixed link: the `next` prerelease, https://github.com/albiummid/pkg-guard/releases/tag/next.

After every push to `master` whose CI run passes, `.github/workflows/next.yml` (triggered by `workflow_run` on CI) builds both plugins from that exact commit and replaces the assets of the single `next` prerelease. Its version is the next patch after the newest final release tag plus the run number, for example `0.1.4-next.57` after `v0.1.3`; `pnpm cli next-version <run-number>` prints it, and release candidates are ignored. The version is stamped into the build only, so `version.yml` and the platform manifests stay as committed. The `next` tag is moved to the built commit, and the description names that commit and the runs.

The `next` build never reaches a store. It never runs for pull requests or for a failed CI run. Builds queue rather than cancel one another, so the assets are never replaced halfway through.

Setup: the publish job requests `contents: write` for its own `GITHUB_TOKEN` in the workflow file, so it needs no secret and no repo setting change. The `next` tag is not covered by the `v*` tag ruleset. If the first run fails with a 403 on the tag or release call, check Settings > Actions > General > Workflow permissions and any organization policy that caps the workflow token at read-only.

A tester on a release candidate (`-rc.N`) is not offered newer next builds: a next build is numbered from the last final release (`0.1.4-next.N` for `v0.1.3`), which sorts below `0.2.0-rc.1`.

### Screenshots and GIFs
The listings show images from `docs/media/`, and the VS Code listing reads them from `master`. Before a release that changes the UI, run Actions > Media > **Run workflow** (`.github/workflows/media.yml`) on `master`: it captures the VS Code media again in a pinned Linux container with `pnpm cli media capture`, and opens a pull request when an image changed beyond the tolerance. Merge it before tagging. Never delete or rename an image a published listing links to. See [docs/media/README.md](media/README.md).

## Re-publishing one registry
If one registry failed, open Actions > Release > **Run workflow**, enter the existing tag (for example `v0.1.3`) and choose the target `marketplace`, `openvsx`, `jetbrains` or `all`. This publishes the files already attached to that tag's GitHub release (after checking them against its `SHA256SUMS.txt`) without building them again or creating another release; a tag without release files is built from scratch. Every registry rejects a version it already has, so this only helps for a registry the version never reached.

## Repository protection

These repository settings guard the release path. They live in GitHub, not in the repo, so this section is how to recreate them. Run the commands as the repository admin (`gh auth login` with the `repo` scope).

- **Private vulnerability reporting** is on, so the *Security* tab accepts the reports [SECURITY.md](../SECURITY.md) asks for.
- **`master` ruleset** (`Protect master`): the CI jobs `Node checks and VS Code extension` and `JetBrains plugin` must pass before a change lands. The `Detect JetBrains changes` job only gates the second one, so it is not required; `JetBrains plugin` is skipped (which counts as passing) on pull requests that don't touch what it is built from.
- **`v*` tag ruleset** (`Protect release tags`): creating, updating and deleting tags that match `v*` is limited to the maintainer, so nobody else can start the Release workflow and a store publish.
- Both rulesets let the repository admin bypass them (`bypass_mode: always`). `pnpm cli release --push` pushes the release commit straight to `master` and then the `v*` tag, and without the bypass the required checks would reject that push.
- The existing `force push block` ruleset (blocks deleting and force-pushing) is separate and stays as it is.

Enable private vulnerability reporting:

```bash
gh api -X PUT repos/albiummid/pkg-guard/private-vulnerability-reporting
```

Create the `master` ruleset (`actor_id: 5` is the built-in *Admin* repository role):

```bash
gh api -X POST repos/albiummid/pkg-guard/rulesets --input - <<'JSON'
{
  "name": "Protect master",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/heads/master"], "exclude": [] } },
  "bypass_actors": [
    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" }
  ],
  "rules": [
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "Node checks and VS Code extension" },
          { "context": "JetBrains plugin" }
        ]
      }
    }
  ]
}
JSON
```

Create the `v*` tag ruleset:

```bash
gh api -X POST repos/albiummid/pkg-guard/rulesets --input - <<'JSON'
{
  "name": "Protect release tags",
  "target": "tag",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/tags/v*"], "exclude": [] } },
  "bypass_actors": [
    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" }
  ],
  "rules": [
    { "type": "creation" },
    { "type": "update" },
    { "type": "deletion" }
  ]
}
JSON
```

Check the result with `gh api repos/albiummid/pkg-guard/rulesets` and `gh api repos/albiummid/pkg-guard/private-vulnerability-reporting`.
