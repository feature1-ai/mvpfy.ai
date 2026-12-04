/**
 * Other places with the same cause as the bug a build fixed.
 *
 * A bug is reported where somebody saw it, and the same cause often sits in
 * places nobody has looked yet: the screen beside it, the other caller of the
 * same helper, the sibling view built from the same template. The agent fixes
 * what the agreed criteria cover and names the rest in its last message as
 *
 *   SAME_CAUSE <where> — <what a person would see there>
 *
 * one per line. They are reported, never fixed silently: widening a fix is
 * the product manager's decision, made in Feature1, not the agent's.
 */

const MAX = 20;
const MAX_LENGTH = 300;

export function reportedSameCause(agentOutput: string): string[] {
  const out: string[] = [];
  for (const match of agentOutput.matchAll(/^[\t ]*[-*•]?[\t ]*SAME_CAUSE[\t ]+(.+)$/gm)) {
    const line = (match[1] ?? '')
      .replace(/[`*_]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (line.length < 8) continue;
    const clipped = line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH - 1)}…` : line;
    if (!out.includes(clipped)) out.push(clipped);
    if (out.length >= MAX) break;
  }
  return out;
}

/** Adds what a unit reported to what the build already has, without repeats. */
export function mergeSameCause(existing: string[] | undefined, more: string[]): string[] {
  const out = [...(existing ?? [])];
  for (const line of more) {
    if (!out.includes(line) && out.length < MAX) out.push(line);
  }
  return out;
}

/** The block a pull request or a Feature1 comment shows them in; empty when there are none. */
export function sameCauseSection(lines: string[] | undefined, heading: string): string[] {
  if (!lines?.length) return [];
  return [
    heading,
    'The agent fixed what the criteria cover. These have the same cause and were left alone;',
    'decide in Feature1 whether to widen this fix or log them as their own bugs.',
    '',
    ...lines.map((l) => `- ${l}`),
  ];
}
