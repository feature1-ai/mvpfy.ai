import * as fs from 'node:fs';
import * as path from 'node:path';
import { ProductMap } from './productMap';

/**
 * "How does this work?", answered from the product's own code.
 *
 * The agent walks the code from a checkout of the base branches, with the
 * product map beside it, and writes its answer as steps. The worker then
 * checks every step's citation against the checkout: a step is "read from
 * the code" only when its file and line are really there. One the agent
 * marked as read whose line is not there is shown as inferred, saying so.
 * What people see is never more certain than what was checked.
 */

export interface AnswerStep {
  title: string;
  /** For a product manager: what happens, in the product's words. */
  product: string;
  /** For an engineer: which function, which query, which column. */
  engineering: string;
  file: string;
  line: number;
  /** A table this step reads or writes, when it is a database step. */
  table?: string;
  kind: 'read' | 'inferred';
  /** Why an inferred step is believed, or why a cited line could not be found. */
  evidence?: string;
  /** Where the step happens: a part of the product, or the database. */
  lane: string;
}

export interface Answer {
  question: string;
  summary: { product: string; engineering: string };
  steps: AnswerStep[];
  /** Commits of the checkout it was answered from, by folder. */
  builtFrom: Record<string, string>;
}

export function askPrompt(
  question: string,
  map: ProductMap | null,
  folders: string[],
  outFile: string
): string {
  const tables = map ? map.tables.map((t) => t.name) : [];
  const routes = map
    ? map.routes.slice(0, 400).map((r) => `${r.method} ${r.path} (${r.at.path}:${r.at.line})`)
    : [];
  return [
    'You are explaining how a product works to its product manager and its developers.',
    'Answer from the code in this checkout, which is the base branch of every repository.',
    '',
    `The question: ${question}`,
    '',
    folders.length > 1 ? `The repositories, one folder each: ${folders.join(', ')}.` : '',
    tables.length ? `The database's tables (${tables.length}): ${tables.join(', ')}.` : '',
    routes.length ? `The HTTP routes:\n${routes.join('\n')}` : '',
    '',
    'Trace the path through the code, in the order it runs: where it starts, each function or',
    'query it goes through, the tables it reads or writes, and what comes back. Read the code;',
    'do not guess from names. 3 to 9 steps. Do not change any file.',
    '',
    `Write your answer as JSON to ${outFile}, and nothing else there:`,
    '{',
    '  "summary": { "product": "one or two sentences for a product manager",',
    '               "engineering": "one or two sentences naming the functions and tables" },',
    '  "steps": [ {',
    '    "title": "a few words: what this step does",',
    '    "product": "what happens here, in the product\'s words, no code names",',
    '    "engineering": "the function, query or column, precisely",',
    '    "file": "path from the checkout\'s root", "line": 123,',
    '    "table": "only for a step that reads or writes a table: its name",',
    '    "kind": "read" when you read the code that does it at that line,',
    '            "inferred" when you concluded it from other code (say why in evidence),',
    '    "evidence": "for inferred steps: what you saw that makes you believe it"',
    '  } ]',
    '}',
    '',
    'A step marked "read" whose line does not do what the step says will be shown as',
    'wrong, so mark "inferred" whenever you did not see it yourself.',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** Where a step happens: the database for a table, otherwise its file's part of the product. */
export function laneOf(step: { file: string; table?: string }): string {
  if (step.table) return 'Database';
  const parts = step.file.split('/').filter(Boolean);
  if (parts.length <= 1) return parts[0] ? '.' : 'Unknown';
  return parts.length > 2 ? `${parts[0]}/${parts[1]}` : (parts[0] as string);
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * The agent's answer, checked against the checkout. Null when there is no
 * answer to show at all.
 */
export function checkedAnswer(
  raw: unknown,
  question: string,
  checkout: string,
  builtFrom: Record<string, string>
): Answer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { summary?: { product?: unknown; engineering?: unknown }; steps?: unknown };
  const steps: AnswerStep[] = [];
  for (const s of Array.isArray(r.steps) ? r.steps.slice(0, 12) : []) {
    if (!s || typeof s !== 'object') continue;
    const step = s as Record<string, unknown>;
    const cited = text(step.file, 400).replace(/^\.?\//, '');
    const resolved = path.resolve(checkout, cited);
    // Never a path out of the checkout, shown or read.
    const inside = !!cited && resolved.startsWith(path.resolve(checkout) + path.sep);
    const file = inside ? path.relative(checkout, resolved).split(path.sep).join('/') : '';
    const line = Math.max(0, Math.floor(Number(step.line) || 0));
    const title = text(step.title, 120);
    if (!title) continue;
    let kind: AnswerStep['kind'] = step.kind === 'read' ? 'read' : 'inferred';
    let evidence = text(step.evidence, 400);
    let lines = 0;
    if (inside) {
      try {
        lines = fs.readFileSync(resolved, 'utf8').split('\n').length;
      } catch {
        lines = 0;
      }
    }
    if (kind === 'read' && (lines === 0 || line < 1 || line > lines)) {
      kind = 'inferred';
      evidence =
        lines === 0
          ? `${file || 'The cited file'} is not in the checkout.`
          : `${file} has no line ${line}.`;
    }
    const table = text(step.table, 64);
    const out: AnswerStep = {
      title,
      product: text(step.product, 600),
      engineering: text(step.engineering, 600),
      file,
      line: lines ? Math.min(line, lines) : line,
      kind,
      lane: laneOf({ file, ...(table ? { table } : {}) }),
      ...(table && /^[A-Za-z_][\w.]*$/.test(table) ? { table } : {}),
      ...(evidence && kind === 'inferred' ? { evidence } : {}),
    };
    steps.push(out);
  }
  if (!steps.length) return null;
  return {
    question,
    summary: {
      product: text(r.summary?.product, 600),
      engineering: text(r.summary?.engineering, 600),
    },
    steps,
    builtFrom,
  };
}
