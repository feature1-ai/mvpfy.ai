import * as fs from 'node:fs';
import * as path from 'node:path';
import { Snapshot } from '../shared/runner/contract';

/**
 * A feature's build as a queue of changes per file (MVPFY_BUILD_MODE=files).
 *
 * The grouped build (buildPlan.ts) hands an agent a few stories and lets it
 * decide what to write where, one group after another. This plans deeper
 * first, so the building can be narrow and parallel:
 *
 * 1. **Contracts.** One read-only session names the pieces more than one
 *    story shares — a component, a function, a CSS class — with the file
 *    each lives in. Named once, up front: replaying FEA-F-257, five of its
 *    nine shared pieces were built under names no plan had used.
 * 2. **Changes, per story.** A read-only session per story, at the same
 *    time, writes what each acceptance criterion needs, file by file: the
 *    kind of change, the symbol, what it provides and needs from others,
 *    the code around it to read, and the unit test that proves it.
 * 3. **Merge** (this file). The stories' changes become one queue per file,
 *    ordered so that nothing waits on something behind it. A change to a
 *    symbol an earlier change in the same file adds is marked as extending
 *    it; a shared name provided outside the file its contract names is
 *    turned into a need, so there is one owner.
 *
 * Nothing here trusts the agents' files. A path out of the checkout, an
 * unknown repository, a test command that is not one of the known runners,
 * a story with no change, or a cycle, and the whole plan is refused with a
 * reason — the engine then builds the grouped way, as it would without the
 * flag.
 */

export const CHANGE_KINDS = [
  'new_file',
  'add_function',
  'modify_function',
  'extend_change',
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

/**
 * The test runners a planned unit test may name. The command is built by the
 * worker from these and a checked path; an agent's own command line is never
 * run as written.
 */
export const TEST_RUNNERS = [
  'node --test',
  'npx jest',
  'npx vitest run',
  'npx mocha',
  'flutter test',
  'python -m pytest',
  'go test',
] as const;
export type TestRunner = (typeof TEST_RUNNERS)[number];

/** Most changes one story may plan, and one feature in all. */
export const MAX_STORY_CHANGES = 60;
export const MAX_CHANGES = 400;

export interface Contract {
  /** The name every story uses for it. */
  name: string;
  /** Its signature or shape: props, parameters, a class's purpose. */
  signature: string;
  repository: string;
  /** The file that owns it. */
  file: string;
  purpose: string;
  /** Story codes that use it. */
  stories: string[];
}

export interface UnitTest {
  /** The test file, from the repository root. */
  file: string;
  /** The folder the runner runs in, from the repository root ('' for the root). */
  dir: string;
  runner: TestRunner;
  /** What it asserts, in a sentence. */
  asserts: string;
}

export interface NeighbourRef {
  file: string;
  symbol?: string;
  /** First and last line, 1-based, when the planner named them. */
  lines?: [number, number];
}

export interface FileChange {
  /** `<story>#<n>`, or `<story>#<n>/t<k>` for a test it makes out of date. */
  id: string;
  /** Repository id. */
  repository: string;
  /** The file, from the repository root. */
  file: string;
  /** Story code. */
  story: string;
  criterion: { id?: string; text: string };
  kind: ChangeKind;
  /** The function, component, class or section changed; '' for a whole file. */
  symbol: string;
  /** What to do, in a few sentences. */
  summary: string;
  provides: Array<{ name: string; signature: string }>;
  /** Contract names this needs, provided by another change or already in the code. */
  needs: string[];
  neighbours: NeighbourRef[];
  test: UnitTest | null;
  /** Changes, by id, that must be built first. */
  waitsFor: string[];
}

export interface FileQueue {
  /** `<repository>:<file>`. */
  key: string;
  repository: string;
  file: string;
  /** Change ids, in build order. */
  changes: string[];
}

export interface FilePlan {
  contracts: Contract[];
  changes: FileChange[];
  files: FileQueue[];
  /** Every change id, in an order that respects every wait. */
  order: string[];
  /** What the merge decided on the agents' behalf, for the log. */
  notes: string[];
}

export type FilePlanResult = { ok: true; plan: FilePlan } | { ok: false; note: string };

export interface Repo {
  id: string;
  name: string;
}

export const storyKey = (story: Snapshot): string => story.code ?? story.id;
export const fileKey = (repository: string, file: string): string => `${repository}:${file}`;

const str = (value: unknown, max = 2000): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

/** A path inside a checkout, written the one way, or null. */
export function safePath(value: unknown): string | null {
  const p = str(value, 300).replace(/^\.\//, '');
  if (!p || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return null;
  if (!/^[A-Za-z0-9_.@+\-/[\]()]+$/.test(p)) return null;
  const parts = p.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  if (parts[0] === '.git' || parts.includes('node_modules')) return null;
  return p;
}

/** A folder inside a checkout: '' for the root. */
function safeDir(value: unknown): string | null {
  const d = str(value, 300)
    .replace(/^\.\/?/, '')
    .replace(/\/+$/, '');
  return d === '' ? '' : safePath(d);
}

function repositoryOf(value: unknown, repos: Repo[]): string | null {
  const v = str(value, 200);
  if (!v) return repos.length === 1 ? repos[0]!.id : null;
  const hit = repos.find((r) => r.id === v || r.name === v || r.name.endsWith(`/${v}`));
  return hit?.id ?? null;
}

const NAME = /^[A-Za-z_$@.#:-][A-Za-z0-9_$@.#:/-]{0,119}$/;
const nameOf = (value: unknown): string | null => {
  const n = str(value, 120);
  return NAME.test(n) ? n : null;
};

function readTest(raw: unknown): UnitTest | null | 'bad' {
  if (raw === undefined || raw === null) return null;
  const t = raw as { file?: unknown; dir?: unknown; runner?: unknown; asserts?: unknown };
  const file = safePath(t.file);
  const dir = safeDir(t.dir ?? '');
  const runner = TEST_RUNNERS.find((r) => r === str(t.runner, 40));
  if (!file || dir === null || !runner) return 'bad';
  if (dir && !file.startsWith(`${dir}/`)) return 'bad';
  return { file, dir, runner, asserts: str(t.asserts, 500) };
}

/** The shell command for a unit test, built from checked parts only. */
export function testCommand(test: UnitTest): string {
  const target = test.dir ? test.file.slice(test.dir.length + 1) : test.file;
  const run = `${test.runner} '${target}'`;
  return test.dir ? `cd '${test.dir}' && ${run}` : run;
}

/** The shared pieces. Lenient: an entry that does not hold is left out, not fatal. */
export function readContracts(raw: unknown, repos: Repo[], stories: Snapshot[]): Contract[] {
  const list = (raw as { contracts?: unknown } | null)?.contracts;
  if (!Array.isArray(list)) return [];
  const known = new Set(stories.map(storyKey));
  const seen = new Set<string>();
  const out: Contract[] = [];
  for (const entry of list.slice(0, 100)) {
    const c = entry as Record<string, unknown>;
    const name = nameOf(c.name);
    const file = safePath(c.file);
    const repository = repositoryOf(c.repository, repos);
    if (!name || !file || !repository || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      signature: str(c.signature, 600),
      repository,
      file,
      purpose: str(c.purpose, 400),
      stories: Array.isArray(c.stories)
        ? c.stories.map((s) => str(s, 60)).filter((s) => known.has(s))
        : [],
    });
  }
  return out;
}

type Planned = Omit<FileChange, 'id' | 'waitsFor'> & { updatesTests: UnitTest[] };

/** One story's changes, checked. Strict: one bad change refuses the story. */
export function readStoryChanges(
  raw: unknown,
  story: Snapshot,
  repos: Repo[]
): { ok: true; changes: Planned[] } | { ok: false; note: string } {
  const code = storyKey(story);
  const fail = (why: string) => ({ ok: false as const, note: `${code}: ${why}` });
  const list = (raw as { changes?: unknown } | null)?.changes;
  if (!Array.isArray(list) || list.length === 0) return fail('the agent planned no change.');
  if (list.length > MAX_STORY_CHANGES) return fail(`more than ${MAX_STORY_CHANGES} changes.`);
  const criteria = (story.acceptanceCriteria ?? []).map((ac) => ({
    id: typeof ac.id === 'string' ? ac.id : undefined,
    text: str(ac.description ?? ac.text ?? ac.title ?? ac.name, 600),
  }));
  const changes: Planned[] = [];
  for (const [index, entry] of list.entries()) {
    const c = entry as Record<string, unknown>;
    const n = index + 1;
    const file = safePath(c.file);
    if (!file) return fail(`change ${n} names no usable file.`);
    const repository = repositoryOf(c.repository, repos);
    if (!repository) return fail(`change ${n} names a repository this build does not have.`);
    const kind = CHANGE_KINDS.find((k) => k === str(c.kind, 40));
    if (!kind) return fail(`change ${n} has no kind (${CHANGE_KINDS.join(', ')}).`);
    const summary = str(c.summary ?? c.change, 2000);
    if (!summary) return fail(`change ${n} says nothing about what to change.`);
    const test = readTest(c.test);
    if (test === 'bad') return fail(`change ${n} names a unit test the worker cannot run.`);
    const updates: UnitTest[] = [];
    for (const u of Array.isArray(c.updatesTests) ? c.updatesTests : []) {
      const t = readTest(u);
      if (t === 'bad' || t === null)
        return fail(`change ${n} names a test to update that cannot run.`);
      updates.push(t);
    }
    const criterionId = str(
      typeof c.criterion === 'string'
        ? c.criterion
        : ((c.criterion as { id?: unknown } | undefined)?.id ?? c.criterionId),
      120
    );
    const criterion = criteria.find((ac) => ac.id && ac.id === criterionId) ??
      criteria[0] ?? { text: str(story.title, 300) };
    const provides = (Array.isArray(c.provides) ? c.provides : [])
      .map((p) => {
        const item = p as { name?: unknown; signature?: unknown };
        const name = nameOf(typeof p === 'string' ? p : item.name);
        return name ? { name, signature: str(item.signature, 600) } : null;
      })
      .filter((p): p is { name: string; signature: string } => p !== null);
    const needs = (Array.isArray(c.needs) ? c.needs : [])
      .map((x) => nameOf(typeof x === 'string' ? x : (x as { name?: unknown }).name))
      .filter((x): x is string => x !== null);
    const neighbours: NeighbourRef[] = [];
    for (const nb of (Array.isArray(c.neighbours) ? c.neighbours : []).slice(0, 8)) {
      const item = nb as { file?: unknown; symbol?: unknown; lines?: unknown };
      const nfile = safePath(typeof nb === 'string' ? nb : item.file);
      if (!nfile) continue;
      const lines = Array.isArray(item.lines) ? item.lines.map(Number) : [];
      neighbours.push({
        file: nfile,
        ...(nameOf(item.symbol) ? { symbol: nameOf(item.symbol)! } : {}),
        ...(lines.length === 2 &&
        lines.every((l) => Number.isInteger(l) && l > 0) &&
        lines[0]! <= lines[1]!
          ? { lines: [lines[0]!, lines[1]!] as [number, number] }
          : {}),
      });
    }
    changes.push({
      repository,
      file,
      story: code,
      criterion,
      kind,
      symbol: nameOf(c.symbol) ?? '',
      summary,
      provides,
      needs: [...new Set(needs)],
      neighbours,
      test,
      updatesTests: updates,
    });
  }
  return { ok: true, changes };
}

/**
 * Every story's changes, as one queue per file.
 *
 * Deterministic: the same plans in give the same queues out. Stories in
 * Feature1's order, each story's changes in the order its planner wrote them,
 * then moved only as far as a wait requires.
 */
export function mergeFilePlans(
  contracts: Contract[],
  perStory: Array<{ story: string; changes: Planned[] }>
): FilePlanResult {
  const notes: string[] = [];
  const changes: FileChange[] = [];
  for (const { story, changes: planned } of perStory) {
    planned.forEach((p, index) => {
      const id = `${story}#${index + 1}`;
      const { updatesTests, ...rest } = p;
      changes.push({ ...rest, id, waitsFor: [] });
      // An existing test this change makes wrong is a change of its own, to
      // its own file, after this one — never a second file in the same job.
      updatesTests.forEach((test, k) => {
        if (test.file === p.file || test.file === p.test?.file) return;
        changes.push({
          id: `${id}/t${k + 1}`,
          repository: p.repository,
          file: test.file,
          story,
          criterion: p.criterion,
          kind: 'modify_function',
          symbol: '',
          summary:
            `Bring this existing test in line with ${id} (${p.file}): ${p.summary} ` +
            `What it should assert now: ${test.asserts || 'what the requirement says.'}`,
          provides: [],
          needs: [],
          neighbours: [{ file: p.file }],
          test,
          waitsFor: [id],
        });
      });
    });
  }
  if (changes.length === 0) return { ok: false, note: 'No story planned a change.' };
  if (changes.length > MAX_CHANGES) {
    return { ok: false, note: `${changes.length} changes is more than ${MAX_CHANGES}.` };
  }

  // -- one owner per name ---------------------------------------------------
  const contractByName = new Map(contracts.map((c) => [c.name, c]));
  const provider = new Map<string, string>();
  // The file a contract names wins, whichever story gets there first.
  for (const change of changes) {
    for (const p of change.provides) {
      const c = contractByName.get(p.name);
      if (
        c &&
        c.repository === change.repository &&
        c.file === change.file &&
        !provider.has(p.name)
      ) {
        provider.set(p.name, change.id);
      }
    }
  }
  const byId = new Map(changes.map((c) => [c.id, c]));
  for (const change of changes) {
    const kept: FileChange['provides'] = [];
    for (const p of change.provides) {
      const owner = provider.get(p.name);
      const c = contractByName.get(p.name);
      if (
        owner === undefined &&
        (!c || (c.repository === change.repository && c.file === change.file))
      ) {
        provider.set(p.name, change.id);
        kept.push(p);
      } else if (owner === change.id) {
        kept.push(p);
      } else {
        // Somebody else provides it: use theirs.
        const where = owner ? byId.get(owner)!.file : c!.file;
        notes.push(
          `${change.id} uses ${p.name} from ${where} instead of adding its own in ${change.file}`
        );
        if (!change.needs.includes(p.name)) change.needs.push(p.name);
      }
    }
    change.provides = kept;
  }

  // -- extend, not add twice --------------------------------------------------
  const introduced = new Map<string, Set<string>>();
  for (const change of changes) {
    const key = fileKey(change.repository, change.file);
    const had = introduced.get(key);
    if (had && change.kind === 'new_file') {
      notes.push(`${change.id} extends ${change.file}, which an earlier change creates`);
      change.kind = 'extend_change';
    } else if (had && change.symbol && had.has(change.symbol) && change.kind !== 'extend_change') {
      notes.push(`${change.id} extends ${change.symbol}, which an earlier change adds`);
      change.kind = 'extend_change';
    }
    const set = had ?? new Set<string>();
    if (change.kind === 'new_file' || change.kind === 'add_function') {
      if (change.symbol) set.add(change.symbol);
      for (const p of change.provides) set.add(p.name);
    }
    introduced.set(key, set);
  }

  // -- waits ------------------------------------------------------------------
  for (const change of changes) {
    change.needs = change.needs.filter((n) => provider.get(n) !== change.id);
    const waits = new Set(change.waitsFor);
    for (const name of change.needs) {
      const owner = provider.get(name);
      if (owner && owner !== change.id) waits.add(owner);
    }
    change.waitsFor = [...waits];
  }
  const unprovided = [...new Set(changes.flatMap((c) => c.needs.filter((n) => !provider.has(n))))];
  if (unprovided.length) {
    notes.push(`taken to be in the code already: ${unprovided.slice(0, 20).join(', ')}`);
  }

  // -- order --------------------------------------------------------------------
  // Kahn's, stable by plan position. Within a file a change also waits on
  // the one before it — unless that one waits on it, when the two swap.
  const reaches = (from: string, to: string): boolean => {
    const stack = [from];
    const seen = new Set<string>();
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(byId.get(id)?.waitsFor ?? []));
    }
    return false;
  };
  const queues = new Map<string, FileChange[]>();
  for (const change of changes) {
    const key = fileKey(change.repository, change.file);
    queues.set(key, [...(queues.get(key) ?? []), change]);
  }
  // A file's order: by plan position, moved only where a wait says so.
  const fileOrder = new Map<string, string[]>();
  for (const [key, list] of queues) {
    const ordered: FileChange[] = [];
    const pending = [...list];
    while (pending.length) {
      const next =
        pending.find((c) => !pending.some((o) => o !== c && reaches(c.id, o.id))) ?? null;
      if (!next) {
        return { ok: false, note: `The changes to ${list[0]!.file} wait on each other.` };
      }
      ordered.push(next);
      pending.splice(pending.indexOf(next), 1);
    }
    fileOrder.set(
      key,
      ordered.map((c) => c.id)
    );
  }
  const edges = new Map<string, Set<string>>();
  for (const change of changes)
    edges.set(change.id, new Set(change.waitsFor.filter((w) => byId.has(w))));
  for (const ids of fileOrder.values()) {
    for (let i = 1; i < ids.length; i++) edges.get(ids[i]!)!.add(ids[i - 1]!);
  }
  const order: string[] = [];
  const done = new Set<string>();
  while (order.length < changes.length) {
    const ready = changes.find(
      (c) => !done.has(c.id) && [...edges.get(c.id)!].every((w) => done.has(w))
    );
    if (!ready) {
      const stuck = changes.filter((c) => !done.has(c.id)).map((c) => c.id);
      return {
        ok: false,
        note: `These changes wait on each other: ${stuck.slice(0, 8).join(', ')}.`,
      };
    }
    order.push(ready.id);
    done.add(ready.id);
  }
  const rank = new Map(order.map((id, i) => [id, i]));
  const files: FileQueue[] = [...fileOrder.entries()]
    .map(([key, ids]) => ({
      key,
      repository: byId.get(ids[0]!)!.repository,
      file: byId.get(ids[0]!)!.file,
      changes: ids,
    }))
    .sort((a, b) => rank.get(a.changes[0]!)! - rank.get(b.changes[0]!)!);
  return { ok: true, plan: { contracts, changes, files, order, notes } };
}

/** A plan file an agent wrote, parsed; null when it is missing or not JSON. */
export function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Where one story's planner writes, in the run's agent folder. */
export function storyPlanFile(agentDir: string, story: string): string {
  return path.join(agentDir, 'files-plan', `${story.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

/**
 * The code around a change, read from the checkout as it is now — after the
 * changes before it — rather than as the planner saw it. Capped, so a
 * neighbour named as a whole file does not become the prompt.
 */
export function neighbourCode(tree: string, refs: NeighbourRef[], maxLines = 400): string {
  const blocks: string[] = [];
  let budget = maxLines;
  for (const ref of refs) {
    if (budget <= 0) break;
    let text: string;
    try {
      text = fs.readFileSync(path.join(tree, ref.file), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    let from = 1;
    let to = lines.length;
    if (ref.lines) [from, to] = ref.lines;
    else if (ref.symbol) {
      const at = lines.findIndex((l) => l.includes(ref.symbol!));
      if (at >= 0) {
        from = Math.max(1, at + 1 - 5);
        to = at + 1 + 60;
      }
    }
    to = Math.min(to, lines.length, from + Math.min(budget, 160) - 1);
    if (to < from) continue;
    budget -= to - from + 1;
    blocks.push(
      [
        `--- ${ref.file}:${from}-${to}${ref.symbol ? ` (${ref.symbol})` : ''}`,
        ...lines.slice(from - 1, to),
      ].join('\n')
    );
  }
  return blocks.join('\n\n');
}
