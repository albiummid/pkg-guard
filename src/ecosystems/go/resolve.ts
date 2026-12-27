// What the Go adapter works out of a go.mod before any network call. go.mod names the selected version of every module, so it is
// the lockfile too. Which direct requirement pulls in an indirect one is only known by `go mod graph`, which runs in a trusted
// workspace; without it each indirect requirement is checked on its own line.
import { isPrivateModule } from './private';
import * as path from 'path';
import type { ResolvedProject, ScanOptions } from '../adapter';
import { runProgram } from '../../programs';
import { DepEntry, ScanResult, Settings } from '../../types';
import { Graph } from '../../types/index';
import { entriesOf, parseGoMod } from './gomod';
import { bare, order } from './version';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const idOf = (name: string, version: string) => `${name}@${version}`;

/** `GOTOOLCHAIN=local` and `GOPROXY=off` keep the command from downloading anything. */
const GRAPH_ENV = { GOTOOLCHAIN: 'local', GOPROXY: 'off', GOFLAGS: '-mod=readonly', GOWORK: 'off' };

interface Edge {
  from?: { name: string; version: string };
  to: { name: string; version: string };
}

function readGraph(stdout: string): Edge[] {
  const module = (s: string) => {
    const at = s.indexOf('@');
    return at < 0 ? undefined : { name: s.slice(0, at), version: bare(s.slice(at + 1)) };
  };
  return stdout.split('\n').flatMap((line) => {
    const [a, b] = line.trim().split(/\s+/);
    const to = b ? module(b) : undefined;
    // `go@1.22` and `toolchain@...` are not modules
    return to && to.name !== 'go' && to.name !== 'toolchain' ? [{ from: module(a), to }] : [];
  });
}

/**
 * The graph of the selected versions. `go mod graph` lists every version any module asks for; only the selected one of each is
 * kept (the go.mod version, else the highest), or one module would look installed many times.
 */
function selectedGraph(edges: Edge[], required: Map<string, string>): Graph {
  const selected = new Map(required);
  for (const { to } of edges) {
    if (required.has(to.name)) continue;
    const have = selected.get(to.name);
    if (!have || order.compare(to.version, have) > 0) selected.set(to.name, to.version);
  }
  const nodes: Graph['nodes'] = new Map([...selected].map(([name, version]) => [idOf(name, version), { id: idOf(name, version), name, version, deps: [] as string[] }]));
  for (const { from, to } of edges) {
    if (!from || selected.get(from.name) !== from.version || !selected.has(to.name)) continue;
    const node = nodes.get(idOf(from.name, from.version))!;
    const dep = idOf(to.name, selected.get(to.name)!);
    if (dep !== node.id && !node.deps.includes(dep)) node.deps.push(dep);
  }
  return { kind: 'go', nodes, roots: new Map() };
}

function reachable(g: Graph): Set<string> {
  const seen = new Set<string>();
  const queue = [...g.roots.values()];
  while (queue.length) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...(g.nodes.get(id)?.deps ?? []));
  }
  return seen;
}

export async function resolveGoProject(text: string, pkgFile: string, s: Settings, _opts: ScanOptions): Promise<ResolvedProject> {
  const dir = path.dirname(pkgFile);
  const mod = parseGoMod(text);
  const notes: string[] = [];
  const indirect = new Set(mod.requires.filter((r) => r.indirect).map((r) => r.path));
  const entries = entriesOf(mod);
  const result: ScanResult = {
    ecosystem: 'Go', entries, installed: new Map(), hits: [], info: new Map(), lock: 'none',
    pm: { name: 'go', installCmd: 'go mod download', overrideSection: 'require', root: dir },
    source: 'none', notes, indirect,
  };
  const problem = (why: string) => {
    notes.push(why);
    (result.vulnGaps ??= []).push(why);
  };
  if (mod.problems.length) problem(`parts of go.mod could not be read, so their modules are not checked: ${mod.problems.join(', ')}`);

  // what is really used: a `replace` changes a version or swaps the module, an `exclude` makes Go move past a version
  const used = new Map<string, { entry: DepEntry; version: string }>();
  const local: string[] = [];
  const swapped: string[] = [];
  const excluded: string[] = [];
  const hidden: string[] = [];
  for (const e of entries) {
    if (isPrivateModule(e.name)) {
      hidden.push(e.name);
      continue;
    }
    const rules = mod.replaces.filter((r) => r.from === e.name && (!r.fromVersion || r.fromVersion === e.range));
    const rule = rules.find((r) => r.fromVersion) ?? rules[0];
    let version = bare(e.range);
    if (rule) {
      // what the require line says is not what is built, so no Fix is written there (an empty version span inside the line)
      e.versionEnd = e.versionStart;
      if (!rule.toVersion) {
        local.push(e.name);
        continue;
      }
      if (rule.to !== e.name) {
        swapped.push(`${e.name} (by ${rule.to} ${rule.toVersion})`);
        continue;
      }
      version = bare(rule.toVersion);
    } else if (mod.excludes.some((x) => x.path === e.name && x.version === e.range)) {
      excluded.push(`${e.name} ${e.range}`);
      continue;
    }
    used.set(e.name, { entry: e, version });
  }
  if (hidden.length) problem(`private modules (GOPRIVATE) are not looked up, so not checked: ${hidden.join(', ')}`);
  if (local.length) problem(`replaced by a local folder, so not checked: ${local.join(', ')}`);
  if (swapped.length) problem(`replaced by another module, which is not checked: ${swapped.join(', ')}`);
  if (excluded.length) problem(`required versions that go.mod excludes, so Go uses a later one that was not checked: ${excluded.join(', ')}`);

  const required = new Map([...used].map(([name, u]) => [name, u.version]));
  let graph: Graph = { kind: 'none', nodes: new Map(), roots: new Map() };
  let why: string | undefined;
  if (s.checkTransitive) {
    if (!s.trusted) why = 'the workspace is not trusted';
    else {
      const run = await runProgram('go', ['mod', 'graph'], { cwd: dir, env: GRAPH_ENV, timeout: 30_000 });
      if (run.problem !== undefined) why = run.problem;
      else graph = selectedGraph(readGraph(run.stdout), required);
      // private modules Go pulls in indirectly are not looked up either
      for (const [id, node] of graph.nodes) if (isPrivateModule(node.name)) graph.nodes.delete(id);
      for (const node of graph.nodes.values()) node.deps = node.deps.filter((d) => graph.nodes.has(d));
    }
  }
  const root = (name: string, version: string) => {
    const id = idOf(name, version);
    if (!graph.nodes.has(id)) graph.nodes.set(id, { id, name, version, deps: [] });
    graph.roots.set(name, id);
    result.installed.set(name, version);
    (result.installedFrom ??= new Map()).set(name, 'lock');
  };
  for (const [name, u] of used) if (!indirect.has(name)) root(name, u.version);
  const covered = reachable(graph);
  // an indirect requirement no direct one is seen to pull in is checked on its own line, never dropped
  if (s.checkTransitive) for (const [name, u] of used) if (indirect.has(name) && !covered.has(idOf(name, u.version))) root(name, u.version);
  result.lock = graph.kind;
  result.copies = new Map([...graph.nodes.values()].map((n) => [n.name, [n.version]]));

  const indirectUsed = [...used.keys()].filter((n) => indirect.has(n)).length;
  if (why && indirectUsed) notes.push(`go mod graph was not run (${why}), so ${count(indirectUsed, 'indirect requirement is', 'indirect requirements are')} reported on ${indirectUsed === 1 ? 'its own line' : 'their own lines'} of go.mod`);
  // only from Go 1.17 does go.mod list every module the build needs
  const [major, minor] = (mod.go ?? '0').split('.').map(Number);
  if (s.checkTransitive && graph.kind === 'none' && entries.length && !(major > 1 || (major === 1 && minor >= 17))) {
    problem(`go.mod declares Go ${mod.go ?? '(none)'}, which does not list every indirect module, so transitive dependencies are not all checked`);
  }
  return { result, graph, floorRanges: new Map() };
}
