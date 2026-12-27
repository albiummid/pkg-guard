// A TOML reader with text positions, for the manifests and lockfiles written in TOML (Cargo, Python). Hand-written so the engine
// takes no dependency. `parseToml` is strict and throws; `locateToml` never throws, and skips the line it cannot read, so a
// half-typed manifest still gives the entries around it.

/**
 * One key, table header, inline-table member or array item. `path` includes array indexes ("package", "0", "name"). The offsets
 * are into the text: the key (a dotted key as a whole) and the value, quotes included. A header's node has its name as both, and
 * an array item's key span is its value span.
 */
export interface TomlNode {
  path: string[];
  value: unknown;
  keyStart: number;
  keyEnd: number;
  valueStart: number;
  valueEnd: number;
}

type Table = Record<string, unknown>;

const has = (o: object, k: string): boolean => Object.hasOwn(o, k);
/** Defines the key as an own property, so a key such as "__proto__" stays data. */
const set = (o: object, k: string, value: unknown): void => void Object.defineProperty(o, k, { value, enumerable: true, writable: true, configurable: true });
const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v);

const BARE_KEY = /[A-Za-z0-9_-]+/y;
const SCALAR = /[^\s,\]}#]+(?: \d{2}:[^\s,\]}#]+)?/y;
const NUMBER = /^[+-]?(?:\d(?:_?\d)*(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|inf|nan)$/;
const DATE = /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}.*)?|\d{2}:\d{2}:\d{2}.*)$/;
const ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

class Reader {
  pos = 0;
  readonly root: Table = {};
  readonly nodes: TomlNode[] = [];
  private table: Table = this.root;
  private path: string[] = [];
  /** tables a header already defined: a second one is an error */
  private readonly defined = new Set<object>();

  constructor(private readonly text: string) {
    if (text.charCodeAt(0) === 0xfeff) this.pos = 1;
  }

  private fail(what: string): never {
    const { line, col } = positionOf(this.text, this.pos);
    throw new Error(`TOML: ${what} at line ${line + 1}, column ${col + 1}`);
  }

  private spaces(): void {
    while (this.text[this.pos] === ' ' || this.text[this.pos] === '\t') this.pos++;
  }

  /** Spaces, comments and line breaks. */
  private blank(): void {
    for (;;) {
      const c = this.text[this.pos];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') this.pos++;
      else if (c === '#') while (this.pos < this.text.length && this.text[this.pos] !== '\n') this.pos++;
      else return;
    }
  }

  private expect(c: string): void {
    if (this.text[this.pos] !== c) this.fail(`expected "${c}"`);
    this.pos++;
  }

  private endOfLine(): void {
    this.spaces();
    const c = this.text[this.pos];
    if (c !== undefined && c !== '\n' && c !== '\r' && c !== '#') this.fail('expected the end of the line');
  }

  private match(re: RegExp): string | undefined {
    re.lastIndex = this.pos;
    const m = re.exec(this.text)?.[0];
    if (m !== undefined) this.pos += m.length;
    return m;
  }

  private key(): { parts: string[]; start: number; end: number } {
    const start = this.pos;
    const parts: string[] = [];
    let end = start;
    for (;;) {
      this.spaces();
      const c = this.text[this.pos];
      const part = c === '"' || c === "'" ? this.string() : (this.match(BARE_KEY) ?? this.fail('expected a key'));
      parts.push(part);
      end = this.pos;
      this.spaces();
      if (this.text[this.pos] !== '.') return { parts, start, end };
      this.pos++;
    }
  }

  private string(): string {
    const q = this.text[this.pos];
    const long = this.text.startsWith(q.repeat(3), this.pos);
    this.pos += long ? 3 : 1;
    if (long) {
      // a line break right after the opening quotes is not part of the string
      if (this.text[this.pos] === '\r') this.pos++;
      if (this.text[this.pos] === '\n') this.pos++;
    }
    let out = '';
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined || (!long && (c === '\n' || c === '\r'))) this.fail('unterminated string');
      if (c === q && (!long || this.text.startsWith(q.repeat(3), this.pos))) {
        this.pos += long ? 3 : 1;
        // up to two quotes may stand right before the closing three
        while (long && this.text[this.pos] === q) {
          out += q;
          this.pos++;
        }
        return out;
      }
      if (c === '\\' && q === '"') {
        const e = this.text[++this.pos];
        if (e === 'u' || e === 'U') {
          const hex = this.text.slice(this.pos + 1, this.pos + (e === 'u' ? 5 : 9));
          const code = parseInt(hex, 16);
          if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== (e === 'u' ? 4 : 8) || code > 0x10ffff) this.fail('bad unicode escape');
          out += String.fromCodePoint(code);
          this.pos += hex.length + 1;
        } else if (e !== undefined && has(ESCAPES, e)) {
          out += ESCAPES[e];
          this.pos++;
        } else if (long && e !== undefined && /\s/.test(e)) {
          while (/\s/.test(this.text[this.pos] ?? '')) this.pos++;
        } else this.fail('bad escape');
        continue;
      }
      // a CRLF file gives the same multi-line string as an LF one
      if (!(c === '\r' && this.text[this.pos + 1] === '\n')) out += c;
      this.pos++;
    }
  }

  private value(path: string[]): unknown {
    const c = this.text[this.pos];
    if (c === '"' || c === "'") return this.string();
    if (c === '[') return this.array(path);
    if (c === '{') return this.inlineTable(path);
    const at = this.pos;
    const word = this.match(SCALAR) ?? this.fail('expected a value');
    if (word === 'true' || word === 'false') return word === 'true';
    if (NUMBER.test(word)) return Number(word.replace(/_/g, '').replace(/^([+-]?)inf$/, '$1Infinity'));
    // dates and times are kept as written
    if (DATE.test(word)) return word;
    this.pos = at;
    return this.fail('not a value');
  }

  private array(path: string[]): unknown[] {
    const out: unknown[] = [];
    this.pos++;
    for (;;) {
      this.blank();
      if (this.text[this.pos] === ']') break;
      const start = this.pos;
      const at = [...path, String(out.length)];
      const node = { path: at, value: undefined as unknown, keyStart: start, keyEnd: start, valueStart: start, valueEnd: start };
      this.nodes.push(node);
      node.value = this.value(at);
      node.keyEnd = node.valueEnd = this.pos;
      out.push(node.value);
      this.blank();
      if (this.text[this.pos] !== ',') break;
      this.pos++;
    }
    this.expect(']');
    return out;
  }

  /** Line breaks and a trailing comma are accepted, which TOML 1.0 does not: they are what a half-edited table looks like. */
  private inlineTable(path: string[]): Table {
    const out: Table = {};
    this.pos++;
    for (;;) {
      this.blank();
      if (this.text[this.pos] === '}') break;
      this.pair(out, path);
      this.blank();
      if (this.text[this.pos] !== ',') break;
      this.pos++;
    }
    this.expect('}');
    return out;
  }

  private child(of: Table, k: string): Table {
    if (!has(of, k)) set(of, k, {});
    let v = of[k];
    if (Array.isArray(v)) v = v[v.length - 1];
    return isTable(v) ? v : this.fail(`"${k}" is not a table`);
  }

  private pair(table: Table, path: string[]): void {
    const key = this.key();
    this.expect('=');
    this.spaces();
    let target = table;
    for (const k of key.parts.slice(0, -1)) target = this.child(target, k);
    const last = key.parts[key.parts.length - 1];
    if (has(target, last)) this.fail(`duplicate key "${key.parts.join('.')}"`);
    const full = [...path, ...key.parts];
    const node = { path: full, value: undefined as unknown, keyStart: key.start, keyEnd: key.end, valueStart: this.pos, valueEnd: this.pos };
    this.nodes.push(node);
    node.value = this.value(full);
    node.valueEnd = this.pos;
    set(target, last, node.value);
  }

  private header(): void {
    this.pos++;
    const many = this.text[this.pos] === '[';
    if (many) this.pos++;
    const key = this.key();
    this.expect(']');
    if (many) this.expect(']');
    let table = this.root;
    const path: string[] = [];
    key.parts.forEach((k, i) => {
      const last = i === key.parts.length - 1;
      if (last && many) {
        if (!has(table, k)) set(table, k, []);
        const list = table[k];
        if (!Array.isArray(list)) this.fail(`"${k}" is not an array of tables`);
        const item: Table = {};
        list.push(item);
        path.push(k, String(list.length - 1));
        table = item;
        return;
      }
      // a header below an array of tables belongs to its last item
      const holder = table[k];
      table = this.child(table, k);
      path.push(k);
      if (Array.isArray(holder)) path.push(String(holder.length - 1));
    });
    if (!many) {
      if (this.defined.has(table)) this.fail(`table "${key.parts.join('.')}" is defined twice`);
      this.defined.add(table);
    }
    this.table = table;
    this.path = path;
    this.nodes.push({ path, value: table, keyStart: key.start, keyEnd: key.end, valueStart: key.start, valueEnd: key.end });
  }

  read(tolerant: boolean): void {
    for (;;) {
      this.blank();
      if (this.pos >= this.text.length) return;
      const start = this.pos;
      const nodes = this.nodes.length;
      try {
        if (this.text[this.pos] === '[') this.header();
        else this.pair(this.table, this.path);
        this.endOfLine();
      } catch (e) {
        if (!tolerant) throw e;
        // what was not read to its end is dropped, and reading goes on at the next line
        this.nodes.splice(nodes, this.nodes.length - nodes, ...this.nodes.slice(nodes).filter((n) => n.value !== undefined));
        const next = this.text.indexOf('\n', start);
        if (next < 0) return;
        this.pos = next + 1;
      }
    }
  }
}

/** The document as plain objects. Throws on input that is not valid TOML. */
export function parseToml(text: string): Record<string, unknown> {
  const r = new Reader(text);
  r.read(false);
  return r.root;
}

/** Every key, header and value with its position, in text order. Never throws. */
export function locateToml(text: string): TomlNode[] {
  const r = new Reader(text);
  r.read(true);
  return r.nodes;
}

/** The zero-based line and column of an offset; a CR counts as part of the line it ends. */
export function positionOf(text: string, offset: number): { line: number; col: number } {
  let line = 0;
  let start = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
    line++;
    start = i + 1;
  }
  return { line, col: offset - start };
}
