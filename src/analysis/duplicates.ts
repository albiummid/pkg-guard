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
    for (const d of node.deps) {
      if (!seen.has(d)) {
        seen.add(d);
        queue.push(d);
      }
    }
  }
  return out;
}

/**
 * Packages the lockfile graph installs in two or more distinct versions, with the direct dependencies that reach each copy.
 * Copies are counted by version, so one version nested under two parents is not a duplicate. Platform binaries are not copies, and
 * an alias root (`foo: npm:lodash@3`) is no direct use of the package it installs.
 * A group is left out when every copy is pulled only by parents that are duplicated themselves, because fixing those parents dedupes
 * it. The project's own declaration of a copy is an independent puller, so such a group is kept.
 */
export function duplicateGroups(g: Graph): DuplicateGroup[] {
  const isDirect = (key: string, id: string) => g.nodes.get(id)?.name === key;
  const declared = new Set<string>();
  for (const [key, id] of g.roots) if (isDirect(key, id)) declared.add(id);

  const copies = new Map<string, GNode[]>();
  for (const n of g.nodes.values()) if (!n.platform) copies.set(n.name, [...(copies.get(n.name) ?? []), n]);
  const duplicated = (name: string) => new Set((copies.get(name) ?? []).map((n) => n.version)).size >= 2;

  const pullers = new Map<string, string[]>();
  for (const n of g.nodes.values()) for (const d of n.deps) pullers.set(d, [...(pullers.get(d) ?? []), n.id]);

  const reached = new Map<string, GNode[]>();
  for (const [host, rid] of g.roots) if (isDirect(host, rid)) reached.set(host, reach(g, rid));

  const out: DuplicateGroup[] = [];
  for (const [name, nodes] of copies) {
    const versions = [...new Set(nodes.map((n) => n.version))].sort(compare);
    if (versions.length < 2) continue;
    const explained = nodes.every((n) => {
      const by = pullers.get(n.id) ?? [];
      return !declared.has(n.id) && by.length > 0 && by.every((p) => duplicated(g.nodes.get(p)?.name ?? ''));
    });
    if (explained) continue;
    const hosts: DuplicateGroup['hosts'] = [];
    for (const [host, nodesOfHost] of reached) {
      const pulled = [...new Set(nodesOfHost.filter((n) => n.name === name && !n.platform).map((n) => n.version))].sort(compare);
      if (pulled.length) hosts.push({ name: host, versions: pulled });
    }
    if (hosts.length) out.push({ name, versions, hosts });
  }
  return out;
}
