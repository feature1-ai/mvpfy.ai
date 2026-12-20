import * as fs from 'node:fs';
import * as nodePath from 'node:path';

/**
 * An AI agent's evals, run by the runner (Feature1 FEA-F-237).
 *
 * A feature that is an AI agent has an agent spec in Feature1 with eval
 * cases and a pass bar. The coding agent adds a command that runs them
 * (discovery.ts finds it: an `evals` script, or an executable `evals/run`)
 * and prints
 *
 *   EVALS passed=21 total=24 bar=22
 *   FAILED c7: asked for the order number twice
 *   FAILED c13
 *
 * The runner runs it on every build and reports the score to each story
 * itself, so the score never depends on the agent remembering to. The rules
 * for reading the output are Feature1's own (evalRunLine.js), so a line the
 * runner reads is one Feature1 accepts: the last EVALS line wins, passed= and
 * total= are required, and after it only `FAILED <id>` or `FAILED <id>:
 * <reason>` lines are failed cases.
 */

/** The most report_eval_run takes as raw output. */
export const RAW_CHAR_LIMIT = 200_000;
const FAILED_LIMIT = 200;

export interface EvalsScore {
  passed: number;
  total: number;
  bar: number | null;
  failed: Array<{ id: string; reason: string | null }>;
}

export type EvalsReading = ({ ok: true } & EvalsScore) | { ok: false; reason: string };

const EVALS_RE = /^\s*EVALS(?:\s+(.*))?$/;
const WHOLE = /^\d{1,9}$/;
const FAILED_RE = /^\s*FAILED\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?::(?!:)\s*(.*?))?\s*$/;

const lines = (text: string) => text.replace(/\r\n?/g, '\n').split('\n');

function lastEvalsLine(all: string[]): number {
  for (let i = all.length - 1; i >= 0; i -= 1) if (EVALS_RE.test(all[i] ?? '')) return i;
  return -1;
}

function readPairs(rest: string): EvalsReading {
  const values: Record<string, number> = {};
  for (const token of rest.trim().split(/\s+/).filter(Boolean)) {
    const m = token.match(/^([A-Za-z_]+)=(.*)$/);
    if (!m)
      return {
        ok: false,
        reason: `the EVALS line has "${token.slice(0, 40)}" where key=value was expected`,
      };
    const key = (m[1] ?? '').toLowerCase();
    const value = m[2] ?? '';
    if (!['passed', 'total', 'bar'].includes(key)) continue;
    if (key in values) return { ok: false, reason: `the EVALS line gives ${key} twice` };
    if (!WHOLE.test(value)) {
      return {
        ok: false,
        reason: `${key} on the EVALS line is "${value.slice(0, 40)}", not a whole number`,
      };
    }
    values[key] = Number(value);
  }
  for (const key of ['passed', 'total']) {
    if (!(key in values)) return { ok: false, reason: `the EVALS line has no ${key}=` };
  }
  return {
    ok: true,
    passed: values.passed ?? 0,
    total: values.total ?? 0,
    bar: values.bar ?? null,
    failed: [],
  };
}

/** The eval command's output, read as Feature1 reads it. */
export function readEvalsOutput(text: string): EvalsReading {
  if (!text.trim()) return { ok: false, reason: 'the eval command printed nothing' };
  const all = lines(text);
  const at = lastEvalsLine(all);
  if (at < 0) return { ok: false, reason: 'no line starts with EVALS' };
  const head = readPairs(all[at]?.match(EVALS_RE)?.[1] ?? '');
  if (!head.ok) return head;
  const failed: EvalsScore['failed'] = [];
  for (const line of all.slice(at + 1)) {
    const m = FAILED_RE.exec(line);
    if (!m) continue;
    failed.push({ id: m[1] ?? '', reason: (m[2] ?? '').replace(/\s+/g, ' ').trim() || null });
    if (failed.length > FAILED_LIMIT) {
      return { ok: false, reason: `more than ${FAILED_LIMIT} failed cases are listed` };
    }
  }
  return { ...head, failed };
}

/**
 * What is sent as raw: from the last EVALS line on, which is all Feature1
 * reads, and never more than it takes.
 */
export function rawForReport(text: string): string {
  const all = lines(text);
  const at = lastEvalsLine(all);
  const from = at < 0 ? text : all.slice(at).join('\n');
  return from.trim().slice(0, RAW_CHAR_LIMIT);
}

/** "21 of 24 passed (bar 22)" */
export function scoreLine(score: EvalsScore): string {
  return `${score.passed} of ${score.total} passed${score.bar == null ? '' : ` (bar ${score.bar})`}`;
}

/**
 * The latest Ready cases of the feature's agent spec, from Feature1
 * (get_eval_cases). The coding agent commits a copy of the cases into the
 * repository, but the PM keeps editing them in Feature1, so the runner runs
 * Feature1's own copy: written over the repository's for the eval command
 * only, and put back before anything is committed or pushed.
 */
export interface EvalCases {
  /** The agent-spec version the cases are from, reported with the score. */
  version: number;
  /** The version the build's story is pinned to, when Feature1 says. */
  storyVersion: number | null;
  /** Where the eval command reads them: evals/<slug>/cases.jsonl. */
  path: string;
  count: number;
  jsonl: string;
}

export type EvalCasesFetch = { ok: true; cases: EvalCases } | { ok: false; reason: string };

/** Where cases are fetched from (lifecycle.ts, through Feature1's MCP). */
export interface EvalCasesSource {
  latestEvalCases(): Promise<EvalCasesFetch>;
}

const CASES_PATH = /^evals\/[a-z0-9._-]+\/cases\.jsonl$/;

/** A path the runner may write cases to: evals/<slug>/cases.jsonl, nothing else. */
export function safeCasesPath(value: unknown): string | null {
  if (typeof value !== 'string' || !CASES_PATH.test(value)) return null;
  return value.split('/').some((part) => part === '..' || part === '.') ? null : value;
}

const whole = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

/** get_eval_cases' answer, checked. Anything off is a reason, never a write. */
export function readEvalCases(text: string): EvalCasesFetch {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'its answer is not a JSON object' };
  }
  const version = whole(body.version);
  if (version === null) return { ok: false, reason: 'its answer has no version' };
  const path = safeCasesPath(body.path);
  if (!path) {
    return {
      ok: false,
      reason: `the path "${String(body.path).slice(0, 80)}" is not evals/<slug>/cases.jsonl`,
    };
  }
  if (typeof body.jsonl !== 'string' || !body.jsonl.trim()) {
    return { ok: false, reason: 'its answer has no cases' };
  }
  const jsonl = body.jsonl.endsWith('\n') ? body.jsonl : `${body.jsonl}\n`;
  const count = whole(body.count) ?? jsonl.split('\n').filter((l) => l.trim()).length;
  return {
    ok: true,
    cases: { version, storyVersion: whole(body.storyVersion), path, count, jsonl },
  };
}

/** "running Feature1's cases v4 (24), newer than the build's v3" */
export function casesLine(cases: EvalCases): string {
  const newer =
    cases.storyVersion !== null && cases.version > cases.storyVersion
      ? `, newer than the build's v${cases.storyVersion}`
      : '';
  return `running Feature1's cases v${cases.version} (${cases.count})${newer}`;
}

/**
 * Write Feature1's cases over the repository's copy for one eval run. The
 * answer puts the file back as it was: the same bytes when the repository had
 * it, gone (with any folder made for it) when it did not, so the fetched copy
 * is never committed or pushed. Refuses a path that leaves the worktree,
 * through `..` or a symbolic link.
 */
export function placeCases(worktree: string, cases: EvalCases): () => void {
  const relative = safeCasesPath(cases.path);
  if (!relative) throw new Error(`"${cases.path}" is not evals/<slug>/cases.jsonl`);
  const root = fs.realpathSync(worktree);
  const target = nodePath.join(root, ...relative.split('/'));
  const made: string[] = [];
  let dir = nodePath.dirname(target);
  while (!fs.existsSync(dir)) {
    made.unshift(dir);
    dir = nodePath.dirname(dir);
  }
  const inside = (p: string) => p === root || p.startsWith(root + nodePath.sep);
  if (!inside(fs.realpathSync(dir))) throw new Error(`${relative} is outside the repository`);
  const before = fs.lstatSync(target, { throwIfNoEntry: false });
  if (before && !before.isFile()) throw new Error(`${relative} is not a plain file`);
  const original = before ? fs.readFileSync(target) : null;
  for (const d of made) fs.mkdirSync(d);
  fs.writeFileSync(target, cases.jsonl);
  return () => {
    if (original) {
      fs.writeFileSync(target, original);
      return;
    }
    fs.rmSync(target, { force: true });
    for (const d of [...made].reverse()) fs.rmSync(d, { recursive: true, force: true });
  };
}
