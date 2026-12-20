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
