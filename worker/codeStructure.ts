import * as path from 'node:path';

/**
 * The code's own structure, read exactly: its classes and interfaces, what
 * each inherits, implements, creates and uses, and which file imports which.
 * For the Classes view of Design and architecture, drawn like a UML class
 * diagram around one class (or one file, for code that is mostly functions).
 */

export interface CodeClass {
  name: string;
  kind: 'class' | 'interface';
  file: string;
  line: number;
  extends?: string;
  implements: string[];
  methods: string[];
  fields: string[];
}

export interface ClassRelation {
  from: string;
  to: string;
  kind: 'creates' | 'uses';
  file: string;
  line: number;
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/** The text between a `{` at `open` and the brace that closes it, strings and comments skipped. */
export function bodyFrom(text: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

/** The members declared directly in a class body (depth 1), as methods and fields. */
function membersOf(body: string): { methods: string[]; fields: string[] } {
  const methods: string[] = [];
  const fields: string[] = [];
  let depth = 0;
  let line = '';
  const keywords = new Set([
    'if',
    'for',
    'while',
    'switch',
    'catch',
    'return',
    'function',
    'else',
    'do',
    'try',
  ]);
  const flush = () => {
    const l = line.trim();
    line = '';
    if (!l || l.startsWith('//') || l.startsWith('*') || l.startsWith('/*') || l.startsWith('@'))
      return;
    const method = l.match(
      /^(?:(?:public|private|protected|static|async|override|readonly|abstract|get|set)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/
    );
    if (method?.[1] && !keywords.has(method[1])) {
      if (!methods.includes(method[1])) methods.push(method[1]);
      return;
    }
    const field = l.match(
      /^(?:(?:public|private|protected|static|readonly|declare|override)\s+)*(#?[A-Za-z_$][\w$]*)\s*[?!]?\s*(?::\s*([^=;]+?))?\s*(?:=|;|$)/
    );
    if (field?.[1] && !keywords.has(field[1])) {
      const typed = field[2] ? `${field[1]}: ${field[2].trim()}` : field[1];
      if (!fields.includes(typed)) fields.push(typed);
    }
  };
  for (const ch of body) {
    if (depth === 0) {
      if (ch === '\n' || ch === ';') {
        flush();
        continue;
      }
      if (ch === '{') {
        flush();
        depth++;
        continue;
      }
      line += ch;
    } else if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  flush();
  return { methods: methods.slice(0, 60), fields: fields.slice(0, 40) };
}

const JS_CLASS =
  /^[ \t]*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(class|interface)\s+([A-Z_$][\w$]*)\s*(?:<[^{]*?>)?\s*(?:extends\s+([\w$.]+(?:\s*<[^{]*?>)?(?:\s*,\s*[\w$.]+(?:\s*<[^{]*?>)?)*))?\s*(?:implements\s+([\w$.,\s<>]+?))?\s*\{/gm;

const strip = (name: string) => name.replace(/<.*$/s, '').trim().split('.').slice(-1)[0] ?? '';

/** Classes and interfaces in JavaScript or TypeScript. */
export function jsClasses(text: string, file: string): CodeClass[] {
  const out: CodeClass[] = [];
  for (const m of text.matchAll(JS_CLASS)) {
    const kind = m[1] === 'interface' ? 'interface' : 'class';
    const open = (m.index ?? 0) + m[0].length - 1;
    const members = membersOf(bodyFrom(text, open));
    const parents = (m[3] ?? '').split(',').map(strip).filter(Boolean);
    const implemented = (m[4] ?? '').split(',').map(strip).filter(Boolean);
    out.push({
      name: m[2] ?? '',
      kind,
      file,
      line: lineAt(text, m.index ?? 0) + ((m[0].match(/^\s*\n/)?.[0].split('\n').length ?? 1) - 1),
      // An interface extends interfaces: those are what it builds on, like implementing.
      ...(kind === 'class' && parents[0] ? { extends: parents[0] } : {}),
      implements: kind === 'interface' ? parents : implemented,
      ...members,
    });
  }
  return out;
}

/** Classes in Python. */
export function pyClasses(text: string, file: string): CodeClass[] {
  const out: CodeClass[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]?.match(/^class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/);
    if (!m?.[1]) continue;
    const bases = (m[2] ?? '')
      .split(',')
      .map((b) => b.trim())
      .filter((b) => b && !b.includes('=') && b !== 'object')
      .map((b) => b.split('.').slice(-1)[0] as string);
    const methods: string[] = [];
    const fields: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j] ?? '';
      if (/^\S/.test(l)) break;
      const def = l.match(/^ {4}(?:async\s+)?def\s+(\w+)\s*\(/);
      if (def?.[1]) methods.push(def[1]);
      const field = l.match(/^ {4}(\w+)\s*(?::\s*([^=]+?))?\s*=/);
      if (field?.[1]) fields.push(field[2] ? `${field[1]}: ${field[2].trim()}` : field[1]);
    }
    const [first, ...rest] = bases;
    out.push({
      name: m[1],
      kind: 'class',
      file,
      line: i + 1,
      ...(first ? { extends: first } : {}),
      implements: rest,
      methods: methods.slice(0, 60),
      fields: fields.slice(0, 40),
    });
  }
  return out;
}

/** What each class creates (`new X(`) and uses (a field or parameter typed as X), among known classes. */
export function classRelations(
  text: string,
  file: string,
  classes: CodeClass[],
  known: Set<string>
): ClassRelation[] {
  const out: ClassRelation[] = [];
  const seen = new Set<string>();
  for (const c of classes.filter((x) => x.file === file)) {
    const start = text
      .split('\n')
      .slice(0, c.line - 1)
      .join('\n').length;
    const open = text.indexOf('{', start);
    if (open === -1) continue;
    const body = bodyFrom(text, open);
    const at = (index: number) => c.line + body.slice(0, index).split('\n').length - 1;
    const add = (to: string, kind: ClassRelation['kind'], index: number) => {
      if (to === c.name || !known.has(to)) return;
      const key = `${c.name}>${to}:${kind}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ from: c.name, to, kind, file, line: at(index) });
    };
    for (const m of body.matchAll(/\bnew\s+([A-Z][\w$]*)\s*[(<]/g))
      add(m[1] ?? '', 'creates', m.index ?? 0);
    for (const m of body.matchAll(/[\w$?]\s*:\s*(?:readonly\s+)?([A-Z][\w$]*)\b/g))
      add(m[1] ?? '', 'uses', m.index ?? 0);
  }
  return out;
}

/** Files this one imports, resolved to paths among `files` (relative imports only). */
export function importsOf(text: string, file: string, files: Set<string>): string[] {
  const out = new Set<string>();
  const re =
    /(?:\bimport\s+(?:[^'"]*?\s+from\s+)?|\brequire\(\s*|\bimport\(\s*|\bfrom\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const m of text.matchAll(re)) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1] ?? ''));
    const candidates = [
      base,
      ...['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue'].map(
        (e) => base.replace(/\.(js|mjs|cjs)$/, '') + e
      ),
      ...['index.ts', 'index.tsx', 'index.js'].map((i) => `${base}/${i}`),
    ];
    const found = candidates.find((c) => files.has(c));
    if (found && found !== file) out.add(found);
  }
  for (const m of text.matchAll(/^\s*from\s+(\.+)([\w.]*)\s+import\s/gm)) {
    const ups = (m[1] ?? '.').length - 1;
    let dir = path.posix.dirname(file);
    for (let i = 0; i < ups; i++) dir = path.posix.dirname(dir);
    const mod = path.posix.join(dir, ...(m[2] ?? '').split('.').filter(Boolean));
    const found = [`${mod}.py`, `${mod}/__init__.py`].find((c) => files.has(c));
    if (found && found !== file) out.add(found);
  }
  return [...out].sort();
}
