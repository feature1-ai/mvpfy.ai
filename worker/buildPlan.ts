import * as fs from 'node:fs';
import { Snapshot } from '../shared/runner/contract';

/**
 * The order a feature's stories are built in, and which of them belong
 * together.
 *
 * Feature1 hands over a feature's stories with no dependencies between them,
 * and building each in a session of its own, checked in full before the next,
 * spent most of a twelve-story build starting the agent over and running the
 * same suite again (JAR-F-90: 197 minutes, half of it checks). So before
 * building, the agent reads the stories and the code once and says:
 *
 * - **groups**: stories that touch the same code, built together in one
 *   session — at most four, so a failure still points at a small piece;
 * - **after**: which earlier groups a group builds on.
 *
 * Groups with no path between them could be built at the same time; the plan
 * says so (`waves`) so a person can see it, even while this host builds them
 * one after another.
 *
 * Nothing here trusts the agent's file. A story left out, named twice, or a
 * group that waits on a later one, and the plan is replaced by the plain one:
 * Feature1's order, three stories at a time.
 */

export interface PlanGroup {
  /** Story codes (or ids, for a story with no code), in build order. */
  stories: string[];
  /** Indexes of earlier groups this one builds on. */
  after: number[];
  /** One sentence: why these belong together, or what this waits for. */
  why: string;
}

export interface BuildPlan {
  groups: PlanGroup[];
  /** Group indexes by wave: every group in a wave could run alongside the others. */
  waves: number[][];
  /** 'agent' when the agent's plan was used; 'fallback' when it was not usable. */
  source: 'agent' | 'fallback';
  /** Why the fallback was used, when it was. */
  note?: string;
}

/** Most stories one session builds. */
export const MAX_GROUP = 4;
/** The plain plan's group size. */
const FALLBACK_GROUP = 3;

const keyOf = (story: Snapshot): string => story.code ?? story.id;

/** Waves from `after`: a group goes in the wave after the latest one it waits on. */
export function wavesOf(groups: PlanGroup[]): number[][] {
  const level: number[] = [];
  groups.forEach((group, index) => {
    level[index] = group.after.length ? Math.max(...group.after.map((a) => level[a]! + 1)) : 0;
  });
  const waves: number[][] = [];
  level.forEach((wave, index) => (waves[wave] ??= []).push(index));
  return waves.filter(Boolean);
}

/** Feature1's order, a few stories at a time, each group after the one before. */
export function fallbackPlan(stories: Snapshot[], note: string): BuildPlan {
  const groups: PlanGroup[] = [];
  for (let i = 0; i < stories.length; i += FALLBACK_GROUP) {
    const index = groups.length;
    groups.push({
      stories: stories.slice(i, i + FALLBACK_GROUP).map(keyOf),
      after: index > 0 ? [index - 1] : [],
      why: 'In the order Feature1 lists them.',
    });
  }
  return { groups, waves: wavesOf(groups), source: 'fallback', note };
}

/**
 * The agent's plan, checked against the stories; the plain plan when it is
 * missing or wrong. Groups come back in an order that respects `after`.
 */
export function readPlan(raw: unknown, stories: Snapshot[]): BuildPlan {
  const known = new Map(stories.map((s) => [keyOf(s), s]));
  const fail = (why: string) => fallbackPlan(stories, why);
  const list = (raw as { groups?: unknown } | null)?.groups;
  if (!Array.isArray(list) || list.length === 0) return fail('The agent wrote no plan.');
  const seen = new Set<string>();
  const groups: PlanGroup[] = [];
  for (const [index, entry] of list.entries()) {
    const g = entry as { stories?: unknown; after?: unknown; why?: unknown };
    if (!Array.isArray(g.stories) || g.stories.length === 0) {
      return fail(`Group ${index + 1} has no stories.`);
    }
    if (g.stories.length > MAX_GROUP) {
      return fail(`Group ${index + 1} has more than ${MAX_GROUP} stories.`);
    }
    const codes = g.stories.map((s) => String(s).trim());
    for (const code of codes) {
      if (!known.has(code)) return fail(`The plan names ${code}, which is not one of the stories.`);
      if (seen.has(code)) return fail(`The plan names ${code} twice.`);
      seen.add(code);
    }
    const after = Array.isArray(g.after) ? g.after.map(Number) : [];
    if (after.some((a) => !Number.isInteger(a) || a < 0 || a >= index)) {
      return fail(`Group ${index + 1} waits on a group that does not come before it.`);
    }
    groups.push({
      stories: codes,
      after: [...new Set(after)].sort((a, b) => a - b),
      why: typeof g.why === 'string' ? g.why.trim().slice(0, 300) : '',
    });
  }
  const missing = stories.map(keyOf).filter((code) => !seen.has(code));
  if (missing.length) return fail(`The plan leaves out ${missing.join(', ')}.`);
  return { groups, waves: wavesOf(groups), source: 'agent' };
}

/** The plan file the agent wrote, parsed; null when it is not there or not JSON. */
export function readPlanFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * One unit of building: a group's stories as a single snapshot, so the
 * engine's prompt, label and commit see one piece of work. A group of one is
 * the story itself, unchanged.
 */
export function groupUnits(plan: BuildPlan, stories: Snapshot[]): Snapshot[] {
  const byKey = new Map(stories.map((s) => [keyOf(s), s]));
  // Wave order: everything a group waits on is built before it.
  return plan.waves.flat().map((index) => {
    const members = plan.groups[index]!.stories.map((code) => byKey.get(code)!);
    if (members.length === 1) return members[0]!;
    return {
      ...members[0]!,
      id: `group:${members.map((m) => m.id).join('+')}`,
      code: members.map(keyOf).join(', '),
      title: members.map((m) => m.title ?? 'Untitled story').join('; '),
      description: null,
      acceptanceCriteria: [],
      stories: members,
    };
  });
}

/** The stories a unit stands for: a group's members, or the unit itself. */
export function membersOf(unit: Snapshot): Snapshot[] {
  return unit.id.startsWith('group:') && unit.stories?.length ? unit.stories : [unit];
}
