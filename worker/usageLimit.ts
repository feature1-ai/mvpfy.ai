/**
 * An agent that stopped because its account ran out of usage.
 *
 * The CLI ends with exit code 1 and, in its last lines, a rate-limit record
 * whose status is "rejected" and which says when the limit resets. Reported as
 * "stopped with exit code 1" it read like a crash, and the same build was
 * queued again into the same wall. Named, the person knows nothing is wrong
 * with the work and when building can go on.
 */
export interface UsageLimit {
  /** When the limit resets, if the agent said. */
  resetsAt: Date | null;
}

export function usageLimitIn(tail: string): UsageLimit | null {
  const rejected = /"status"\s*:\s*"rejected"/.test(tail);
  if (!rejected) return null;
  // The record that was refused: its own resetsAt, not an allowed window's.
  // The last one: it is the refusal the agent stopped on.
  const record = [...tail.matchAll(/\{[^{}]*"status"\s*:\s*"rejected"[^{}]*\}/g)].pop()?.[0] ?? '';
  const seconds = Number(record.match(/"resetsAt"\s*:\s*(\d{9,11})/)?.[1]);
  return { resetsAt: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null };
}

export function usageLimitMessage(limit: UsageLimit, label: string): string {
  const when = limit.resetsAt
    ? ` It resets at ${limit.resetsAt.toISOString().replace('T', ' ').slice(0, 16)} UTC.`
    : '';
  return (
    `The coding agent's account reached its usage limit while building ${label}.${when} ` +
    'Nothing is wrong with the work; run it again after the reset, or add usage to the account.'
  );
}
