// Reads the `FROM` instructions of a Dockerfile / Containerfile with their text positions. Offline and tolerant: anything that is not a
// FROM is only read far enough to know where it ends.
import { stripBom } from '../../text';
import { ImageRef, parseReference } from './reference';

export interface FromImage {
  ref: ImageRef;
  /** `--platform`, when it is known without a build. */
  platform?: string;
  line: number;
  /** Columns of the image reference on its line, end exclusive. */
  start: number;
  end: number;
  /** What follows the repository: `tag`, `tag@digest`, `digest`, or '' when the reference has neither. Build arguments are expanded. */
  range: string;
  /**
   * Where `range` is written on the line, end exclusive. Both are `end` when there is nothing to replace: the reference has no tag
   * (`range` is ''), or its tag comes from a build argument (`range` is not '').
   */
  versionStart: number;
  versionEnd: number;
  /** Column from which a new `:tag` replaces what is there. Undefined when the tag cannot be edited on this line. */
  tagFrom?: number;
}

export interface DockerfileImages {
  images: FromImage[];
  /** References that could not be read, as sentences without a final period. */
  problems: string[];
}

/** An instruction with its continuation lines joined; `at` maps each character to its place in the file. */
interface Instruction {
  text: string;
  at: { line: number; col: number }[];
}

const HEREDOC = /(?:^|\s)\d*<<-?(["']?)([A-Za-z_][\w.-]*)\1(?=\s|$)/g;

/** The escape character, which a `# escape=` directive at the top may change to a backtick. */
function escapeCharacter(lines: string[]): string {
  for (const line of lines) {
    const directive = /^\s*#\s*([A-Za-z]+)\s*=\s*(\S+)\s*$/.exec(line);
    if (!directive) break;
    if (directive[1].toLowerCase() === 'escape' && directive[2] === '`') return '`';
  }
  return '\\';
}

const skipped = (line: string): boolean => /^\s*(?:#|$)/.test(line);

function instructions(text: string): Instruction[] {
  const lines = stripBom(text).split('\n').map((l) => l.replace(/\r$/, ''));
  const continued = escapeCharacter(lines) === '`' ? /`[ \t]*$/ : /\\[ \t]*$/;
  const out: Instruction[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (skipped(lines[i])) continue;
    const parts: string[] = [];
    const at: Instruction['at'] = [];
    for (; i < lines.length; i++) {
      // comments and empty lines between continuation lines are not part of the instruction
      if (parts.length && skipped(lines[i])) continue;
      const more = continued.test(lines[i]);
      const content = more ? lines[i].replace(continued, '') : lines[i];
      parts.push(content);
      for (let col = 0; col < content.length; col++) at.push({ line: i, col });
      if (!more) break;
    }
    const joined = parts.join('');
    out.push({ text: joined, at });
    if (!/^\s*(?:RUN|COPY|ADD)\s/i.test(joined)) continue;
    for (const [, , delimiter] of joined.matchAll(HEREDOC)) {
      // a delimiter that never comes is not a heredoc: reading on keeps the rest of the file from being swallowed
      const close = lines.findIndex((l, n) => n > i && l.replace(/^\t+/, '') === delimiter);
      if (close > 0) i = close;
    }
  }
  return out;
}

type Variables = Map<string, string | undefined>;

/** Expands `$VAR`, `${VAR}` and the `:-` `-` `:+` `+` forms. `missing` collects the variables that have no value. */
function expand(text: string, vars: Variables, missing: Set<string>): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '$') {
      out += text[i];
      continue;
    }
    const rest = text.slice(i + 1);
    const plain = /^[A-Za-z_]\w*/.exec(rest);
    const braced = /^\{([A-Za-z_]\w*)(:?[-+])?/.exec(rest);
    const name = plain?.[0] ?? braced?.[1];
    if (!name) {
      missing.add(rest.slice(0, 20));
      return out;
    }
    let word = '';
    if (braced) {
      let depth = 1;
      let end = braced[0].length;
      for (; end < rest.length; end++) {
        if (rest[end] === '{') depth++;
        else if (rest[end] === '}' && --depth === 0) break;
      }
      word = rest.slice(braced[0].length, end);
      i += end + 1;
    } else i += name.length;
    const value = vars.get(name);
    const operator = braced?.[2];
    // ":" also treats an empty value as unset
    const set = operator?.startsWith(':') ? !!value : value !== undefined;
    if (operator?.endsWith('+')) out += set ? expand(word, vars, missing) : '';
    else if (set && (operator || !word)) out += value;
    else if (operator) out += expand(word, vars, missing);
    else missing.add(name); // no value, or a form such as ${VAR#prefix} that is not evaluated
  }
  return out;
}

const unquote = (s: string): string => s.replace(/^(["'])(.*)\1$/, '$2');

/** The arguments BuildKit sets for every build, as a build on this machine gets them. */
function platformArguments(): Variables {
  const arch = ({ x64: 'amd64', ia32: '386' } as Record<string, string>)[process.arch] ?? process.arch;
  const vars: Variables = new Map();
  for (const side of ['TARGET', 'BUILD']) {
    vars.set(`${side}OS`, 'linux').set(`${side}ARCH`, arch).set(`${side}PLATFORM`, `linux/${arch}`).set(`${side}VARIANT`, '');
  }
  return vars;
}

/** Offset of what follows the repository in a reference as written (`:tag`, `@digest`), skipping build arguments. -1 when nothing does. */
function suffixOffset(raw: string): number {
  let depth = 0;
  let found = -1;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '{') depth++;
    else if (raw[i] === '}') depth--;
    else if (depth > 0) continue;
    else if (raw[i] === '/') found = -1; // the colon before it was a registry port
    else if (raw[i] === '@') return found < 0 ? i : found;
    else if (raw[i] === ':' && found < 0) found = i;
  }
  return found;
}

export function parseDockerfile(text: string): DockerfileImages {
  const images: FromImage[] = [];
  const problems: string[] = [];
  const platforms = platformArguments();
  const vars: Variables = new Map(platforms);
  const stages = new Set<string>();
  let seenFrom = false;

  for (const ins of instructions(text)) {
    const keyword = /^\s*([A-Za-z]+)\s+/.exec(ins.text);
    if (!keyword) continue;
    // only an ARG before the first FROM can be used in a FROM
    if (keyword[1].toUpperCase() === 'ARG' && !seenFrom) {
      for (const [word] of ins.text.slice(keyword[0].length).matchAll(/(?:[^\s"']|"[^"]*"|'[^']*')+/g)) {
        const eq = word.indexOf('=');
        if (eq < 0) {
          if (!vars.has(word)) vars.set(word, undefined);
          continue;
        }
        const missing = new Set<string>();
        const value = expand(unquote(word.slice(eq + 1)), vars, missing);
        vars.set(word.slice(0, eq), missing.size ? undefined : value);
      }
      continue;
    }
    if (keyword[1].toUpperCase() !== 'FROM') continue;
    seenFrom = true;

    const words = [...ins.text.slice(keyword[0].length).matchAll(/\S+/g)].map((m) => ({ text: m[0], offset: keyword[0].length + m.index }));
    const flags: string[] = [];
    while (words[0]?.text.startsWith('--')) flags.push(words.shift()!.text);
    const [image, as, alias] = words;
    if (!image) continue;
    const missing = new Set<string>();
    const expanded = expand(image.text, vars, missing);
    const from = ins.at[image.offset];
    const isStage = stages.has(expanded.toLowerCase());
    if (as?.text.toUpperCase() === 'AS' && alias) stages.add(expand(alias.text, vars, new Set()).toLowerCase());
    if (isStage || expanded.toLowerCase() === 'scratch') continue;

    const where = `the image on line ${from.line + 1} (${image.text})`;
    if (missing.size) {
      problems.push(`${where} was not checked: ${[...missing].join(', ')} has no default value`);
      continue;
    }
    const ref = parseReference(expanded);
    if (!ref) {
      problems.push(`${where} was not checked: it is not a valid image reference`);
      continue;
    }

    const last = ins.at[image.offset + image.text.length - 1];
    // a reference split over two lines has no single span to edit; its first line stands for it
    const oneLine = last.line === from.line;
    const end = oneLine ? last.col + 1 : from.col + 1;
    const range = [ref.tag, ref.digest].filter(Boolean).join('@');
    const item: FromImage = { ref, line: from.line, start: from.col, end, range, versionStart: end, versionEnd: end };
    const offset = suffixOffset(image.text);
    if (!oneLine) item.range ||= 'latest';
    else if (offset >= 0 && image.text.slice(offset + 1) === range) {
      item.versionStart = from.col + offset + 1;
      item.tagFrom = from.col + offset;
    } else if (!range && !image.text.includes('$')) item.tagFrom = end;
    else item.range ||= 'latest';

    const platform = flags.find((f) => f.startsWith('--platform='))?.slice('--platform='.length);
    if (platform) {
      const unknown = new Set<string>();
      const value = expand(platform, vars, unknown);
      // the build's own platform is the scanner's default, so it is not passed on
      if (!unknown.size && /^[a-z0-9]+(?:\/[a-z0-9]+){1,2}$/i.test(value) && value !== platforms.get('TARGETPLATFORM')) item.platform = value;
    }
    images.push(item);
  }
  return { images, problems };
}
