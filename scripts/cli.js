#!/usr/bin/env node
// Repository CLI: versioning, changelog maintenance, and release workflow.
// Interactive tasks use Clack; subcommands remain available to CI.
const { execFileSync, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { writeSettingsSchema } = require('./openidea-settings-schema');
const { applyVscodeRegistrations, loadRegistrations, renderKotlinRegistrations, renderOptionalConfig, renderPluginXml, renderVscodeSelectors } = require('./ecosystemRegistrations');

// Tests point the CLI at a throwaway repository through PKG_GUARD_ROOT; otherwise it works on the repository it lives in.
const root = path.resolve(process.env.PKG_GUARD_ROOT ?? path.join(__dirname, '..'));
const versionFile = path.join(root, 'version.yml');
const changelogFile = path.join(root, 'CHANGELOG.md');
const sections = ['Added', 'Improved', 'Fixed'];
const conventionalTypes = { feat: 'Added', fix: 'Fixed', perf: 'Improved', refactor: 'Improved', revert: 'Improved' };
const allChangeGroups = [
  ['feat', 'New Features'],
  ['fix', 'Bug Fixes'],
  ['perf', 'Performance'],
  ['refactor', 'Refactoring'],
  ['docs', 'Documentation'],
  ['style', 'Styling'],
  ['test', 'Testing'],
  ['deps', 'Dependencies'],
  ['chore', 'Chores'],
  ['build', 'Build'],
  ['revert', 'Revert'],
];

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

const unquote = (value) => value.replace(/^(["'])(.*)\1$/, '$2');

function readVersionConfig() {
  const config = {};
  let section = '';
  for (const raw of fs.readFileSync(versionFile, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([\w.]+):\s*(.*?)\s*(?:#.*)?$/.exec(raw);
    if (!match) continue;
    const indent = raw.search(/\S/);
    if (indent === 0) {
      if (match[2]) { config[match[1]] = unquote(match[2]); section = ''; }
      else section = `${match[1]}.`;
    } else config[`${section}${match[1]}`] = unquote(match[2]);
  }
  return config;
}

const bumpKinds = ['patch', 'minor', 'major', 'rc'];
const candidatePattern = /^(\d+\.\d+\.\d+)-rc\.(\d+)$/;

/** A release candidate is x.y.z-rc.N. */
function isCandidate(version) {
  return candidatePattern.test(version);
}

function bumpVersion(version, kind) {
  if (!bumpKinds.includes(kind)) throw new Error(`Unknown bump "${kind}": expected patch, minor, major or rc`);
  const candidate = candidatePattern.exec(version);
  // Candidate x.y.z-rc.N: rc is the next candidate, anything else finishes it as x.y.z.
  if (candidate) return kind === 'rc' ? `${candidate[1]}-rc.${Number(candidate[2]) + 1}` : candidate[1];
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) throw new Error(`Cannot bump "${version}": expected x.y.z`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (kind === 'rc') return `${major}.${minor + 1}.0-rc.1`;
  return kind === 'major' ? `${major + 1}.0.0` : kind === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

/** Sets the first top-level-or-[package] `version = "..."` line of a TOML file (Cargo.toml, plugin.toml). */
function setTomlVersion(text, version) {
  if (!/^version\s*=\s*"[^"]*"/m.test(text)) throw new Error('no version = "..." line found');
  return text.replace(/^version\s*=\s*"[^"]*"/m, `version = "${version}"`);
}

/** Points the `openidea-plugin` dependency's git tag at `v<cli>`, so the SDK the crate builds against is the release CI installs. */
function setSdkTag(text, cli) {
  const line = /^(openidea-plugin\s*=.*\btag\s*=\s*)"[^"]*"/m;
  if (!line.test(text)) throw new Error('no openidea-plugin dependency with tag = "..." found in Cargo.toml');
  return text.replace(line, `$1"v${cli}"`);
}

/** The tag in Cargo.lock's `source = "git+...?tag=v...#<commit>"` for openidea-plugin, or undefined when there is none. */
function lockedSdkTag(lock) {
  return /\nname = "openidea-plugin"\r?\nversion = "[^"]*"\r?\nsource = "git\+[^"?]*\?tag=([^"#]*)#/.exec(lock)?.[1];
}

/** Cargo.lock also pins a commit, which only cargo can resolve: it is checked, never rewritten. */
function sdkLockProblem(lock, cli) {
  const tag = lockedSdkTag(lock);
  if (tag === `v${cli}`) return undefined;
  return `platforms/openidea/Cargo.lock pins openidea-plugin at ${tag ?? 'no git tag'}, but openidea.cli is ${cli}: run \`cargo update -p openidea-plugin\` in platforms/openidea`;
}

function editVersionFiles(args) {
  let version = args[0];
  if (version === '--print') {
    // `--print` is the version; `--print openidea.cli` any other key of version.yml (CI reads the OpenIDEA tooling pin this way)
    const key = args[1] ?? 'version';
    const value = readVersionConfig()[key];
    if (value === undefined) throw new Error(`version.yml has no "${key}"`);
    console.log(value);
    return 0;
  }
  const check = version === '--check';
  if (version && !check) {
    const current = readVersionConfig().version;
    if (bumpKinds.includes(version)) version = bumpVersion(current, version);
    // SemVer pre-release identifiers only: Cargo rejects anything else (e.g. an underscore).
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(version)) throw new Error(`Invalid version: ${version}`);
  }
  const bumping = Boolean(version && !check);

  // A bump is only written once every target edit has succeeded, so a failing edit never leaves a half-bumped tree.
  const config = bumping ? { ...readVersionConfig(), version } : readVersionConfig();
  for (const key of ['version', 'vscode.engine', 'vscode.types', 'node.target', 'jetbrains.sinceBuild', 'jetbrains.ideaVersion', 'jetbrains.jvm', 'openidea.api', 'openidea.cli']) {
    if (!config[key]) throw new Error(`version.yml is missing "${key}"`);
  }

  // The IDE registrations of every Ecosystem, generated from src/ecosystems/ecosystems.json (see scripts/ecosystemRegistrations.js).
  const regs = loadRegistrations();
  const jetbrainsResources = 'platforms/jetbrains/src/main/resources/META-INF';

  const editJson = (text, edit) => {
    const value = JSON.parse(text);
    edit(value);
    return `${JSON.stringify(value, null, 2)}\n`;
  };
  const targets = [
    ['package.json', (text) => editJson(text, (value) => {
      value.version = config.version;
    })],
    ['platforms/vscode/package.json', (text) => editJson(text, (value) => {
      value.version = config.version;
      value.engines.vscode = `^${config['vscode.engine']}`;
      value.devDependencies = { ...value.devDependencies, '@types/vscode': config['vscode.types'] };
      applyVscodeRegistrations(value, regs);
    })],
    ['platforms/vscode/src/ecosystems.generated.ts', () => renderVscodeSelectors(regs)],
    [`${jetbrainsResources}/plugin.xml`, (text) => renderPluginXml(text, regs)],
    [`${jetbrainsResources}/pkgguard-toml.xml`, () => renderOptionalConfig('toml', regs)],
    [`${jetbrainsResources}/pkgguard-yaml.xml`, () => renderOptionalConfig('yaml', regs)],
    ['platforms/jetbrains/src/main/kotlin/dev/pkgguard/GeneratedEcosystems.kt', () => renderKotlinRegistrations(regs)],
    ['platforms/jetbrains/gradle.properties', (text) => {
      const props = {
        version: config.version,
        'pkgguard.sinceBuild': config['jetbrains.sinceBuild'],
        'pkgguard.ideaVersion': config['jetbrains.ideaVersion'],
        'pkgguard.jvm': config['jetbrains.jvm'],
      };
      for (const [key, value] of Object.entries(props)) {
        const pattern = new RegExp(`^${key.replace(/\./g, '\\.')}=.*$`, 'm');
        text = pattern.test(text) ? text.replace(pattern, `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`;
      }
      return text;
    }],
    ['platforms/openidea/Cargo.toml', (text) => setSdkTag(setTomlVersion(text, config.version), config['openidea.cli'])],
    // Cargo.lock carries the crate's own version too; a stale one fails `cargo test --locked` in CI.
    ['platforms/openidea/Cargo.lock', (text) => {
      const entry = /(\nname = "pkg-guard-openidea"\r?\nversion = )"[^"]*"/;
      if (!entry.test(text)) throw new Error('no pkg-guard-openidea package found in Cargo.lock');
      return text.replace(entry, `$1"${config.version}"`);
    }],
    ['platforms/openidea/plugin.toml', (text) => {
      const engine = /^engines\.openidea\s*=.*$/m;
      if (!engine.test(text)) throw new Error('no engines.openidea line found in plugin.toml');
      return setTomlVersion(text, config.version).replace(engine, `engines.openidea = "${config['openidea.api']}"`);
    }],
  ];

  let drift = false;
  const writes = [];
  for (const [relativePath, edit] of targets) {
    const file = path.join(root, relativePath);
    // a generated file that does not exist yet is out of date, not an error
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const after = edit(before).replace(/--target=node\d+/g, `--target=node${config['node.target']}`);
    // Compare content, not formatting: JSON by value, everything else ignoring line endings.
    const normalize = (text) => relativePath.endsWith('.json') ? JSON.stringify(JSON.parse(text)) : text.replace(/\r\n/g, '\n');
    if (normalize(before) === normalize(after)) continue;
    if (check) { drift = true; console.error(`out of sync: ${relativePath}`); }
    else writes.push([file, after]);
  }
  if (bumping) fs.writeFileSync(versionFile, fs.readFileSync(versionFile, 'utf8').replace(/^version:.*$/m, `version: ${config.version}`));
  for (const [file, after] of writes) {
    // a generated file may sit in a folder that was removed (git removes empty ones)
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, after);
  }
  // The SDK's commit lives in Cargo.lock and is resolved by cargo, so a tag change there is a follow-up step.
  const lockProblem = sdkLockProblem(fs.readFileSync(path.join(root, 'platforms/openidea/Cargo.lock'), 'utf8'), config['openidea.cli']);
  if (lockProblem) {
    if (check) { drift = true; console.error(`out of sync: ${lockProblem}`); }
    else console.warn(`Note: ${lockProblem}`);
  }
  if (check) return drift ? 1 : 0;
  console.log(`version ${config.version} applied`);
  return 0;
}

const changelogHeader = `# Changelog

All notable changes to Pkg Guard are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/). Add entries under **Unreleased** as you go; \`pnpm cli release\`
moves them under the new version. If Unreleased is empty at release time, entries are generated from the commit messages.
`;

function readChangelog() {
  return (fs.existsSync(changelogFile) ? fs.readFileSync(changelogFile, 'utf8') : `${changelogHeader}\n## [Unreleased]\n`).replace(/\r\n/g, '\n');
}

function parseChangelog(text) {
  const parts = text.split(/^## /m);
  const head = parts.shift();
  const parsedSections = parts.map((part) => {
    const newline = part.indexOf('\n');
    const title = part.slice(0, newline < 0 ? undefined : newline);
    const match = /^\[([^\]]+)\](?:\s+-\s+(\S+))?/.exec(title);
    const body = newline < 0 ? '' : part.slice(newline + 1);
    return { name: match ? match[1] : title, date: match?.[2], body: body.replace(/\n\[[^\]]+\]: \S+\s*$/gm, '').trim() };
  });
  return { head, sections: parsedSections };
}

function repositoryUrl() {
  try {
    return git('remote', 'get-url', 'origin').replace(/^git@github\.com:/, 'https://github.com/').replace(/\.git$/, '');
  } catch { return ''; }
}

function renderChangelog({ head, sections: changelogSections }) {
  const output = [head.trimEnd(), ''];
  for (const section of changelogSections) {
    output.push(section.name === 'Unreleased' ? '## [Unreleased]' : `## [${section.name}] - ${section.date}`, '');
    if (section.body) output.push(section.body, '');
  }
  const url = repositoryUrl();
  if (/^https?:\/\//.test(url)) {
    const versions = changelogSections.filter((section) => section.name !== 'Unreleased').map((section) => section.name);
    const links = [];
    if (versions.length && changelogSections.some((section) => section.name === 'Unreleased')) links.push(`[Unreleased]: ${url}/compare/v${versions[0]}...HEAD`);
    versions.forEach((version, index) => links.push(`[${version}]: ${index + 1 < versions.length ? `${url}/compare/v${versions[index + 1]}...v${version}` : `${url}/releases/tag/v${version}`}`));
    output.push(...links, '');
  }
  return output.join('\n').replace(/\n{3,}/g, '\n\n');
}

function generatedNotes(version) {
  let range = [];
  if (version) {
    // For a version that may already be tagged: everything since the tag before it.
    const previous = previousTagFor(`v${version}`);
    range = previous ? [`${previous}..HEAD`] : [];
  } else {
    try { range = [`${git('describe', '--tags', '--abbrev=0', '--match', 'v*')}..HEAD`]; } catch { /* no tags yet */ }
  }
  const groups = new Map(sections.map((section) => [section, []]));
  for (const line of git('log', ...range, '--no-merges', '--pretty=format:%s').split('\n')) {
    const match = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/.exec(line.trim());
    if (!match || /^release v?\d/.test(match[4])) continue;
    const [, type, scope, breaking, subject] = match;
    const section = conventionalTypes[type];
    if (!section) continue;
    const title = subject.charAt(0).toUpperCase() + subject.slice(1);
    groups.get(section).push(`- ${breaking ? '**Breaking:** ' : ''}${scope ? `**${scope}:** ` : ''}${title}`);
  }
  return sections.filter((section) => groups.get(section).length)
    .map((section) => `### ${section}\n\n${groups.get(section).join('\n')}`).join('\n\n');
}

// Just enough Markdown for changelog notes: "### " headings, "- " bullets, `code`, **bold**, [text](url).
function notesToHtml(markdown) {
  const inline = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  const output = [];
  let inList = false;
  for (const line of markdown.split('\n')) {
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!bullet && inList) { output.push('</ul>'); inList = false; }
    if (bullet) {
      if (!inList) { output.push('<ul>'); inList = true; }
      output.push(`<li>${inline(bullet[1])}</li>`);
    } else if (/^#{3,}\s/.test(line)) output.push(`<h3>${inline(line.replace(/^#+\s+/, ''))}</h3>`);
    else if (line.trim()) output.push(`<p>${inline(line.trim())}</p>`);
  }
  if (inList) output.push('</ul>');
  return output.join('\n');
}

function changelogProblems(text, version) {
  const parsed = parseChangelog(text);
  const problems = [];
  // A release needs its own notes; a candidate takes them from Unreleased and has no section.
  if (version && !isCandidate(version) && !parsed.sections.some((section) => section.name === version && section.body)) problems.push(`no notes for ${version}`);
  if (!/^# Changelog\n/.test(text)) problems.push('must start with "# Changelog"');
  if (parsed.sections[0]?.name !== 'Unreleased') problems.push('first section must be "## [Unreleased]"');
  for (const section of parsed.sections.slice(1)) {
    if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(section.name) || !/^\d{4}-\d{2}-\d{2}$/.test(section.date ?? '')) problems.push(`bad heading for "${section.name}": use "## [x.y.z] - YYYY-MM-DD"`);
  }
  for (const section of parsed.sections) {
    const seenHeadings = new Set();
    for (const heading of section.body.match(/^### .*$/gm) ?? []) {
      const name = heading.slice(4);
      if (!sections.includes(name)) problems.push(`[${section.name}] unknown section "${heading}"; use ${sections.join(', ')}`);
      else if (seenHeadings.has(name)) problems.push(`[${section.name}] duplicate section "${heading}"`);
      seenHeadings.add(name);
    }
  }
  return problems;
}

function previousTagFor(tag) {
  try {
    const tags = git('tag', '--sort=-v:refname', '--list', 'v*').split('\n').filter(Boolean);
    const index = tags.indexOf(tag);
    return index >= 0 ? tags[index + 1] : tags.find((t) => t !== tag);
  } catch { return undefined; }
}

function allChangesSection(version) {
  const tag = `v${version}`;
  const prevTag = previousTagFor(tag);
  let targetRef = 'HEAD';
  try { if (git('tag', '--list', tag)) targetRef = tag; } catch { /* use HEAD */ }
  const range = prevTag ? [`${prevTag}..${targetRef}`] : [targetRef];
  const groups = new Map(allChangeGroups.map(([, title]) => [title, []]));
  let rawLog = '';
  try { rawLog = git('log', ...range, '--no-merges', '--pretty=format:%s'); } catch { rawLog = ''; }
  for (const raw of rawLog.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/.exec(line);
    if (!match) {
      if (!/^Release v?\d/i.test(line)) groups.get('Chores').push(`- ${line}`);
      continue;
    }
    const [, type, scope, breaking, subject] = match;
    if (type === 'chore' && /^release v?\d/i.test(subject)) continue;
    const groupKey = scope === 'deps' ? 'deps' : type;
    const groupTitle = allChangeGroups.find(([key]) => key === groupKey)?.[1] ?? 'Chores';
    const title = subject.charAt(0).toUpperCase() + subject.slice(1);
    groups.get(groupTitle).push(`- ${breaking ? '**Breaking:** ' : ''}${scope ? `**${scope}**: ` : ''}${title}`);
  }
  const body = allChangeGroups
    .map(([, title]) => [title, groups.get(title)])
    .filter(([, items]) => items.length)
    .map(([title, items]) => `### ${title}\n\n${items.join('\n')}`)
    .join('\n\n');
  return { prevTag, tag, body };
}

/** Notes for a version: its own section, or for a candidate Unreleased (else commit-generated notes). */
function releaseNotesBody(version) {
  const sections = parseChangelog(readChangelog()).sections;
  const body = isCandidate(version)
    ? sections.find((section) => section.name === 'Unreleased')?.body || generatedNotes(version)
    : sections.find((section) => section.name === version)?.body;
  if (!body) throw new Error(`CHANGELOG.md has no notes for ${version}.`);
  return body;
}

function formatReleaseNotes(version) {
  const notes = releaseNotesBody(version);
  const { prevTag, tag, body: allChanges } = allChangesSection(version);
  const url = repositoryUrl();
  const out = ['## What\'s New', '', notes, ''];
  if (allChanges) {
    out.push('---', '', '<details>', '<summary>All changes</summary>', '', allChanges, '', '</details>', '');
  }
  if (/^https?:\/\//.test(url)) {
    const compare = prevTag ? `[${prevTag}...${tag}](${url}/compare/${prevTag}...${tag})` : `[${tag}](${url}/releases/tag/${tag})`;
    out.push(`**Full Changelog**: ${compare}`, '');
  }
  out.push(
    '---',
    '',
    '### Downloads',
    '',
    '#### VS Code',
    `- \`pkg-guard-${version}.vsix\` — install from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=albiummid.pkg-guard), [Open VSX](https://open-vsx.org/extension/albiummid/pkg-guard), or manually from this file`,
    '',
    '#### JetBrains',
    `- \`pkg-guard-jetbrains-${version}.zip\` — install from the [JetBrains Marketplace](https://plugins.jetbrains.com/search?search=Pkg%20Guard) or manually from this file`,
    '',
    '`SHA256SUMS.txt` lists the SHA-256 of every file above.',
    '',
    '### Installation',
    `**VS Code**: Extensions view -> \`...\` -> *Install from VSIX...*, or \`code --install-extension pkg-guard-${version}.vsix\``,
    '**JetBrains**: *Settings > Plugins > Gear icon > Install Plugin from Disk...* and select the `.zip` (requires Node.js 24+)',
    '',
    `Testing guide (install steps, checksums, how to report a bug): [docs/tester-guide.md](https://github.com/albiummid/pkg-guard/blob/v${version}/docs/tester-guide.md)`,
    '',
  );
  return out.join('\n');
}

function manageChangelog(args) {
  const [command, version] = args;
  if (command === '--check') {
    const problems = changelogProblems(readChangelog(), version);
    problems.forEach((problem) => console.error(`CHANGELOG.md: ${problem}`));
    return problems.length ? 1 : 0;
  }
  if (command === 'notes' && version) {
    const body = releaseNotesBody(version);
    console.log(args.includes('--html') ? notesToHtml(body) : body);
    return 0;
  }
  if (command === 'release-notes' && version) {
    console.log(formatReleaseNotes(version));
    return 0;
  }
  if (command === 'add' && version) {
    const document = parseChangelog(readChangelog());
    if (document.sections.some((section) => section.name === version)) throw new Error(`CHANGELOG.md already has ${version}.`);
    const unreleased = document.sections.find((section) => section.name === 'Unreleased');
    const body = unreleased?.body || generatedNotes();
    if (!body) throw new Error('Nothing to release: Unreleased is empty and no feat/fix/perf/refactor commits were found.');
    const rest = document.sections.filter((section) => section.name !== 'Unreleased');
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(changelogFile, renderChangelog({ head: document.head, sections: [{ name: 'Unreleased', body: '' }, { name: version, date: today, body }, ...rest] }));
    console.log(`CHANGELOG.md: added ${version}`);
    return 0;
  }
  throw new Error('Usage: pnpm cli changelog --check [version] | notes <version> [--html] | release-notes <version> | add <version>');
}

function runStep(title, command, cwd = '.') {
  console.log(`\n> ${title}`);
  try { execSync(command, { cwd: path.join(root, cwd), stdio: 'inherit' }); }
  catch { throw new Error(`Failed: ${title}. Nothing was changed.`); }
}

function runCore(args) {
  const task = args[0];
  const core = root;
  const tsc = path.resolve(path.dirname(require.resolve('typescript')), '../bin/tsc');
  const run = (nodeArgs) => execFileSync(process.execPath, nodeArgs, { cwd: root, stdio: 'inherit' });

  if (task === 'compile' || task === 'test' || task === 'watch') {
    run([tsc, '-p', core, ...(task === 'watch' ? ['--watch'] : [])]);
    if (task !== 'test') return 0;
  }
  if (task === 'test') {
    const testDir = path.join(core, 'dist', 'test');
    const testFiles = fs.readdirSync(testDir).filter((name) => name.endsWith('.test.js')).map((name) => path.join(testDir, name));
    run(['--test', ...testFiles]);
    return 0;
  }
  if (task === 'lint') {
    // Covers the shared core (src/) and the VS Code extension; rules live in biome.json. Warnings fail too.
    const biome = path.resolve(path.dirname(require.resolve('@biomejs/biome/package.json')), 'bin/biome');
    run([biome, 'lint', '--error-on-warnings', '.']);
    return 0;
  }
  if (task === 'build:server') {
    require('esbuild').buildSync({
      entryPoints: [path.join(core, 'src/server.ts')],
      bundle: true,
      platform: 'node',
      target: `node${readVersionConfig()['node.target']}`,
      // the plugin compares this with its own version on startup (a stale sidecar must not run quietly)
      define: { __SIDECAR_VERSION__: JSON.stringify(readVersionConfig().version) },
      outfile: path.join(core, 'dist/sidecar/server.js'),
    });
    return 0;
  }
  throw new Error('Usage: pnpm cli core compile|watch|build:server|test|lint');
}

const EDITORS = [
  { command: 'code', name: 'VS Code' },
  { command: 'code-insiders', name: 'VS Code Insiders' },
];

function canRunEditor(command) {
  try { execSync(`${command} --version`, { stdio: 'ignore' }); return true; } catch { return false; }
}

/** The VS Code commands on PATH, stable first. */
function installedEditors() {
  return EDITORS.filter((e) => canRunEditor(e.command));
}

function editorName(command) {
  return EDITORS.find((e) => e.command === command)?.name ?? command;
}

function runVscode(args) {
  const task = args[0];
  const usage = 'Usage: pnpm cli vscode typecheck|compile|test|package|install [--insiders | --editor <command>] [--profile <name>]';
  if (!['typecheck', 'compile', 'test', 'package', 'install'].includes(task)) throw new Error(usage);
  if (task !== 'install') {
    execSync(`pnpm --filter pkg-guard ${task}${task === 'test' && args[1] ? ` ${args[1]}` : ''}`, { cwd: root, stdio: 'inherit' });
    return 0;
  }

  const option = (flag) => {
    const at = args.indexOf(flag);
    if (at < 0) return undefined;
    if (!args[at + 1]) throw new Error(usage);
    return args[at + 1];
  };

  // Package the current code, then install the resulting .vsix (replacing any installed copy).
  const profile = option('--profile');
  const found = installedEditors();
  const editor = option('--editor') ?? (args.includes('--insiders') ? 'code-insiders' : found[0]?.command);
  if (!editor || !canRunEditor(editor)) {
    throw new Error(`${editor ? `"${editor}" was not found on PATH.` : 'No VS Code command found on PATH.'} In the editor, run "Shell Command: Install 'code' command in PATH" (Insiders: 'code-insiders'), or pass --editor <command>.`);
  }
  const name = editorName(editor);
  const others = found.filter((e) => e.command !== editor);
  console.log(`Target: ${name} (${editor})${profile ? `, profile "${profile}"` : ''}`);
  if (!option('--editor') && !args.includes('--insiders') && others.length) {
    console.log(`Also found: ${others.map((e) => `${e.name} (${e.command})`).join(', ')}. Use ${others.some((e) => e.command === 'code-insiders') ? '--insiders' : '--editor <command>'} to install there instead.`);
  }
  execSync('pnpm --filter pkg-guard package', { cwd: root, stdio: 'inherit' });
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'platforms/vscode/package.json'), 'utf8'));
  const vsix = path.join(root, 'output/vscode', `pkg-guard-${version}.vsix`);
  if (!fs.existsSync(vsix)) throw new Error(`Expected ${vsix} after packaging.`);
  execSync(`${editor} ${profile ? `--profile "${profile}" ` : ''}--install-extension "${vsix}" --force`, { cwd: root, stdio: 'inherit' });
  console.log(`
Installed pkg-guard ${version} into ${name}. Run "Developer: Reload Window" there to load the new build.`);
  return 0;
}

function runJetbrains(args) {
  const [task, ...gradleArgs] = args;
  const tasks = { build: 'buildPlugin', run: 'runIde', verify: 'verifyPlugin' };
  if (!tasks[task]) throw new Error('Usage: pnpm cli jetbrains build|run|verify [gradle arguments, e.g. --no-daemon]');
  // The Gradle build also bundles the Node sidecar (pnpm cli core build:server) into the plugin.
  const dir = path.join(root, 'platforms/jetbrains');
  const gradlew = `"${path.join(dir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')}"`;
  execSync([gradlew, tasks[task], ...gradleArgs].join(' '), { cwd: dir, stdio: 'inherit' });
  if (task === 'build') console.log('\nPlugin zip written to output/jetbrains/.');
  return 0;
}

/** True when `command` is an executable on PATH (also finds .exe/.cmd on Windows). */
function onPath(command) {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD').split(';') : [''];
  return (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
    .some((dir) => extensions.some((extension) => fs.existsSync(path.join(dir, command + extension))));
}

function requireTool(command, hint) {
  if (!onPath(command)) throw new Error(`"${command}" was not found on PATH. ${hint}`);
}

function runOpenidea(args) {
  const task = args[0];
  const usage = 'Usage: pnpm cli openidea build|test|check|package';
  if (!['build', 'test', 'check', 'package'].includes(task)) throw new Error(usage);
  const dir = path.join(root, 'platforms/openidea');
  // Arguments go to the program as an array (no shell), so paths and env values with spaces or quotes stay one argument.
  const run = (command, commandArgs, cwd = dir) => execFileSync(command, commandArgs, { cwd, stdio: 'inherit' });
  const tools = () => {
    requireTool('cargo', 'Install Rust (https://rustup.rs); platforms/openidea/rust-toolchain.toml pins the toolchain and its wasm32-wasip2 target.');
    requireTool('openidea-plugin', `Download it from https://github.com/l0ng-ai/openidea/releases/tag/v${readVersionConfig()['openidea.cli']} and put it on PATH.`);
  };
  // The crate include_str!s assets/server.js, so every task that compiles it needs the freshly built sidecar there.
  const sidecar = () => {
    runCore(['build:server']);
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.copyFileSync(path.join(root, 'dist/sidecar/server.js'), path.join(dir, 'assets/server.js'));
  };
  // `openidea-plugin build` has no --locked option and runs plain cargo, so this is where a Cargo.lock that disagrees with
  // Cargo.toml fails (it also needs no wasm build): resolution only, nothing is written.
  const lockedResolve = () => execFileSync('cargo', ['metadata', '--locked', '--format-version', '1', '--quiet'], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] });

  if (task === 'test') {
    requireTool('cargo', 'Install Rust from https://rustup.rs.');
    sidecar();
    run('cargo', ['test', '--locked']);
    return 0;
  }
  // The signing variables are both-or-neither: fail before any build work.
  const { OPENIDEA_KEY: key, OPENIDEA_PUBLISHER: publisher } = process.env;
  if (task === 'package' && !key !== !publisher) throw new Error('Set both OPENIDEA_KEY (key file) and OPENIDEA_PUBLISHER, or neither for an unsigned package.');

  if (task === 'check') {
    requireTool('openidea-plugin', 'Download it from https://github.com/l0ng-ai/openidea/releases and put it on PATH.');
    // On a fresh clone the schema is not committed: regenerate it. The wasm is a build product, which `check` does not make.
    console.log(`Settings schema: ${path.relative(root, writeSettingsSchema(root))}`);
    if (!fs.existsSync(path.join(dir, 'dist/plugin.wasm'))) throw new Error('platforms/openidea/dist/plugin.wasm is missing: run `pnpm cli openidea build` first.');
    run('openidea-plugin', ['check']);
    return 0;
  }
  tools();
  lockedResolve();
  sidecar();
  console.log(`\nSettings schema: ${path.relative(root, writeSettingsSchema(root))}`);
  run('openidea-plugin', ['build']);
  if (task === 'build') return 0;

  // package: an unsigned .oiplugin unless a publisher key is provided (OPENIDEA_KEY file + OPENIDEA_PUBLISHER id).
  const manifest = fs.readFileSync(path.join(dir, 'plugin.toml'), 'utf8');
  const field = (name) => new RegExp(`^${name}\\s*=\\s*"([^"]*)"`, 'm').exec(manifest)?.[1];
  const out = path.join(root, 'output/openidea', `${field('id')}-${field('version')}.oiplugin`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (key) run('openidea-plugin', ['pack', '--key', key, '--publisher', publisher, '--out', out]);
  else {
    console.log('No OPENIDEA_KEY / OPENIDEA_PUBLISHER set: writing an UNSIGNED package (the IDE installs it from disk with a warning).');
    run('openidea-plugin', ['pack', '--out', out]);
  }
  console.log(`\nPackage written to ${path.relative(root, out)}.`);
  return 0;
}

function runBuild(args) {
  const target = args[0] ?? 'all';
  if (!['vscode', 'jetbrains', 'openidea', 'all'].includes(target)) throw new Error('Usage: pnpm cli build [vscode|jetbrains|openidea|all]');
  if (target === 'vscode' || target === 'all') runVscode(['package']);
  if (target === 'jetbrains' || target === 'all') runJetbrains(['build']);
  if (target === 'openidea') runOpenidea(['package']);
  return 0;
}

function prepareRelease(args) {
  const flags = new Set(args.filter((arg) => arg.startsWith('--')));
  const bump = args.find((arg) => !arg.startsWith('--'));
  if (flags.has('--help') || !bump) {
    console.log(`Usage: pnpm cli release patch|minor|major|rc|x.y.z [--push] [--skip-checks]

Requires a clean master up to date with origin, runs checks, bumps the version,
updates CHANGELOG.md, commits, and tags. --push also pushes master and the tag.
rc cuts a release candidate (0.1.3 -> 0.2.0-rc.1, 0.2.0-rc.1 -> 0.2.0-rc.2) and leaves
CHANGELOG.md unchanged. patch, minor or major from a candidate finishes it as x.y.z.`);
    return bump || flags.has('--help') ? 0 : 1;
  }

  if (git('status', '--porcelain')) throw new Error('Working tree is not clean. Commit or stash first.');
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (branch !== 'master') throw new Error(`Release from master, not ${branch}.`);
  try {
    git('fetch', 'origin', 'master');
    const behind = Number(git('rev-list', '--count', 'HEAD..origin/master'));
    const ahead = Number(git('rev-list', '--count', 'origin/master..HEAD'));
    if (behind) throw new Error(`master is ${behind} commit(s) behind origin. Pull first.`);
    if (ahead && flags.has('--push')) console.log(`Note: ${ahead} unpushed commit(s) on master will be pushed with the release.`);
  } catch (error) {
    if (/behind origin/.test(error.message)) throw error;
    console.log('Could not reach origin; skipping the up-to-date check.');
  }

  if (!flags.has('--skip-checks')) {
    runStep('Core tests', 'node scripts/cli.js core test');
    runStep('VS Code typecheck', 'node scripts/cli.js vscode typecheck');
    runStep('Versions in sync', 'node scripts/cli.js version --check');
    runStep('Changelog format', 'node scripts/cli.js changelog --check');
  }

  editVersionFiles([bump]);
  const version = readVersionConfig().version;
  const tag = `v${version}`;
  if (git('tag', '--list', tag)) {
    execFileSync('git', ['checkout', '--', '.'], { cwd: root, stdio: 'inherit' });
    throw new Error(`Tag ${tag} already exists.`);
  }
  try { if (!isCandidate(version)) manageChangelog(['add', version]); }
  catch (error) {
    execFileSync('git', ['checkout', '--', '.'], { cwd: root, stdio: 'inherit' });
    throw new Error(`Release aborted and the version bump was reverted: ${error.message}`);
  }

  git('add', '-A');
  git('commit', '-m', `chore: release ${tag}`);
  git('tag', '-a', tag, '-m', `Pkg Guard ${tag}`);
  console.log(`\nCommitted and tagged ${tag}.`);
  if (flags.has('--push')) {
    git('push', 'origin', 'master', tag);
    console.log(`Pushed ${tag}; the Release workflow is running (GitHub > Actions).`);
  } else console.log(`Push with: git push origin master ${tag}`);
  return 0;
}

const releaseTagPattern = /^v(\d+)\.(\d+)\.(\d+)$/;

/** The newest final release tag (v x.y.z). Candidates and other prerelease tags are ignored; undefined when there is none. */
function lastReleaseTag() {
  const tags = git('tag', '--list', 'v*').split('\n').filter((tag) => releaseTagPattern.test(tag));
  const key = (tag) => releaseTagPattern.exec(tag).slice(1).map(Number);
  tags.sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    return (x[0] - y[0]) || (x[1] - y[1]) || (x[2] - y[2]);
  });
  return tags[tags.length - 1];
}

/** Version of a rolling next build: the patch after the last release tag plus -next.<run>, or 0.0.1 without a release. */
function nextBuildVersion(lastTag, runNumber) {
  if (!/^\d+$/.test(String(runNumber))) throw new Error(`Run number must be a whole number: ${runNumber}`);
  if (lastTag !== undefined && !releaseTagPattern.test(lastTag)) throw new Error(`Not a release tag: ${lastTag}`);
  const base = lastTag ? releaseTagPattern.exec(lastTag).slice(1).map(Number) : [0, 0, 0];
  const next = lastTag ? `${base[0]}.${base[1]}.${base[2] + 1}` : '0.0.1';
  return `${next}-next.${runNumber}`;
}

function printNextBuildVersion(args) {
  if (!args[0]) throw new Error('Usage: pnpm cli next-version <run-number>');
  console.log(nextBuildVersion(lastReleaseTag(), args[0]));
  return 0;
}

async function interactive() {
  const p = require('@clack/prompts');
  p.intro('Pkg Guard repository tasks');
  const task = await p.select({
    message: 'What would you like to do?',
    options: [
      { value: 'version', label: 'Sync or bump versions' },
      { value: 'changelog', label: 'Check changelog format' },
      { value: 'core', label: 'Build or test shared core' },
      { value: 'build', label: 'Build VS Code, JetBrains and / or OpenIDEA packages' },
      { value: 'vscode', label: 'Check, package or install VS Code extension' },
      { value: 'jetbrains', label: 'Build, run or verify JetBrains plugin' },
      { value: 'openidea', label: 'Build, test, check or package OpenIDEA plugin' },
      { value: 'release', label: 'Prepare a release' },
    ],
  });
  if (p.isCancel(task)) return p.cancel('Cancelled.');
  if (task === 'version') {
    const action = await p.select({ message: 'Choose a version action', options: [
      { value: 'sync', label: 'Sync from version.yml' }, { value: '--check', label: 'Check version sync' },
      { value: 'patch', label: 'Bump patch' }, { value: 'minor', label: 'Bump minor' }, { value: 'major', label: 'Bump major' },
    ] });
    if (p.isCancel(action)) return p.cancel('Cancelled.');
    return editVersionFiles(action === 'sync' ? [] : [action]);
  }
  if (task === 'changelog') return manageChangelog(['--check']);
  if (task === 'core') {
    const action = await p.select({ message: 'Choose a core task', options: [
      { value: 'test', label: 'Run core tests' }, { value: 'lint', label: 'Lint TypeScript' }, { value: 'build:server', label: 'Build Node sidecar' },
      { value: 'compile', label: 'Compile TypeScript' }, { value: 'watch', label: 'Watch TypeScript' },
    ] });
    if (p.isCancel(action)) return p.cancel('Cancelled.');
    return runCore([action]);
  }
  if (task === 'vscode') {
    const action = await p.select({ message: 'Choose a VS Code task', options: [
      { value: 'typecheck', label: 'Typecheck extension' }, { value: 'test', label: 'Run in-editor tests (downloads VS Code)' }, { value: 'package', label: 'Build VSIX package' },
      { value: 'install', label: 'Build and install in VS Code / VS Code Insiders' },
    ] });
    if (p.isCancel(action)) return p.cancel('Cancelled.');
    if (action !== 'install') return runVscode([action]);
    const found = installedEditors();
    if (found.length < 2) return runVscode([action]);
    const editor = await p.select({ message: 'Install into which editor?', options: found.map((e) => ({ value: e.command, label: e.name, hint: e.command })) });
    if (p.isCancel(editor)) return p.cancel('Cancelled.');
    return runVscode([action, '--editor', editor]);
  }
  if (task === 'build') {
    const target = await p.select({ message: 'Choose what to build', options: [
      { value: 'all', label: 'VS Code + JetBrains (output/vscode + output/jetbrains; OpenIDEA builds separately)' }, { value: 'vscode', label: 'VS Code .vsix' },
      { value: 'jetbrains', label: 'JetBrains plugin .zip' }, { value: 'openidea', label: 'OpenIDEA plugin .oiplugin (output/openidea, unsigned)' },
    ] });
    if (p.isCancel(target)) return p.cancel('Cancelled.');
    return runBuild([target]);
  }
  if (task === 'jetbrains') {
    const action = await p.select({ message: 'Choose a JetBrains task', options: [
      { value: 'build', label: 'Build plugin zip' }, { value: 'run', label: 'Run a sandbox IDE with the plugin' },
      { value: 'verify', label: 'Run the plugin verifier' },
    ] });
    if (p.isCancel(action)) return p.cancel('Cancelled.');
    return runJetbrains([action]);
  }
  if (task === 'openidea') {
    const action = await p.select({ message: 'Choose an OpenIDEA task', options: [
      { value: 'build', label: 'Build plugin (sidecar, settings schema, wasm)' }, { value: 'test', label: 'Run cargo tests' },
      { value: 'check', label: 'Validate the plugin (openidea-plugin check)' }, { value: 'package', label: 'Build and pack a .oiplugin' },
    ] });
    if (p.isCancel(action)) return p.cancel('Cancelled.');
    return runOpenidea([action]);
  }
  const bump = await p.select({ message: 'Choose a release version bump', options: [
    { value: 'patch', label: 'Patch' }, { value: 'minor', label: 'Minor' }, { value: 'major', label: 'Major' },
    { value: 'rc', label: 'Release candidate', hint: 'for testers; CHANGELOG.md stays unchanged' },
  ] });
  if (p.isCancel(bump)) return p.cancel('Cancelled.');
  const push = await p.confirm({ message: 'Push the release tag after creating it? This starts the publishing workflow.', initialValue: false });
  if (p.isCancel(push)) return p.cancel('Cancelled.');
  return prepareRelease(push ? [bump, '--push'] : [bump]);
}

/** `check` runs the compiled core (pnpm cli core compile); the scan engine is not duplicated here. Its exit codes are in src/cli/check.ts. */
// Exit 2 covers a setup or internal failure too, so it never collides with 1 (a Finding met --fail-on).
async function runCheckCommand(args) {
  const compiled = path.join(root, 'dist', 'cli', 'check.js');
  if (!fs.existsSync(compiled)) {
    console.error('The core is not compiled. Run "pnpm cli core compile" first.');
    return 2;
  }
  try {
    return await require(compiled).runCheck(args, undefined, { version: readVersionConfig().version });
  } catch (error) {
    console.error(`check failed unexpectedly: ${error.message}`);
    return 2;
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) { process.exitCode = await interactive(); return; }
  if (command === '--help' || command === '-h') {
    console.log('Usage: pnpm cli [version|changelog|core|build|vscode|jetbrains|openidea|media|smoke|release|next-version|check] [arguments]\nRun without arguments to choose a task interactively.');
    return;
  }
  if (command === 'check') {
    process.exitCode = await runCheckCommand(args);
    return;
  }
  const status = command === 'version' ? editVersionFiles(args)
    : command === 'changelog' ? manageChangelog(args)
      : command === 'core' ? runCore(args)
        : command === 'build' ? runBuild(args)
        : command === 'vscode' ? runVscode(args)
        : command === 'jetbrains' ? runJetbrains(args)
        : command === 'openidea' ? runOpenidea(args)
        : command === 'media' ? await require('./media').main(args)
        : command === 'smoke' ? await require('./smoke').main(args)
      : command === 'release' ? prepareRelease(args)
        : command === 'next-version' ? printNextBuildVersion(args) : undefined;
  if (status === undefined) throw new Error(`Unknown task: ${command}`);
  process.exitCode = status;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  sdkLockProblem, bumpVersion, changelogProblems, editVersionFiles, formatReleaseNotes, isCandidate, manageChangelog,
  lastReleaseTag, nextBuildVersion, notesToHtml, releaseNotesBody, parseChangelog, readVersionConfig, renderChangelog,
};
