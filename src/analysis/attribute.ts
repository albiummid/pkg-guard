import { GNode, Graph, Hit, Vuln } from '../types/index';

/** Walks the graph from every direct dependency and attributes vulnerable nodes to the dependency that pulls them in. */
export function attribute(g: Graph, vulns: Map<string, Vuln[]>): Hit[] {
  const hits: Hit[] = [];
  const rootIds = new Set(g.roots.values());
  for (const [root, rid] of g.roots) {
    const parent = new Map<string, string | null>([[rid, null]]);
    const queue = [rid];
    while (queue.length) {
      const id = queue.shift()!;
      const node: GNode | undefined = g.nodes.get(id);
      if (!node) continue;
      if (id !== rid && rootIds.has(id)) continue; // reported on its own line
      const vs = vulns.get(`${node.name}@${node.version}`);
      if (vs) {
        const path: string[] = [];
        for (let c: string | null = id; c; c = parent.get(c) ?? null) path.unshift(g.nodes.get(c)!.name);
        for (const vuln of vs) hits.push({ root, path, vuln });
      }
      for (const d of node.deps) {
        if (!parent.has(d)) {
          parent.set(d, id);
          queue.push(d);
        }
      }
    }
  }
  return hits;
}
