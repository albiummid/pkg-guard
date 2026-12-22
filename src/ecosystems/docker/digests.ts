// Digest pins: `node:22-alpine@sha256:...` always is the same image, a tag alone is not. An Update of a pinned image moves the digest
// along with the tag, and a tag that moves by design gets a Finding that offers the pin.
import type { DigestSupport, RegistryContext } from '../adapter';
import type { DepEntry, Finding, RegistryInfo, ScanResult, Settings } from '../../types';
import { knownDigest, lookupDigest, lookupTags } from './registry';
import { DEFAULT_TAG } from './reference';
import { dockerVersions, isFloating, tagOf } from './tags';

export const digestOf = (range: string): string | undefined => /sha256:[a-f0-9]{64}$/.exec(range)?.[0];

/** The entry's tag is written on its own line, or it has none; not when it comes from a build argument (see DepEntry.versionStart). */
const editable = (e: DepEntry): boolean => e.range === '' || e.versionStart < e.versionEnd;

/** `tag` as the entry should declare it: with its digest when the entry is pinned now and the digest is known. */
export function withDigest(e: DepEntry, tag: string): string {
  const digest = digestOf(e.range) && knownDigest(e.name, tag);
  return digest ? `${tag}@${digest}` : tag;
}

export const dockerDigests: DigestSupport = {
  async prepare(r: ScanResult, s: Settings, ctx: RegistryContext) {
    const problems = new Map<string, string[]>();
    await Promise.all([...new Map(r.entries.map((e) => [e.name, e])).values()].map(async (e) => {
      const { problem } = await lookupTags(e.name, ctx.trusted);
      if (problem) {
        problems.set(problem, [...(problems.get(problem) ?? []), e.name]);
        return;
      }
      const pinned = !!digestOf(e.range);
      const tag = tagOf(e.range) || (pinned ? '' : DEFAULT_TAG);
      const wanted = new Set<string>();
      if (tag && s.docker?.checkDigests !== false && (pinned || isFloating(tag))) wanted.add(tag);
      // an Update of a pinned image needs the digest of its new tag
      const info = r.info.get(e.name);
      if (pinned && info) for (const target of Object.values(dockerVersions.bumpTargets(tag, info.versions))) wanted.add(target);
      await Promise.all([...wanted].map((t) => lookupDigest(e.name, t, ctx.trusted)));
    }));
    for (const [problem, names] of problems) r.notes.push(`no update information for ${names.join(', ')}: ${problem}`);
  },

  update(e: DepEntry, tag: string, _info: RegistryInfo) {
    if (!editable(e)) return { note: 'its tag comes from a build argument (ARG); change it there' };
    const range = withDigest(e, tag);
    if (!digestOf(e.range)) return { range };
    return digestOf(range) ? { range, note: 'moves the digest along' } : { range, note: 'removes the digest pin, because the digest of the new tag could not be read' };
  },

  findings(e: DepEntry, _r: ScanResult, s: Settings): Finding[] {
    if (s.docker?.checkDigests === false) return [];
    const ignore = { type: 'ignorePackage', name: dockerPackageName(e.name), title: `Don't suggest updates for ${dockerPackageName(e.name)}` } as const;
    const pinned = digestOf(e.range);
    const tag = tagOf(e.range);
    const pin = (t: string, lead: string, title: string): Finding['fixes'] => {
      const digest = knownDigest(e.name, t);
      return digest && editable(e) ? [{ type: 'setVersion', range: `${lead}${t}@${digest}`, title }] : [];
    };
    if (pinned) {
      const now = tag ? knownDigest(e.name, tag) : undefined;
      if (!now || now === pinned) return [];
      return [{
        kind: 'outdated', entry: e, level: 'info', inline: '↻ newer digest',
        message: `${e.name}: ${tag} now points to another image than the pinned digest, usually a rebuild with security updates`,
        fixes: [...pin(tag, '', `Update the digest of ${e.name} (${tag})`), ignore],
      }];
    }
    const effective = tag || DEFAULT_TAG;
    // a tag the registry does not have (an image built locally) has nothing to pin to
    if (!isFloating(effective) || (effective !== DEFAULT_TAG && !knownDigest(e.name, effective))) return [];
    return [{
      kind: 'outdated', entry: e, level: 'info', inline: '⚓ not pinned',
      message: `${e.name}: ${tag ? `the tag ${tag}` : `no tag means ${DEFAULT_TAG}, which`} moves to newer images, so two builds can use different ones. Name a more specific version, or pin the digest`,
      fixes: [...pin(effective, tag ? '' : ':', `Pin ${e.name} to the current digest of ${effective}`), ignore],
    }];
  },
};

/** The repository of a dependency name, which has a tag as well when a Dockerfile uses several tags of one image. */
export function dockerPackageName(name: string): string {
  const base = name.split('@')[0];
  const colon = base.indexOf(':', base.lastIndexOf('/') + 1);
  return colon < 0 ? base : base.slice(0, colon);
}
