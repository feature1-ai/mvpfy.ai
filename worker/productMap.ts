import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  ClassRelation,
  CodeClass,
  classRelations,
  importsOf,
  jsClasses,
  pyClasses,
} from './codeStructure';

/**
 * A map of a product, read from its repositories (and its database, when
 * the workspace connects one), for the Design and architecture page.
 *
 * Everything here is read exactly: tables and foreign keys from Prisma
 * schemas, SQL migrations and the live database; joins written in SQL;
 * Express routes; sizes and git history. Each fact says where it came from,
 * down to the file and line, so a person can check it. Nothing here is
 * guessed: what an AI adds (answers, summaries) is kept apart and marked.
 */

export const MAP_FILE = 'product-map.json';

export type TableSource = 'prisma' | 'migration' | 'database';

export interface Where {
  path: string;
  line: number;
}

export interface Column {
  name: string;
  type: string;
  key?: 'pk' | 'unique';
  /** The table a foreign key on this column points at. */
  references?: string;
}

export interface Table {
  name: string;
  sources: TableSource[];
  columns: Column[];
  at?: Where;
}

export interface Relation {
  from: string;
  column: string;
  to: string;
  source: TableSource;
}

/** Two tables joined in the code's SQL with no foreign key between them. */
export interface CodeJoin {
  a: string;
  b: string;
  on: string;
  at: Where;
}

export interface Route {
  method: string;
  path: string;
  at: Where;
}

export interface CodeFile {
  path: string;
  lines: number;
  changes: number;
}

export interface Finding {
  rule: string;
  severity: string;
  message: string;
  at: Where;
}

export interface ProductMap {
  v: 1;
  builtAt: string;
  repositories: Array<{ name: string; branch: string; commit: string }>;
  tables: Table[];
  relations: Relation[];
  joins: CodeJoin[];
  routes: Route[];
  /** Which tables each code file names. */
  uses: Record<string, string[]>;
  /** Classes and interfaces, and what each creates and uses. */
  classes: CodeClass[];
  classRelations: ClassRelation[];
  /** Which files each file imports, among the product's own. */
  imports: Record<string, string[]>;
  /** When the classes were read again on their own, after the rest of the map. */
  classesFrom?: {
    builtAt: string;
    repositories: Array<{ name: string; branch: string; commit: string }>;
  };
  folders: Array<{ path: string; lines: number }>;
  files: CodeFile[];
  semgrep: { ran: boolean; reason?: string; findings: Finding[] };
}

// -- Prisma ----------------------------------------------------------------

const PRISMA_SCALARS = new Set([
  'String',
  'Int',
  'BigInt',
  'Float',
  'Decimal',
  'Boolean',
  'DateTime',
  'Json',
  'Bytes',
  'Unsupported',
]);

/** Tables and relations a Prisma schema describes. */
export function prismaTables(
  text: string,
  file: string
): { tables: Table[]; relations: Relation[] } {
  const tables: Table[] = [];
  const relations: Relation[] = [];
  const lines = text.split('\n');
  const enums = new Set([...text.matchAll(/^enum\s+(\w+)/gm)].map((m) => m[1] as string));
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i]?.match(/^model\s+(\w+)\s*\{/);
    if (!head?.[1]) continue;
    let name = head[1];
    const columns: Column[] = [];
    let j = i + 1;
    for (; j < lines.length && !/^\}/.test(lines[j] ?? ''); j++) {
      const line = (lines[j] ?? '').trim();
      const mapped = line.match(/^@@map\(\s*"([^"]+)"/);
      if (mapped?.[1]) name = mapped[1];
      const field = line.match(/^(\w+)\s+(\w+)(\[\])?(\?)?(.*)$/);
      if (!field?.[1] || !field[2] || line.startsWith('@@')) continue;
      const [, fieldName, type, list, , rest = ''] = field;
      if (list) continue;
      const relation = rest.match(
        /@relation\([^)]*fields:\s*\[([^\]]+)\][^)]*references:\s*\[([^\]]+)\]/
      );
      if (relation?.[1]) {
        for (const column of relation[1].split(',').map((c) => c.trim())) {
          relations.push({ from: '', column, to: type, source: 'prisma' });
        }
        continue;
      }
      if (!PRISMA_SCALARS.has(type) && !enums.has(type)) continue;
      const column: Column = {
        name: fieldName,
        type: type + (rest.match(/@db\.(\w+)/)?.[1] ? ` · ${rest.match(/@db\.(\w+)/)?.[1]}` : ''),
      };
      if (/@id\b/.test(rest)) column.key = 'pk';
      else if (/@unique\b/.test(rest)) column.key = 'unique';
      columns.push(column);
    }
    for (const r of relations) if (r.from === '') r.from = name;
    tables.push({ name, sources: ['prisma'], columns, at: { path: file, line: i + 1 } });
    i = j;
  }
  // A relation names the model; a mapped model is known by its table.
  const byModel = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i]?.match(/^model\s+(\w+)\s*\{/);
    if (!head?.[1]) continue;
    let j = i + 1;
    for (; j < lines.length && !/^\}/.test(lines[j] ?? ''); j++) {
      const mapped = (lines[j] ?? '').trim().match(/^@@map\(\s*"([^"]+)"/);
      if (mapped?.[1]) byModel.set(head[1], mapped[1]);
    }
  }
  for (const r of relations) r.to = byModel.get(r.to) ?? r.to;
  for (const r of relations) {
    const column = tables.find((t) => t.name === r.from)?.columns.find((c) => c.name === r.column);
    if (column) column.references = r.to;
  }
  return { tables, relations };
}

// -- SQL migrations --------------------------------------------------------

const IDENT = '"?([A-Za-z_][\\w$]*)"?';
const TABLE_NAME = `(?:${IDENT}\\.)?${IDENT}`;

function bareName(schema: string | undefined, name: string | undefined): string {
  return (name ?? schema ?? '').toLowerCase();
}

/** Split a CREATE TABLE body at its top-level commas. */
function topLevelParts(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/** Tables, columns and foreign keys that SQL creates and alters. */
export function sqlTables(text: string, file: string): { tables: Table[]; relations: Relation[] } {
  const sql = text.replace(/--[^\n]*/g, (c) => ' '.repeat(c.length));
  const tables: Table[] = [];
  const relations: Relation[] = [];
  const create = new RegExp(
    `create\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${TABLE_NAME}\\s*\\(`,
    'gi'
  );
  for (const m of sql.matchAll(create)) {
    const name = bareName(m[1], m[2]);
    let depth = 1;
    let k = (m.index ?? 0) + m[0].length;
    const start = k;
    for (; k < sql.length && depth > 0; k++) {
      if (sql[k] === '(') depth++;
      if (sql[k] === ')') depth--;
    }
    const body = sql.slice(start, k - 1);
    const columns: Column[] = [];
    for (const part of topLevelParts(body)) {
      const fk = part.match(
        new RegExp(`foreign\\s+key\\s*\\(([^)]+)\\)\\s*references\\s+${TABLE_NAME}`, 'i')
      );
      if (fk?.[1]) {
        for (const column of fk[1].split(',')) {
          relations.push({
            from: name,
            column: column.trim().replace(/"/g, ''),
            to: bareName(fk[2], fk[3]),
            source: 'migration',
          });
        }
        continue;
      }
      const pk = part.match(/^primary\s+key\s*\(([^)]+)\)/i);
      if (pk?.[1]) {
        for (const c of pk[1].split(',')) {
          const col = columns.find((x) => x.name === c.trim().replace(/"/g, ''));
          if (col) col.key = 'pk';
        }
        continue;
      }
      if (/^(constraint|unique|check|exclude|like)\b/i.test(part)) continue;
      const col = part.match(
        /^"?([A-Za-z_][\w$]*)"?\s+([A-Za-z][\w ]*?(?:\([^)]*\))?(?:\[\])?)(?=\s|$)/
      );
      if (!col?.[1] || !col[2]) continue;
      const column: Column = { name: col[1], type: col[2].trim().toLowerCase() };
      if (/primary\s+key/i.test(part)) column.key = 'pk';
      else if (/\bunique\b/i.test(part)) column.key = 'unique';
      const ref = part.match(new RegExp(`references\\s+${TABLE_NAME}`, 'i'));
      if (ref) {
        column.references = bareName(ref[1], ref[2]);
        relations.push({
          from: name,
          column: column.name,
          to: column.references,
          source: 'migration',
        });
      }
      columns.push(column);
    }
    tables.push({
      name,
      sources: ['migration'],
      columns,
      at: { path: file, line: lineAt(text, m.index ?? 0) },
    });
  }
  const alterFk = new RegExp(
    `alter\\s+table\\s+(?:only\\s+)?(?:if\\s+exists\\s+)?${TABLE_NAME}[^;]*?foreign\\s+key\\s*\\(([^)]+)\\)\\s*references\\s+${TABLE_NAME}`,
    'gi'
  );
  for (const m of sql.matchAll(alterFk)) {
    for (const column of (m[3] ?? '').split(',')) {
      relations.push({
        from: bareName(m[1], m[2]),
        column: column.trim().replace(/"/g, ''),
        to: bareName(m[4], m[5]),
        source: 'migration',
      });
    }
  }
  const addColumn = new RegExp(
    `alter\\s+table\\s+(?:only\\s+)?(?:if\\s+exists\\s+)?${TABLE_NAME}\\s+add\\s+(?:column\\s+)?(?:if\\s+not\\s+exists\\s+)?"?([A-Za-z_][\\w$]*)"?\\s+([A-Za-z][\\w]*(?:\\([^)]*\\))?)([^;,]*)`,
    'gi'
  );
  for (const m of sql.matchAll(addColumn)) {
    const table = bareName(m[1], m[2]);
    if (!m[3] || /^constraint$/i.test(m[3])) continue;
    const column: Column = { name: m[3], type: (m[4] ?? '').toLowerCase() };
    const ref = (m[5] ?? '').match(new RegExp(`references\\s+${TABLE_NAME}`, 'i'));
    if (ref) {
      column.references = bareName(ref[1], ref[2]);
      relations.push({
        from: table,
        column: column.name,
        to: column.references,
        source: 'migration',
      });
    }
    tables.push({ name: table, sources: [], columns: [column] });
  }
  return { tables, relations };
}

/** One table per name: sources, columns and relations from wherever they were found. */
export function mergeTables(found: Array<{ tables: Table[]; relations: Relation[] }>): {
  tables: Table[];
  relations: Relation[];
} {
  const byName = new Map<string, Table>();
  const relations: Relation[] = [];
  const seen = new Set<string>();
  for (const { tables, relations: rels } of found) {
    for (const t of tables) {
      const key = t.name.toLowerCase();
      const had = byName.get(key);
      if (!had) {
        byName.set(key, { ...t, name: key, sources: [...t.sources], columns: [...t.columns] });
        continue;
      }
      for (const s of t.sources) if (!had.sources.includes(s)) had.sources.push(s);
      if (!had.at && t.at) had.at = t.at;
      // The live database is the truth about columns; otherwise first wins, later ones add.
      if (t.sources.includes('database') && t.columns.length) had.columns = [...t.columns];
      else {
        for (const c of t.columns) {
          const existing = had.columns.find((x) => x.name === c.name);
          if (!existing) had.columns.push(c);
          else if (c.references && !existing.references) existing.references = c.references;
        }
      }
    }
    for (const r of rels) {
      const rel = { ...r, from: r.from.toLowerCase(), to: r.to.toLowerCase() };
      const key = `${rel.from}.${rel.column}>${rel.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      relations.push(rel);
    }
  }
  // Tables only ever altered, never created where we looked, are not tables we know.
  const tables = [...byName.values()].filter((t) => t.sources.length > 0);
  for (const r of relations) {
    const col = byName.get(r.from)?.columns.find((c) => c.name === r.column);
    if (col && !col.references) col.references = r.to;
  }
  return { tables: tables.sort((a, b) => a.name.localeCompare(b.name)), relations };
}

// -- The code's own SQL ----------------------------------------------------

/**
 * Tables the code joins with no foreign key between them: the relations a
 * schema never shows. Read from `FROM t a … JOIN u b ON a.x = b.y`, aliases
 * taken from the same statement.
 */
export function codeJoins(
  text: string,
  file: string,
  known: Set<string>,
  related: Set<string>
): CodeJoin[] {
  const out: CodeJoin[] = [];
  const aliasRe =
    /\b(?:from|join)\s+(?:"?\w+"?\.)?"?([A-Za-z_]\w*)"?(?:\s+(?:as\s+)?([A-Za-z_]\w*))?/gi;
  const joinRe =
    /\bjoin\s+(?:"?\w+"?\.)?"?([A-Za-z_]\w*)"?(?:\s+(?:as\s+)?([A-Za-z_]\w*))?\s+on\s+([A-Za-z_]\w*)\.(\w+)\s*=\s*([A-Za-z_]\w*)\.(\w+)/gi;
  const keywords = new Set([
    'on',
    'where',
    'left',
    'right',
    'inner',
    'outer',
    'join',
    'cross',
    'full',
    'using',
    'group',
    'order',
    'limit',
    'lateral',
  ]);
  for (const m of text.matchAll(joinRe)) {
    const index = m.index ?? 0;
    // The statement around it: back to the start of its string, roughly.
    const before = text.slice(Math.max(0, index - 4000), index + m[0].length);
    const aliases = new Map<string, string>();
    for (const a of before.matchAll(aliasRe)) {
      const table = (a[1] ?? '').toLowerCase();
      const alias = a[2] && !keywords.has(a[2].toLowerCase()) ? a[2] : a[1];
      if (alias) aliases.set(alias, table);
      aliases.set(a[1] ?? '', table);
    }
    const left = aliases.get(m[3] ?? '') ?? (m[3] ?? '').toLowerCase();
    const right = aliases.get(m[5] ?? '') ?? (m[5] ?? '').toLowerCase();
    const a = left;
    const b = right;
    if (!known.has(a) || !known.has(b) || a === b) continue;
    const pair = [a, b].sort().join('|');
    if (related.has(pair)) continue;
    if (out.some((j) => [j.a, j.b].sort().join('|') === pair)) continue;
    out.push({ a, b, on: `${m[4]} = ${m[6]}`, at: { path: file, line: lineAt(text, index) } });
  }
  return out;
}

/** Which known tables a code file names. */
export function tablesNamed(text: string, known: Set<string>): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b([a-z_][a-z0-9_]{2,})\b/g)) {
    if (known.has(m[1] ?? '')) out.add(m[1] as string);
  }
  return [...out].sort();
}

// -- Routes ----------------------------------------------------------------

/** Express routes a file declares, without where they are mounted. */
export function expressRoutes(text: string, file: string): Route[] {
  const out: Route[] = [];
  const re =
    /\b(?:router|app|\w+Router)\.(get|post|put|patch|delete|all)\(\s*(['"`])(\/[^'"`]*)\2/g;
  for (const m of text.matchAll(re)) {
    out.push({
      method: (m[1] ?? '').toUpperCase(),
      path: m[3] ?? '',
      at: { path: file, line: lineAt(text, m.index ?? 0) },
    });
  }
  return out;
}

/** Where each routes file is mounted: `app.use('/api/x', require('./routes/x'))` and the like. */
export function mounts(text: string, file: string): Array<{ prefix: string; file: string }> {
  const required = new Map<string, string>();
  for (const m of text.matchAll(
    /\b(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)/g
  )) {
    required.set(m[1] ?? '', m[2] ?? '');
  }
  for (const m of text.matchAll(/\bimport\s+(\w+)\s+from\s+['"](\.[^'"]+)['"]/g)) {
    required.set(m[1] ?? '', m[2] ?? '');
  }
  const out: Array<{ prefix: string; file: string }> = [];
  for (const m of text.matchAll(
    /\.use\(\s*['"](\/[^'"]*)['"]\s*,\s*(?:[\w.]+\s*,\s*)*(?:require\(\s*['"](\.[^'"]+)['"]\s*\)|(\w+))\s*\)/g
  )) {
    const spec = m[2] ?? required.get(m[3] ?? '');
    if (!spec) continue;
    let target = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
    if (!/\.[cm]?[jt]s$/.test(target)) target += '.js';
    out.push({ prefix: m[1] ?? '', file: target });
  }
  return out;
}

// -- Code size -------------------------------------------------------------

export const CODE_FILE = /\.(c|m)?[jt]sx?$|\.(py|rb|go|java|kt|cs|php|rs|swift|vue|svelte|sql)$/;
const SKIPPED =
  /(^|\/)(node_modules|dist|build|vendor|\.next|coverage|__tests__|__mocks__|__testutils__|test-?utils|\.agents|\.claude|fixtures?)(\/|$)|\.(test|spec)\.[^/]+$|\.min\.js$/;

export function isMappedCode(file: string): boolean {
  return CODE_FILE.test(file) && !SKIPPED.test(file);
}

/** Lines per folder, two levels deep: where the product's code is. */
export function foldersOf(
  files: Array<{ path: string; lines: number }>
): Array<{ path: string; lines: number }> {
  const sums = new Map<string, number>();
  for (const f of files) {
    const parts = f.path.split('/');
    const folder =
      parts.length > 2
        ? parts.slice(0, 2).join('/')
        : parts.length === 2
          ? (parts[0] as string)
          : '.';
    sums.set(folder, (sums.get(folder) ?? 0) + f.lines);
  }
  return [...sums.entries()]
    .map(([p, lines]) => ({ path: p, lines }))
    .sort((a, b) => b.lines - a.lines);
}

/** How often each file changed, from `git log --name-only --format=` output. */
export function churn(gitLog: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of gitLog.split('\n')) {
    const file = line.trim();
    if (file) out.set(file, (out.get(file) ?? 0) + 1);
  }
  return out;
}

// -- Semgrep ---------------------------------------------------------------

/** Findings from `semgrep --json`, paths made relative to the checkout. */
export function semgrepFindings(json: string, prefix: string): Finding[] {
  const parsed = JSON.parse(json) as {
    results?: Array<{
      check_id?: string;
      path?: string;
      start?: { line?: number };
      extra?: { severity?: string; message?: string };
    }>;
  };
  return (parsed.results ?? []).map((r) => ({
    rule:
      String(r.check_id ?? '')
        .split('.')
        .slice(-1)[0] ?? '',
    severity: String(r.extra?.severity ?? 'INFO').toLowerCase(),
    message:
      String(r.extra?.message ?? '')
        .split('\n')[0]
        ?.slice(0, 240) ?? '',
    at: {
      path: String(r.path ?? '')
        .replace(prefix, '')
        .replace(/^\/+/, ''),
      line: Number(r.start?.line ?? 0),
    },
  }));
}

// -- The live database -----------------------------------------------------

/** Columns from `table|column|type|pk` rows, and foreign keys from `table|column|target` rows. */
export function databaseTables(
  columnRows: string,
  fkRows: string
): { tables: Table[]; relations: Relation[] } {
  const byName = new Map<string, Table>();
  for (const row of columnRows.split('\n')) {
    const [table, column, type, pk] = row.split('|');
    if (!table || !column) continue;
    const t = byName.get(table) ?? {
      name: table,
      sources: ['database'] as TableSource[],
      columns: [],
    };
    t.columns.push({
      name: column,
      type: type ?? '',
      ...(pk === 't' ? { key: 'pk' as const } : {}),
    });
    byName.set(table, t);
  }
  const relations: Relation[] = [];
  for (const row of fkRows.split('\n')) {
    const [from, column, to] = row.split('|');
    if (!from || !column || !to) continue;
    relations.push({ from, column, to: to.replace(/^public\./, ''), source: 'database' });
    const col = byName.get(from)?.columns.find((c) => c.name === column);
    if (col) col.references = to.replace(/^public\./, '');
  }
  return { tables: [...byName.values()], relations };
}

export const DATABASE_COLUMNS_SQL =
  "select c.table_name, c.column_name, c.data_type, case when exists (select 1 from information_schema.table_constraints tc join information_schema.key_column_usage k on k.constraint_name = tc.constraint_name and k.table_schema = tc.table_schema where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = c.table_schema and tc.table_name = c.table_name and k.column_name = c.column_name) then 't' else 'f' end from information_schema.columns c join information_schema.tables t on t.table_name = c.table_name and t.table_schema = c.table_schema where c.table_schema = 'public' and t.table_type = 'BASE TABLE' order by c.table_name, c.ordinal_position";

export const DATABASE_FKS_SQL =
  "select conrelid::regclass::text, a.attname, confrelid::regclass::text from pg_constraint con join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any(con.conkey) where con.contype = 'f' and con.connamespace = 'public'::regnamespace";

// -- Putting it together ---------------------------------------------------

/** Every file under a checkout that git tracks, with a reader for each. */
export interface CheckoutFiles {
  /** Paths relative to the checkout. */
  list: string[];
  read(file: string): string;
}

/**
 * The map's structure from one or more checkouts: schema from Prisma and
 * migrations, the code's joins and routes, which file names which table.
 * Size, history, the live database and Semgrep are added by the caller.
 */
export function readStructure(
  checkouts: Array<{ prefix: string; files: CheckoutFiles }>
): Pick<
  ProductMap,
  'tables' | 'relations' | 'joins' | 'routes' | 'uses' | 'classes' | 'classRelations' | 'imports'
> {
  const found: Array<{ tables: Table[]; relations: Relation[] }> = [];
  const code: Array<{ file: string; text: string }> = [];
  for (const { prefix, files } of checkouts) {
    for (const rel of files.list) {
      const file = prefix ? `${prefix}/${rel}` : rel;
      if (/\.prisma$/.test(rel) && !SKIPPED.test(rel))
        found.push(prismaTables(files.read(rel), file));
      else if (/\.sql$/.test(rel) && !SKIPPED.test(rel))
        found.push(sqlTables(files.read(rel), file));
      if (isMappedCode(rel) && !/\.sql$/.test(rel)) {
        const text = files.read(rel);
        if (text.length < 2_000_000) code.push({ file, text });
      }
    }
  }
  // Migrations written as code (knex, node-pg-migrate, raw strings).
  for (const { file, text } of code) {
    if (/migrat/i.test(file) && /create\s+table/i.test(text)) found.push(sqlTables(text, file));
  }
  return withCode(mergeTables(found), code);
}

/** The code's routes, joins and table names, given what the schema says. */
export function withCode(
  schema: { tables: Table[]; relations: Relation[] },
  code: Array<{ file: string; text: string }>
): Pick<
  ProductMap,
  'tables' | 'relations' | 'joins' | 'routes' | 'uses' | 'classes' | 'classRelations' | 'imports'
> {
  const known = new Set(schema.tables.map((t) => t.name));
  const related = new Set(schema.relations.map((r) => [r.from, r.to].sort().join('|')));
  const joins: CodeJoin[] = [];
  const routes: Route[] = [];
  const uses: Record<string, string[]> = {};
  const mounted = new Map<string, string>();
  for (const { file, text } of code) {
    for (const m of mounts(text, file)) mounted.set(m.file, m.prefix);
  }
  for (const { file, text } of code) {
    if (/\b(select|insert|update|delete)\b[\s\S]{0,400}\b(from|into|join|set)\b/i.test(text)) {
      for (const j of codeJoins(text, file, known, related)) {
        if (!joins.some((x) => [x.a, x.b].sort().join('|') === [j.a, j.b].sort().join('|')))
          joins.push(j);
      }
    }
    const prefix = mounted.get(file) ?? '';
    for (const r of expressRoutes(text, file)) {
      routes.push({ ...r, path: `${prefix}${r.path === '/' && prefix ? '' : r.path}` || '/' });
    }
    const named = tablesNamed(text, known);
    if (named.length) uses[file] = named;
  }
  // Classes, what they inherit, create and use; and which file imports which.
  const classes: CodeClass[] = [];
  for (const { file, text } of code) {
    classes.push(...(/\.py$/.test(file) ? pyClasses(text, file) : jsClasses(text, file)));
  }
  const classNames = new Set(classes.map((c) => c.name));
  const classLinks: ClassRelation[] = [];
  const imports: Record<string, string[]> = {};
  const files = new Set(code.map((c) => c.file));
  for (const { file, text } of code) {
    if (classes.some((c) => c.file === file))
      classLinks.push(...classRelations(text, file, classes, classNames));
    const imported = importsOf(text, file, files);
    if (imported.length) imports[file] = imported;
  }
  return {
    ...schema,
    joins,
    routes,
    uses,
    classes: classes.slice(0, 5000),
    classRelations: classLinks,
    imports,
  };
}

export function readMap(root: string): ProductMap | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, MAP_FILE), 'utf8')) as ProductMap;
  } catch {
    return null;
  }
}
