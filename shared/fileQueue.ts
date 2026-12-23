import { UnitAttempt, UnitDriver, UnitLedger, attemptsFrom } from './unitRunner';

/**
 * Run changes a file at a time, several files at once.
 *
 * The unit is one file. Each file has a queue, taken first to last; one
 * change per file is in progress at any moment, and different files run side
 * by side up to `concurrency`. A change also waits for the changes it needs
 * (`waitsFor`), wherever they are, and for every file it holds (`locks`) —
 * its own file and its unit test — to be free.
 *
 * Each change gets the same treatment as a unit in runUnits: work, then a
 * check that the work does not get to vouch for, then a repair with the
 * failure in hand, a bounded number of times.
 *
 * The first change that stops the run or uses every attempt ends it: nothing
 * new starts, what is running finishes (a change half-written by an agent
 * that was abandoned is worse than one finished), and that first outcome is
 * returned. Nothing here knows about agents, git or Feature1.
 */

export interface QueueItem {
  id: string;
  /** The file whose queue this is in. */
  queue: string;
  /** Files held while it runs: its own, and any other it may write. */
  locks: string[];
  /** Items, by id, that must be finished first. Ids not in the run are ignored. */
  waitsFor: string[];
}

export type FileQueueOutcome<Item, Stop> =
  | { kind: 'completed' }
  | { kind: 'stopped'; unit: Item; stop: Stop }
  | { kind: 'exhausted'; unit: Item; attempts: number; failure: string; reportable?: string }
  /** Items left that can never start: what they wait on is not coming. */
  | { kind: 'stuck'; waiting: Item[] };

export interface FileQueueOptions<Item> {
  maxAttempts: number;
  /** Most items in progress at once. At least 1. */
  concurrency: number;
  /** Told as each item starts, with its place in its file's queue. */
  onStart?: (item: Item, place: { index: number; of: number }) => void;
}

type Finished<Item, Stop> =
  | { kind: 'done'; item: Item }
  | { kind: 'threw'; error: unknown }
  | Exclude<FileQueueOutcome<Item, Stop>, { kind: 'completed' } | { kind: 'stuck' }>;

/** `items` in plan order: a queue's items in the order its file takes them. */
export async function runFileQueue<Item extends QueueItem, Stop>(
  items: readonly Item[],
  driver: UnitDriver<Item, Stop>,
  ledger: UnitLedger<Item>,
  options: FileQueueOptions<Item>
): Promise<FileQueueOutcome<Item, Stop>> {
  const of = attemptsFrom(options.maxAttempts);
  const width = Math.max(1, Math.floor(options.concurrency) || 1);
  const ids = new Set(items.map((i) => i.id));
  const done = new Set(items.filter((i) => ledger.isDone(i)).map((i) => i.id));
  const perQueue = new Map<string, Item[]>();
  for (const item of items) perQueue.set(item.queue, [...(perQueue.get(item.queue) ?? []), item]);
  const running = new Map<string, Promise<Finished<Item, Stop>>>();
  const held = new Set<string>();
  let ended: FileQueueOutcome<Item, Stop> | null = null;
  let thrown: { error: unknown } | null = null;

  const headOf = (queue: string): Item | undefined =>
    perQueue.get(queue)!.find((i) => !done.has(i.id));
  const startable = (item: Item): boolean =>
    !done.has(item.id) &&
    !running.has(item.id) &&
    headOf(item.queue) === item &&
    item.waitsFor.every((w) => !ids.has(w) || done.has(w)) &&
    item.locks.every((l) => !held.has(l));

  const attemptAll = async (item: Item): Promise<Finished<Item, Stop>> => {
    let failure: string | undefined;
    let reportable: string | undefined;
    for (let number = 1; number <= of; number++) {
      const attempt: UnitAttempt = { number, of, ...(failure === undefined ? {} : { failure }) };
      const worked = await driver.work(item, attempt);
      if (worked.kind === 'stop') return { kind: 'stopped', unit: item, stop: worked.stop };
      const checked = await driver.check(item, attempt);
      if (checked.kind === 'stop') return { kind: 'stopped', unit: item, stop: checked.stop };
      if (checked.kind === 'passed') {
        await ledger.markDone(item);
        return { kind: 'done', item };
      }
      failure = checked.failure;
      reportable = checked.reportable;
    }
    return {
      kind: 'exhausted',
      unit: item,
      attempts: of,
      failure: failure ?? '',
      ...(reportable === undefined ? {} : { reportable }),
    };
  };

  for (;;) {
    if (!ended && !thrown) {
      for (const item of items) {
        if (running.size >= width) break;
        if (!startable(item)) continue;
        const queue = perQueue.get(item.queue)!;
        options.onStart?.(item, { index: queue.indexOf(item) + 1, of: queue.length });
        for (const l of item.locks) held.add(l);
        running.set(
          item.id,
          // A throw is the caller's to see, once what is running has stopped.
          attemptAll(item).catch((error: unknown) => ({ kind: 'threw' as const, error }))
        );
      }
    }
    if (running.size === 0) {
      if (thrown) throw thrown.error;
      if (ended) return ended;
      const left = items.filter((i) => !done.has(i.id));
      return left.length ? { kind: 'stuck', waiting: left } : { kind: 'completed' };
    }
    const finished = await Promise.race(
      [...running.entries()].map(([id, p]) => p.then((r) => ({ id, r })))
    );
    running.delete(finished.id);
    const item = items.find((i) => i.id === finished.id)!;
    for (const l of item.locks) held.delete(l);
    if (finished.r.kind === 'done') done.add(item.id);
    else if (finished.r.kind === 'threw') thrown ??= { error: finished.r.error };
    else ended ??= finished.r;
  }
}
