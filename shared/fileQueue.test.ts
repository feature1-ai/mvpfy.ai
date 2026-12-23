import { describe, expect, it } from 'vitest';
import { QueueItem, runFileQueue } from './fileQueue';
import { CheckResult, UnitDriver } from './unitRunner';

const item = (id: string, queue: string, waitsFor: string[] = [], locks = [queue]): QueueItem => ({
  id,
  queue,
  locks,
  waitsFor,
});

/** A driver whose work takes a tick, recording what ran at the same time. */
function recorder(checks: Record<string, Array<CheckResult<string>>> = {}) {
  const log: string[] = [];
  let now = 0;
  let peak = 0;
  const live = new Set<string>();
  const driver: UnitDriver<QueueItem, string> = {
    work: async (i, attempt) => {
      live.add(i.id);
      peak = Math.max(peak, live.size);
      log.push(`start ${i.id}#${attempt.number}${attempt.failure ? ` (${attempt.failure})` : ''}`);
      await new Promise((r) => setTimeout(r, 2));
      now += 1;
      live.delete(i.id);
      return { kind: 'done' };
    },
    check: async (i) => checks[i.id]?.shift() ?? { kind: 'passed' },
  };
  const done: string[] = [];
  const ledger = {
    isDone: (i: QueueItem) => done.includes(i.id),
    markDone: (i: QueueItem) => void done.push(i.id),
  };
  return { driver, ledger, log, done, peak: () => peak, now: () => now };
}

describe('a queue per file', () => {
  it('runs different files side by side, one change per file at a time, in queue order', async () => {
    const r = recorder();
    const items = [item('a1', 'a'), item('b1', 'b'), item('a2', 'a'), item('c1', 'c')];
    const out = await runFileQueue(items, r.driver, r.ledger, { maxAttempts: 2, concurrency: 3 });
    expect(out).toEqual({ kind: 'completed' });
    expect(r.done.indexOf('a1')).toBeLessThan(r.done.indexOf('a2'));
    expect(r.peak()).toBe(3);
    // a2 starts only once a1 is done.
    expect(r.log.indexOf('start a2#1')).toBeGreaterThan(r.log.indexOf('start c1#1'));
  });

  it('keeps to the concurrency cap', async () => {
    const r = recorder();
    const items = ['a', 'b', 'c', 'd', 'e'].map((q) => item(`${q}1`, q));
    await runFileQueue(items, r.driver, r.ledger, { maxAttempts: 1, concurrency: 2 });
    expect(r.peak()).toBe(2);
    expect(r.done).toHaveLength(5);
  });

  it('starts a change only when what it waits on is done, and its files are free', async () => {
    const r = recorder();
    const items = [
      item('a1', 'a'),
      item('b1', 'b', ['a1']),
      // Its own file is c, but it also writes a's test file, held by a1.
      item('c1', 'c', [], ['c', 'a']),
    ];
    await runFileQueue(items, r.driver, r.ledger, { maxAttempts: 1, concurrency: 3 });
    expect(r.log[0]).toBe('start a1#1');
    expect(r.log.slice(1).sort()).toEqual(['start b1#1', 'start c1#1']);
  });

  it('repairs with the failure in hand, then stops at the first change that cannot pass', async () => {
    const r = recorder({
      a1: [{ kind: 'failed', failure: 'red' }, { kind: 'passed' }],
      b1: [
        { kind: 'failed', failure: 'nope', reportable: 'b failed' },
        { kind: 'failed', failure: 'still', reportable: 'b failed' },
      ],
    });
    const items = [item('a1', 'a'), item('b1', 'b'), item('b2', 'b')];
    const out = await runFileQueue(items, r.driver, r.ledger, { maxAttempts: 2, concurrency: 2 });
    expect(out).toMatchObject({
      kind: 'exhausted',
      attempts: 2,
      failure: 'still',
      reportable: 'b failed',
    });
    expect(r.log).toContain('start a1#2 (red)');
    expect(r.done).toEqual(['a1']);
    expect(r.log.some((l) => l.startsWith('start b2'))).toBe(false);
  });

  it('lets what is running finish when one change stops the run', async () => {
    const r = recorder();
    const driver: UnitDriver<QueueItem, string> = {
      ...r.driver,
      work: async (i, a) => (i.id === 'a1' ? { kind: 'stop', stop: 'asked' } : r.driver.work(i, a)),
    };
    const out = await runFileQueue(
      [item('a1', 'a'), item('b1', 'b'), item('c1', 'c')],
      driver,
      r.ledger,
      {
        maxAttempts: 1,
        concurrency: 2,
      }
    );
    expect(out).toMatchObject({ kind: 'stopped', stop: 'asked' });
    expect(r.done).toEqual(['b1']);
  });

  it('skips what is done and says what can never start', async () => {
    const r = recorder();
    r.done.push('a1');
    const out = await runFileQueue(
      [item('a1', 'a'), item('b1', 'b', ['b2']), item('b2', 'b')],
      r.driver,
      r.ledger,
      { maxAttempts: 1, concurrency: 2 }
    );
    expect(out.kind).toBe('stuck');
    expect(r.log).toEqual([]);
  });

  it('passes a throw on once what is running has stopped', async () => {
    const r = recorder();
    const driver: UnitDriver<QueueItem, string> = {
      ...r.driver,
      work: async (i, a) => {
        if (i.id === 'a1') throw new Error('boom');
        return r.driver.work(i, a);
      },
    };
    await expect(
      runFileQueue([item('a1', 'a'), item('b1', 'b')], driver, r.ledger, {
        maxAttempts: 1,
        concurrency: 2,
      })
    ).rejects.toThrow('boom');
    expect(r.done).toEqual(['b1']);
  });
});
