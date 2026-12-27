import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const cliPath = path.resolve(__dirname, '../../scripts/cli.js');

export const changelogWithEntry = `# Changelog

All notable changes to Pkg Guard are documented here.

## [Unreleased]

### Added

- A new thing.

## [0.1.0] - 2026-01-01

### Fixed

- An old thing.
`;

export const emptyChangelog = '# Changelog\n\n## [Unreleased]\n\n## [0.1.0] - 2026-01-01\n\n### Fixed\n\n- An old thing.\n';

export const initialVersion = '0.1.0';
/** The openidea.cli of the fixture's version.yml, which the fixture's Cargo.toml and Cargo.lock pin as the SDK tag. */
export const sdkTag = '0.1.62';
const vscodeEngine = '1.130.0';
const vscodeTypes = '1.125.0';
const ideaVersion = '2024.2.5';

const versionYml = `version: ${initialVersion}

vscode:
  engine: ${vscodeEngine}
  types: ${vscodeTypes}

node:
  target: 24

jetbrains:
  sinceBuild: 242
  ideaVersion: ${ideaVersion}
  jvm: 21

openidea:
  api: "^1.19"
  minIde: 0.1.56
  cli: 0.1.62
`;

/** plugin.xml with empty generated blocks, which the fixture fills the way `pnpm cli version` does. */
const PLUGIN_XML_TEMPLATE = `<idea-plugin>\n  <depends>com.intellij.modules.json</depends>\n  <!-- BEGIN GENERATED: ecosystem depends -->\n  <!-- END GENERATED: ecosystem depends -->\n  <extensions defaultExtensionNs="com.intellij">\n    <!-- BEGIN GENERATED: ecosystem annotators -->\n    <!-- END GENERATED: ecosystem annotators -->\n  </extensions>\n</idea-plugin>\n`;

export interface RepoFixture {
  /** The working repository (branch master, tracking a bare origin). */
  dir: string;
  /** The bare repository acting as origin. */
  origin: string;
  write(relativePath: string, content: string): void;
  read(relativePath: string): string;
  git(...args: string[]): string;
  /** Runs scripts/cli.js as a separate process with the fixture as its repository root. */
  cli(...args: string[]): { status: number | null; stdout: string; stderr: string };
  /** Adds and pushes a commit to origin's master from a second clone. */
  pushFromOtherClone(message: string): void;
  dispose(): void;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// Identity lives in each repository's own config: the CLI under test runs plain `git commit`/`git tag`, and this works without a global git config on Windows and Linux.
function configureRepo(cwd: string): void {
  for (const [key, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.com'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['core.autocrlf', 'false']]) runGit(cwd, ['config', key, value]);
}

export function createRepoFixture(): RepoFixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-cli-'));
  const dir = path.join(base, 'work');
  const origin = path.join(base, 'origin.git');
  fs.mkdirSync(dir);
  // `init -b` needs git 2.28; symbolic-ref works on older versions.
  runGit(base, ['init', '--bare', origin]);
  runGit(origin, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
  runGit(dir, ['init']);
  runGit(dir, ['symbolic-ref', 'HEAD', 'refs/heads/master']);
  configureRepo(dir);

  const write = (relativePath: string, content: string) => {
    const file = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('version.yml', versionYml);
  write('package.json', `${JSON.stringify({ name: 'pkg-guard-repo', version: initialVersion, private: true }, null, 2)}\n`);
  // The IDE files of the ecosystem registry start out generated, as `pnpm cli version` leaves them (scripts/ecosystemRegistrations.js).
  const registrations = require('../../scripts/ecosystemRegistrations.js');
  const regs = registrations.loadRegistrations();
  const vscodePackage = { name: 'pkg-guard', version: initialVersion, engines: { vscode: `^${vscodeEngine}` }, devDependencies: { '@types/vscode': vscodeTypes }, capabilities: { untrustedWorkspaces: { restrictedConfigurations: [] } }, contributes: { configuration: { properties: {} } } };
  write('platforms/vscode/package.json', `${JSON.stringify(registrations.applyVscodeRegistrations(vscodePackage, regs), null, 2)}\n`);
  write('platforms/vscode/src/ecosystems.generated.ts', registrations.renderVscodeSelectors(regs));
  const metaInf = 'platforms/jetbrains/src/main/resources/META-INF';
  write(`${metaInf}/plugin.xml`, registrations.renderPluginXml(PLUGIN_XML_TEMPLATE, regs));
  write(`${metaInf}/pkgguard-toml.xml`, registrations.renderOptionalConfig('toml', regs));
  write(`${metaInf}/pkgguard-yaml.xml`, registrations.renderOptionalConfig('yaml', regs));
  write('platforms/jetbrains/src/main/kotlin/dev/pkgguard/GeneratedEcosystems.kt', registrations.renderKotlinRegistrations(regs));
  write('platforms/jetbrains/gradle.properties', 'version=0.1.0\npkgguard.sinceBuild=242\npkgguard.ideaVersion=2024.2.5\npkgguard.jvm=21\n');
  write('platforms/openidea/Cargo.toml', `[package]\nname = "pkg-guard-openidea"\nversion = "${initialVersion}"\nedition = "2024"\n\n[dependencies]\nopenidea-plugin = { git = "https://github.com/l0ng-ai/openidea", tag = "v${sdkTag}" }\nserde = { version = "1", features = ["derive"] }\n`);
  write('platforms/openidea/Cargo.lock', `[[package]]\nname = "openidea-plugin"\nversion = "0.1.0"\nsource = "git+https://github.com/l0ng-ai/openidea?tag=v${sdkTag}#71464ce92e6713074ac162894e904a314adae50c"\n\n[[package]]\nname = "serde"\nversion = "1.0.0"\n\n[[package]]\nname = "pkg-guard-openidea"\nversion = "${initialVersion}"\n`);
  write('platforms/openidea/plugin.toml', `id = "albiummid.pkg-guard"\nversion = "${initialVersion}"\nengines.openidea = "^1.19"\nwasm = "dist/plugin.wasm"\n`);
  write('CHANGELOG.md', changelogWithEntry);

  runGit(dir, ['add', '-A']);
  runGit(dir, ['commit', '-m', 'chore: initial commit']);
  runGit(dir, ['remote', 'add', 'origin', origin]);
  runGit(dir, ['push', '-u', 'origin', 'master']);

  return {
    dir,
    origin,
    write,
    read: (relativePath) => fs.readFileSync(path.join(dir, relativePath), 'utf8'),
    git: (...args) => runGit(dir, args),
    cli(...args) {
      try {
        const stdout = execFileSync(process.execPath, [cliPath, ...args], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, PKG_GUARD_ROOT: dir },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { status: 0, stdout, stderr: '' };
      } catch (error: any) {
        return { status: error.status, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
      }
    },
    pushFromOtherClone(message) {
      const other = path.join(base, 'other');
      runGit(base, ['clone', origin, other]);
      configureRepo(other);
      runGit(other, ['commit', '--allow-empty', '-m', message]);
      runGit(other, ['push', 'origin', 'master']);
    },
    dispose: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}
