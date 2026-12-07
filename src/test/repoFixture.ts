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

const versionYml = `version: 0.1.0

vscode:
  engine: 1.130.0
  types: 1.125.0

node:
  target: 24

jetbrains:
  sinceBuild: 242
  ideaVersion: 2024.2.5
  jvm: 21
`;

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
  // -c identity keeps repositories without their own config (the bare origin, the second clone) working on machines with no global git config.
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function createRepoFixture(options: { changelog?: string } = {}): RepoFixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-guard-cli-'));
  const dir = path.join(base, 'work');
  const origin = path.join(base, 'origin.git');
  fs.mkdirSync(dir);
  runGit(base, ['init', '--bare', '-b', 'master', origin]);
  runGit(dir, ['init', '-b', 'master']);
  // The CLI under test runs plain `git commit`/`git tag`, so the identity must live in the repository's own config.
  for (const [key, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.com'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['core.autocrlf', 'false']]) runGit(dir, ['config', key, value]);

  const write = (relativePath: string, content: string) => {
    const file = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('version.yml', versionYml);
  write('package.json', `${JSON.stringify({ name: 'pkg-guard-repo', version: '0.1.0', private: true }, null, 2)}\n`);
  write('platforms/vscode/package.json', `${JSON.stringify({ name: 'pkg-guard', version: '0.1.0', engines: { vscode: '^1.130.0' }, devDependencies: { '@types/vscode': '1.125.0' } }, null, 2)}\n`);
  write('platforms/jetbrains/gradle.properties', 'version=0.1.0\npkgguard.sinceBuild=242\npkgguard.ideaVersion=2024.2.5\npkgguard.jvm=21\n');
  write('CHANGELOG.md', options.changelog ?? changelogWithEntry);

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
      runGit(other, ['commit', '--allow-empty', '-m', message]);
      runGit(other, ['push', 'origin', 'master']);
    },
    dispose: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}
