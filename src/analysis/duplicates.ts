import { DuplicateGroup, GNode, Graph } from '../types/index';
import { compare } from '../versions/semver';

/** Every node reachable from `from`, the node itself included. */
function reach(g: Graph, from: string): GNode[] {
  const seen = new Set<string>([from]);
  const queue = [from];
  const out: GNode[] = [];
  while (queue.length) {
    const node = g.nodes.get(queue.shift()!);
    if (!node) continue;
    out.push(node);
    for (const d of node.deps) if (!seen.has(d)) {
      seen.add(d);
      queue.push(d);
    }
  }
  return out;
}

/**
 * Packages the lockfile graph installs more than once (two or more copies), with the direct dependencies that reach each copy.
 * A group is left out when every copy is pulled only by parents that are duplicated themselves, because fixing those parents
 * dedupes it. The project's own declaration of a copy is an independent puller, so such a group is kept.
 */
export function duplicateGroups(g: Graph): DuplicateGroup[] {
  const copies = new Map<string, GNode[]>();
  for (const n of g.nodes.values()) copies.set(n.name, [...(copies.get(n.name) ?? []), n]);
  const pullers = new Map<string, string[]>();
  for (const n of g.nodes.values()) for (const d of n.deps) pullers.set(d, [...(pullers.get(d) ?? []), n.id]);
  const declared = new Set(g.roots.values());
  const duplicated = (name: string) => (copies.get(name)?.length ?? 0) > 1;

  const reached = new Map<string, GNode[]>();
  for (const [host, rid] of g.roots) reached.set(host, reach(g, rid));

  const out: DuplicateGroup[] = [];
  for (const [name, nodes] of copies) {
    if (nodes.length < 2) continue;
    const explained = nodes.every((n) => {
      const by = pullers.get(n.id) ?? [];
      return !declared.has(n.id) && by.length > 0 && by.every((p) => duplicated(g.nodes.get(p)?.name ?? ''));
    });
    if (explained) continue;
    const hosts: DuplicateGroup['hosts'] = [];
    for (const [host, nodesOfHost] of reached) {
      const versions = nodesOfHost.filter((n) => n.name === name).map((n) => n.version);
      if (versions.length) hosts.push({ name: host, versions });
    }
    if (!hosts.length) continue;
    out.push({ name, versions: nodes.map((n) => n.version).sort(compare), hosts });
  }
  return out;
}
