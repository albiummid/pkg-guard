// The Docker Ecosystem adapter: the base images a Dockerfile / Containerfile names in its FROM lines, the registries they come from, tags
// as versions, digest pins, and the vulnerabilities an installed scanner finds inside the images.
import type { EcosystemAdapter, ResolvedProject } from '../adapter';
import type { DepEntry, GNode, RangeUpdate, ScanResult, Settings, TextEdit } from '../../types';
import { dockerDigests, dockerPackageName, withDigest } from './digests';
import { DockerfileImages, FromImage, parseDockerfile } from './dockerfile';
import { DEFAULT_TAG, repositoryName } from './reference';
import { dockerRegistry } from './registry';
import { dockerVulnerabilities, ScanTarget, targetsOf } from './scanner';
import { dockerVersions, tagOf } from './tags';
import { registrationOf } from '../registrations';

interface Located extends DockerfileImages {
  entries: { entry: DepEntry; image: FromImage }[];
}

/**
 * The dependencies of a Dockerfile. One is named after its repository (`node`); when the file uses several tags of a repository, the tag
 * is part of the name (`node:20-alpine`), because a scan keeps its results by name.
 */
function locate(text: string): Located {
  const { images, problems } = parseDockerfile(text);
  const ranges = new Map<string, Set<string>>();
  for (const { ref, range } of images) ranges.set(repositoryName(ref), (ranges.get(repositoryName(ref)) ?? new Set()).add(range));
  const entries = images.map((image) => {
    const repository = repositoryName(image.ref);
    const { tag, digest } = image.ref;
    const several = ranges.get(repository)!.size > 1;
    const name = several ? `${repository}${tag || !digest ? `:${tag ?? DEFAULT_TAG}` : ''}${digest ? `@${digest.slice(0, 19)}` : ''}` : repository;
    const entry: DepEntry = { name, range: image.range, section: 'dependencies', line: image.line, nameStart: image.start, end: image.end, versionStart: image.versionStart, versionEnd: image.versionEnd };
    return { entry, image };
  });
  return { images, problems, entries };
}

async function resolve(text: string, _pkgFile: string, s: Settings): Promise<ResolvedProject> {
  const { entries, problems } = locate(text);
  const result: ScanResult = {
    ecosystem: 'docker',
    entries: entries.map((e) => e.entry),
    installed: new Map(entries.map(({ entry, image }) => [entry.name, image.ref.tag ?? image.ref.digest ?? DEFAULT_TAG])),
    hits: [],
    info: new Map(),
    lock: 'none',
    pm: { name: 'docker', installCmd: '', overrideSection: '' },
    source: 'none',
    notes: [...problems],
  };
  if (s.enableVulnerabilities && problems.length) result.vulnGaps = [...problems];

  const nodes = new Map<string, GNode>();
  const roots = new Map<string, string>();
  const targets = new Map<string, ScanTarget>();
  for (const { entry, image } of entries) {
    const version = result.installed.get(entry.name)!;
    const id = `${entry.name}@${version}`;
    nodes.set(id, { id, name: entry.name, version, deps: [] });
    roots.set(entry.name, id);
    const key = JSON.stringify([image.ref, image.platform]);
    const target = targets.get(key) ?? { ref: image.ref, platform: image.platform, names: [] };
    if (!target.names.includes(entry.name)) target.names.push(entry.name);
    targets.set(key, target);
  }
  const resolved: ResolvedProject = { result, graph: { kind: 'none', nodes, roots }, floorRanges: new Map() };
  targetsOf.set(resolved, [...targets.values()]);
  return resolved;
}

function rangeEdits(text: string, updates: RangeUpdate[]): TextEdit[] {
  return locate(text).entries.flatMap(({ entry, image }) => {
    const update = updates.find((u) => u.name === entry.name);
    if (!update || image.tagFrom === undefined) return [];
    return [{ startLine: entry.line, startChar: image.tagFrom, endLine: entry.line, endChar: entry.end, newText: `:${withDigest(entry, update.version)}` }];
  });
}

export const dockerAdapter: EcosystemAdapter = {
  id: 'docker',
  manifestNames: registrationOf('docker')!.manifests,
  matchesManifest: (name) => /^(?:dockerfile|containerfile)(?:\.(?!dockerignore$|containerignore$).+)?$|.\.(?:dockerfile|containerfile)$/i.test(name),
  versions: dockerVersions,
  registry: dockerRegistry,
  locateDeps: (text) => locate(text).entries.map((e) => e.entry),
  isRegistryRange: () => true,
  packageName: dockerPackageName,
  resolve,
  outOfSync: () => undefined,
  rangeEdits,
  // a stage is written around its base image, so there is no line to add or remove on its own
  addDependencyEdits: () => [],
  removeDependencyEdits: () => [],
  digests: dockerDigests,
  vulnerabilitySource: dockerVulnerabilities,
  report: {
    installCommands: (_tool, rows) => [...new Set(rows.map((r) => `docker pull ${dockerPackageName(r.name)}:${tagOf(r.target)}`))],
    noteRow: () => {},
    projectName: () => undefined,
  },
};
