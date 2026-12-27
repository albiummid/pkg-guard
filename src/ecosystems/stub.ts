// A placeholder for an ecosystem that is registered but has no adapter yet. It reads nothing and says so, so a scan of one of its
// manifests can never read as a clean check. Delete it when the last stub is gone.
import type { EcosystemAdapter, VersionScheme } from './adapter';
import { semverOrder } from '../analysis/semverOrder';
import { versionKit } from '../analysis/versionKit';
import type { PackageManager } from '../types';

export function stubAdapter(id: string, manifestNames: readonly string[], tool: PackageManager['name']): EcosystemAdapter {
  const order = semverOrder();
  const kit = versionKit(order);
  const versions: VersionScheme = {
    compare: order.compare,
    gt: kit.gt,
    isStable: order.isStable,
    major: kit.major,
    isPrerelease: (v) => !order.isStable(v),
    series: () => null,
    crossesMajor: () => false,
    diffKind: () => null,
    satisfies: () => false,
    isRange: () => false,
    floorVersion: () => null,
    lowestVersion: () => null,
    rangePrefix: () => '',
    isTagRange: () => false,
    bumpTargets: kit.bumpTargets,
    newerVersions: kit.newerVersions,
  };
  const why = `${manifestNames[0]} is not supported yet, so none of its dependencies were checked`;
  return {
    id,
    manifestNames,
    versions,
    registry: {
      fetchInfo: async () => null,
      suggest: kit.suggest,
      pickAtLeast: kit.pickAtLeast,
      latestStable: kit.latestStable,
      changelog: async () => {
        throw new Error(why);
      },
      repoUrl: async () => {
        throw new Error(why);
      },
      clearCache: () => {},
    },
    locateDeps: () => [],
    isRegistryRange: () => false,
    resolve: async () => ({
      result: { ecosystem: id, entries: [], installed: new Map(), hits: [], info: new Map(), lock: 'none', pm: { name: tool, installCmd: '', overrideSection: '' }, source: 'none', notes: [why], vulnGaps: [why] },
      graph: { kind: 'none', nodes: new Map(), roots: new Map() },
      floorRanges: new Map(),
      unreadable: true,
    }),
    outOfSync: () => undefined,
    rangeEdits: () => [],
    addDependencyEdits: () => [],
    removeDependencyEdits: () => [],
    report: { installCommands: () => [], noteRow: () => {}, projectName: () => undefined },
  };
}
