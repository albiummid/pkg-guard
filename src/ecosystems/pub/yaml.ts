// The block YAML of pubspec files: nested maps of scalars, with the position of each key and value. Lists and block scalars are
// skipped, and nothing throws, so a half-typed manifest still yields what can be read.
export interface YamlNode {
  key: string;
  /** the scalar, without quotes; '' for a map or an empty value */
  value: string;
  line: number;
  indent: number;
  keyStart: number;
  /** columns of the scalar inside its quotes; both just past the colon (or a trailing space) when there is none */
  valueStart: number;
  valueEnd: number;
  /** just past the value, closing quote included */
  end: number;
  children: YamlNode[];
}

const KEY = /^([ \t]*)("[^"]*"|'[^']*'|[^\s:#'"-][^:#]*?|-(?=[^\s])[^:#]*?)[ \t]*:(?=[ \t]|$)/;
const unquote = (s: string): string => (/^(["']).*\1$/.test(s) ? s.slice(1, -1) : s);

export function parseYaml(text: string): YamlNode[] {
  const roots: YamlNode[] = [];
  const stack: YamlNode[] = [];
  let skipDeeper: number | undefined;
  text.split('\n').forEach((raw, line) => {
    const src = raw.replace(/\r$/, '');
    const indent = src.length - src.trimStart().length;
    if (!src.trim() || src.trimStart().startsWith('#')) return;
    if (skipDeeper !== undefined && indent > skipDeeper) return;
    skipDeeper = undefined;
    const m = KEY.exec(src);
    if (!m) return;
    const colon = m[0].length;
    const rest = src.slice(colon);
    const from = colon + (rest.length - rest.trimStart().length);
    const body = src.slice(from);
    let value = '';
    let end = colon;
    let valueStart = colon;
    let valueEnd = colon;
    if (body && !body.startsWith('#')) {
      const quoted = /^(["'])(.*?)\1/.exec(body);
      if (quoted) {
        value = quoted[2];
        valueStart = from + 1;
        valueEnd = valueStart + value.length;
        end = valueEnd + 1;
      } else {
        value = body.replace(/\s+#.*$/, '').trimEnd();
        valueStart = from;
        end = valueEnd = from + value.length;
      }
    }
    const node: YamlNode = { key: unquote(m[2]), value, line, indent, keyStart: m[1].length, valueStart, valueEnd, end, children: [] };
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    (stack.length ? stack[stack.length - 1].children : roots).push(node);
    stack.push(node);
    if (/^[|>][+-]?$/.test(value)) skipDeeper = indent;
  });
  return roots;
}

export const child = (nodes: YamlNode[] | undefined, key: string): YamlNode | undefined => nodes?.find((n) => n.key === key);

/** The entries of a map value, written as a block or in one line (`{sdk: flutter}`). */
export function mapOf(node: YamlNode | undefined): Record<string, string> {
  if (!node) return {};
  const flow = /^\{(.*)\}$/.exec(node.value);
  if (flow) return Object.fromEntries(flow[1].split(',').map((p) => p.split(/:(.*)/s).map((s) => unquote((s ?? '').trim()))).filter((p) => p[0]).map((p) => [p[0], p[1] ?? '']));
  return Object.fromEntries(node.children.map((c) => [c.key, c.value]));
}
