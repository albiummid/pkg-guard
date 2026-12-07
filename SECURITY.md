# Security policy

## Reporting a vulnerability

Please don't open a public issue for a security problem. Report it privately through GitHub's private vulnerability reporting: open the repository's [*Security* tab](https://github.com/albiummid/pkg-guard/security) and choose **Report a vulnerability**.

Include what you can of:
- What the problem is and what an attacker could do with it.
- Steps to reproduce, ideally with a minimal `package.json` (and lockfile) or a sidecar request that triggers it.
- The Pkg Guard version, the IDE and its version, and your OS.

## Scope

In scope:
- **The plugins**: the VS Code extension (`platforms/vscode/`) and the JetBrains plugin (`platforms/jetbrains/`), for example a way a malicious `package.json` or lockfile could run code, write outside the project, or leak data.
- **The shared core** (`src/`): manifest and lockfile parsing, the registry and OSV clients, fix and range edits.
- **The sidecar** (`src/server.ts`): the JSON-RPC server every plugin spawns.

Out of scope:
- Wrong or missing advisories. Those come from [OSV.dev](https://osv.dev), so report them there. Report here only if Pkg Guard misreads OSV data or a lockfile.
- Vulnerabilities in the packages Pkg Guard warns about, or in VS Code, the JetBrains IDEs, Node.js or the package managers themselves. Report those to their own projects.

## What to expect

Pkg Guard is maintained by one person, so there are no guaranteed response times. What you can expect:
- Your report is acknowledged and read.
- You are kept informed as it is assessed and fixed, and told if it is not treated as a vulnerability, with the reason.
- Fixes ship in a normal release, and a confirmed vulnerability gets a GitHub security advisory. You are credited if you want to be.

Please give the fix time to ship before you disclose the problem publicly.

Only the latest release is supported, so fixes land there and not in older versions.
