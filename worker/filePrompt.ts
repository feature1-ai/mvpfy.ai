import { Snapshot } from '../shared/runner/contract';
import {
  CHANGE_KINDS,
  Contract,
  FileChange,
  TEST_RUNNERS,
  storyKey,
  testCommand,
} from './filePlan';
import {
  HARD_RULES,
  PromptContext,
  clarificationBlock,
  criteriaBlock,
  feedbackBlock,
  guidanceBlock,
  instructionBlock,
  planningContextBlock,
  worktreeBlock,
} from './prompt';

/**
 * What the agent is told when a feature is built file by file
 * (MVPFY_BUILD_MODE=files; filePlan.ts has the why). Three briefs: name the
 * shared pieces, plan one story's changes, make one change to one file.
 * The first two are read-only and write a JSON file; the third edits one
 * file and its test.
 */

const READ_ONLY = [
  'Do not edit, create or delete any file other than the one named above, do not run',
  'installs or tests, and do not commit.',
];

function header(ctx: PromptContext): string[] {
  const snapshot = ctx.execution.snapshot;
  return [
    `Feature1 feature: ${snapshot.code ?? snapshot.id} — ${snapshot.title ?? 'Untitled'}`,
    snapshot.description ? `\n${snapshot.description}\n` : '',
    "Checkouts, already on this execution's branch:",
    worktreeBlock(ctx),
    instructionBlock(ctx.execution),
    clarificationBlock(ctx.execution),
    planningContextBlock(ctx),
    guidanceBlock(ctx.guidance),
  ];
}

/** How to find the files a story touches. Said once, used by both planners. */
const FINDING_FILES = [
  'How to find the files:',
  "• Start from the product's domain spec when the `feature1` MCP tools are there: the",
  '  capability each criterion belongs to, and its touchpoints (routes, API handlers, screens,',
  '  event handlers) with the file and line of each. Those are the entry files.',
  '• From each entry file follow the imports three levels deep (components it renders, modules',
  '  it calls, their children), and the stylesheets the entry files use. That is where the',
  '  change usually lands; going further rarely finds more.',
  '• A screen change is usually an API change too: follow the calls into the server code.',
  '• Look for the existing tests that assert words, layout or behaviour the change removes —',
  '  they break, and the plan has to say so.',
];

/**
 * The shared pieces, named once before any story is planned: what more than
 * one story will use, the one name it goes by, and the file that owns it.
 */
export function buildContractsPrompt(ctx: PromptContext, file: string): string {
  const stories = ctx.execution.snapshot.stories ?? [];
  return [
    'You are naming the shared pieces of a feature before it is planned, not building it.',
    'Change nothing in the checkouts.',
    '',
    ...header(ctx),
    `Its ${stories.length} stories:`,
    ...stories.flatMap((story) => [
      `  • ${storyKey(story)} — ${story.title ?? 'Untitled story'}`,
      ...criteriaBlock(story.acceptanceCriteria)
        .split('\n')
        .map((l) => `    ${l}`),
    ]),
    '',
    ...FINDING_FILES,
    '',
    'Find what more than one story will need: a component, a function or hook, a CSS class or',
    'design token, an endpoint, a table, a type. Prefer what already exists in the code — then',
    'its name is its existing name. For each, decide ONE name, its signature (props,',
    'parameters, return), and the ONE file that owns it. Every story will be told to use',
    'exactly these names, so choose names a developer of this codebase would choose.',
    '',
    `Write them to ${file} as JSON, and nothing else:`,
    '{"contracts":[{"name":"OsEmpty","signature":"props: { icon, label, action? }",',
    '  "repository":"<repository name>","file":"frontend/src/os/components/OsEmpty.vue",',
    '  "purpose":"One sentence.","stories":["CODE-1","CODE-3"]}]}',
    'An empty list is a fine answer when the stories share nothing.',
    '',
    ...READ_ONLY,
    '',
  ].join('\n');
}

/**
 * One story's changes, file by file: what each criterion needs, and the
 * test that proves each change.
 */
export function buildStoryFilesPrompt(
  ctx: PromptContext,
  story: Snapshot,
  contracts: Contract[],
  file: string
): string {
  const others = (ctx.execution.snapshot.stories ?? []).filter((s) => s.id !== story.id);
  return [
    'You are planning one story of a feature as a list of file changes, not building it.',
    'Other agents plan the other stories at the same time, and the worker merges the plans',
    'into one queue per file. Change nothing in the checkouts.',
    '',
    ...header(ctx),
    `The story: ${storyKey(story)} — ${story.title ?? 'Untitled story'}`,
    story.description ? `\n${story.description}\n` : '',
    'It is done when:',
    criteriaBlock(story.acceptanceCriteria),
    '',
    ...feedbackBlock(story.feedback),
    others.length ? 'The other stories, which are not yours to plan:' : '',
    ...others.map((s) => `  • ${storyKey(s)} — ${s.title ?? 'Untitled story'}`),
    '',
    contracts.length
      ? 'Shared pieces, already named. Use these names exactly, in these files — provide one only if its file is in your plan, otherwise list it under "needs":'
      : 'No shared pieces were named for this feature.',
    ...contracts.map(
      (c) => `  • ${c.name} (${c.file}) — ${c.signature}${c.purpose ? `. ${c.purpose}` : ''}`
    ),
    '',
    ...FINDING_FILES,
    '',
    'Then write every change the story needs, one entry per change to one file:',
    `• kind: one of ${CHANGE_KINDS.join(', ')} — a new file, a new function/component/`,
    '  section in an existing file, a change to an existing one, or a change to something an',
    '  earlier change in this plan adds.',
    '• symbol: the function, component, class or CSS selector changed ("" for a whole file).',
    '• summary: exactly what to change, so a developer who reads only this entry, the code',
    '  around it and the contract can do it. Name the words, the props, the conditions.',
    '• provides: names (with signatures) this change adds that other changes use.',
    '• needs: names this change uses from other changes, or from the code as it is.',
    '• neighbours: up to 8 places in the code a developer must read to make this change —',
    '  {"file":"...","symbol":"..."} or {"file":"...","lines":[10,60]}.',
    '• criterion: the id of the criterion it serves.',
    '• test: the unit test that proves this change — a new or existing test file next to',
    '  the code, its runner, the folder the runner runs in, and what it asserts. Runners:',
    `  ${TEST_RUNNERS.join(', ')}. null only for a change no test can see (a comment, a doc).`,
    '• updatesTests: existing tests this change makes wrong (words, layout, behaviour it',
    '  removes), each with file, dir, runner and what it should assert now.',
    'Order the entries so that what a change needs comes before it. Keep changes small: one',
    'symbol each. Paths are from the repository root.',
    '',
    `Write the plan to ${file} as JSON, and nothing else:`,
    '{"changes":[{"repository":"<repository name>","file":"frontend/src/os/os.css",',
    '  "kind":"modify_function","symbol":".btn-primary","criterion":"<criterion id>",',
    '  "summary":"...","provides":[{"name":"--os-ink","signature":"colour token"}],"needs":[],',
    '  "neighbours":[{"file":"frontend/src/os/os.css","symbol":":root"}],',
    '  "test":{"file":"frontend/tests/os-ink.test.mjs","dir":"frontend","runner":"node --test",',
    '          "asserts":"the primary button background is the ink token"},',
    '  "updatesTests":[]}]}',
    '',
    ...READ_ONLY,
    '',
  ].join('\n');
}

/** One change to one file: the only file, with its unit test, the agent may write. */
export function buildFileChangePrompt(
  ctx: PromptContext,
  change: FileChange,
  info: {
    contracts: Contract[];
    /** Names this change needs, with who provides them. */
    provided: Array<{ name: string; signature: string; file: string }>;
    neighbours: string;
    place: string;
    earlier: FileChange[];
  }
): string {
  const story = (ctx.execution.snapshot.stories ?? []).find((s) => storyKey(s) === change.story);
  const allowed = [change.file, ...(change.test ? [change.test.file] : [])];
  return [
    'You are making one planned change to one file of a feature, with nobody watching.',
    'Other agents are changing other files of this checkout at the same time.',
    '',
    `Feature1 feature: ${ctx.execution.snapshot.code ?? ctx.execution.snapshot.id} — ${
      ctx.execution.snapshot.title ?? 'Untitled'
    }`,
    "Checkouts, already on this execution's branch:",
    worktreeBlock(ctx),
    guidanceBlock(ctx.guidance),
    `Story ${change.story} — ${story?.title ?? 'Untitled story'}`,
    `The criterion this serves: ${change.criterion.text}`,
    '',
    `The change (${info.place}):`,
    `  file:   ${change.file}`,
    `  kind:   ${change.kind}`,
    change.symbol ? `  symbol: ${change.symbol}` : '',
    '',
    change.summary,
    '',
    change.provides.length
      ? 'It provides, under exactly these names, for other changes to use:'
      : '',
    ...change.provides.map((p) => `  • ${p.name}${p.signature ? ` — ${p.signature}` : ''}`),
    info.provided.length ? 'It uses, already built or already in the code:' : '',
    ...info.provided.map(
      (p) => `  • ${p.name} (${p.file})${p.signature ? ` — ${p.signature}` : ''}`
    ),
    info.earlier.length
      ? 'Earlier changes to this file, already made (build on them, do not undo them):'
      : '',
    ...info.earlier.map((e) => `  • ${e.id}: ${e.summary.replace(/\s+/g, ' ').slice(0, 300)}`),
    '',
    info.neighbours ? 'The code around it, as it is in the checkout now:' : '',
    info.neighbours,
    '',
    change.test
      ? [
          `Its unit test: ${change.test.file} — ${change.test.asserts || 'that the change works'}.`,
          'Write or update it, then run it until it passes:',
          `  ${testCommand(change.test)}`,
          'The worker runs that command after you stop; it decides whether this change is done.',
        ].join('\n')
      : 'No unit test was planned for it.',
    '',
    'Rules for this change:',
    `• Edit ONLY ${allowed.join(' and ')}. Other files belong to other changes, some of them`,
    '  being written right now; if this change cannot be made without another file, say so',
    `  in a numbered question in ${ctx.questionsFile} and stop.`,
    '• Use the names above exactly. A shared name spelled differently is a bug in two files.',
    '• Do not run the whole suite, installs, or formatters over other files.',
    '',
    HARD_RULES(ctx.questionsFile),
    '',
  ]
    .filter((line, i, all) => !(line === '' && all[i - 1] === ''))
    .join('\n');
}

/** The same change again, with why its unit test did not pass in front of it. */
export function buildFileRepairPrompt(
  ctx: PromptContext,
  change: FileChange,
  info: Parameters<typeof buildFileChangePrompt>[2],
  repair: { failure: string; attempt: number; of: number }
): string {
  return [
    `This is attempt ${repair.attempt} of ${repair.of} at this change. The previous attempt is`,
    'already committed. The worker ran its unit test, and it did not pass:',
    '',
    repair.failure,
    '',
    'Fix what is failing. Run the test yourself to see the whole failure before you change',
    'anything. Fix the code, not the check: do not delete, skip or loosen the test, unless it',
    'contradicts the criterion — then the test is what is wrong.',
    '',
    'The original brief follows.',
    '',
    buildFileChangePrompt(ctx, change, info),
  ].join('\n');
}
