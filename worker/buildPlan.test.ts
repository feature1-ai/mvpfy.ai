import * as os from 'node:os';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Snapshot } from '../shared/runner/contract';
import { IDS, featureExecution } from '../shared/runner/fixtures';
import { fallbackPlan, groupUnits, membersOf, readPlan, wavesOf } from './buildPlan';
import { discoverChecks } from './discovery';
import { Harness, agentChanges, makeHarness, withDiscoverableTests } from './harness';
import { buildPrompt } from './prompt';
import { VerificationStep, quickSteps } from './verify';

const story = (code: string): Snapshot => ({
  type: 'story',
  id: `id-${code}`,
  code,
  title: `Title ${code}`,
  acceptanceCriteria: [{ id: `ac-${code}`, description: `Criterion of ${code}` }],
  digest: code,
});
const five = ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'].map(story);

describe('a build plan', () => {
  it('puts groups that wait on nothing in the same wave, and the rest after', () => {
    const plan = readPlan(
      {
        groups: [
          { stories: ['A-1', 'A-2'], after: [], why: 'The table.' },
          { stories: ['A-3'], after: [], why: 'Its own screen.' },
          { stories: ['A-4'], after: [0], why: 'Reads the table.' },
          { stories: ['A-5'], after: [1, 2], why: 'Both.' },
        ],
      },
      five
    );
    expect(plan.source).toBe('agent');
    expect(plan.waves).toEqual([[0, 1], [2], [3]]);
  });

  it('falls back to Feature1’s order when the plan does not hold', () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /no plan/],
      [{ groups: [{ stories: ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'], after: [] }] }, /more than 4/],
      [
        { groups: [{ stories: ['A-1', 'A-1'] }, { stories: ['A-2', 'A-3', 'A-4', 'A-5'] }] },
        /twice/,
      ],
      [
        { groups: [{ stories: ['A-1', 'A-2', 'A-3'], after: [1] }, { stories: ['A-4', 'A-5'] }] },
        /does not come before/,
      ],
      [{ groups: [{ stories: ['A-1', 'A-2'] }] }, /leaves out A-3, A-4, A-5/],
      [{ groups: [{ stories: ['A-1', 'B-9'] }] }, /B-9/],
    ];
    for (const [raw, why] of cases) {
      const plan = readPlan(raw, five);
      expect(plan.source).toBe('fallback');
      expect(plan.note).toMatch(why);
      expect(plan.groups.map((g) => g.stories)).toEqual([
        ['A-1', 'A-2', 'A-3'],
        ['A-4', 'A-5'],
      ]);
      expect(plan.waves).toEqual([[0], [1]]);
    }
  });

  it('builds a group as one unit that still knows its stories, and a group of one as the story', () => {
    const plan = readPlan(
      {
        groups: [
          { stories: ['A-3'], after: [] },
          { stories: ['A-1', 'A-2', 'A-4', 'A-5'], after: [0] },
        ],
      },
      five
    );
    const units = groupUnits(plan, five);
    expect(units[0]).toBe(five[2]);
    expect(units[1]!.code).toBe('A-1, A-2, A-4, A-5');
    expect(membersOf(units[1]!).map((m) => m.code)).toEqual(['A-1', 'A-2', 'A-4', 'A-5']);
    expect(membersOf(five[0]!)).toEqual([five[0]]);
  });

  it('orders units by wave, whatever order the groups were written in', () => {
    expect(
      wavesOf([
        { stories: [], after: [], why: '' },
        { stories: [], after: [0], why: '' },
      ])
    ).toEqual([[0], [1]]);
    expect(fallbackPlan(five.slice(0, 2), 'x').groups).toHaveLength(1);
  });

  it('briefs a group with every story and its own criteria', () => {
    const execution = featureExecution();
    const unit = groupUnits(
      readPlan(
        { groups: [{ stories: ['US-01', 'US-02'], after: [] }] },
        execution.snapshot.stories!
      ),
      execution.snapshot.stories!
    )[0]!;
    const prompt = buildPrompt({ execution, worktrees: {}, questionsFile: '/q', unit });
    expect(prompt).toContain('You are building 2 of its 2 stories now');
    expect(prompt).toContain('US-01 — Page the product API');
    expect(prompt).toContain('US-02 — Page the product list screen');
    expect(prompt).toContain('The screen has next and previous');
  });
});

describe('quick checks', () => {
  const steps: VerificationStep[] = [
    {
      id: 'all',
      kind: 'test',
      name: "every package's tests",
      command: 'corepack pnpm -r --if-present run test',
      scoped: "corepack pnpm -r --filter '...[{since}]' --if-present run test",
      repositoryId: 'r',
    },
    {
      id: 'py',
      kind: 'test',
      name: 'pytest in api',
      command: 'cd api && pytest',
      part: 'api',
      repositoryId: 'r',
    },
    {
      id: 'go',
      kind: 'test',
      name: 'go test in svc',
      command: 'cd svc && go test ./...',
      part: 'svc',
      repositoryId: 'r',
    },
  ];

  it('narrows a fan-out to the changed packages and leaves untouched parts out', () => {
    const quick = quickSteps(steps, 'abc1234', ['api/models.py', 'README.md']);
    expect(quick.map((s) => s.id)).toEqual(['all', 'py']);
    expect(quick[0]!.command).toBe(
      "corepack pnpm -r --filter '...[abc1234]' --if-present run test"
    );
    // Not a commit: nothing is narrowed, rather than a command with anything in it.
    expect(quickSteps(steps, "x'; rm -rf /", [])).toBe(steps);
  });

  it('is offered by discovery for a pnpm monorepo', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-quick-'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: {} }));
    fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
    const tests = discoverChecks(dir).find((c) => c.kind === 'test');
    expect(tests?.scoped).toBe("corepack pnpm -r --filter '...[{since}]' --if-present run test");
  });
});

describe('a planned build', () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness({ planned: true });
  });
  afterEach(() => h.cleanup());
  const never = new AbortController().signal;

  async function claimed() {
    const execution = await h.claim(featureExecution());
    withDiscoverableTests(h, execution, ...execution.repositories.map((r) => r.id));
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    const planFile = path.join(
      h.layout.agentDir(execution.tenant_id, execution.id),
      'mvpfy-plan.json'
    );
    return { execution, checkpoint: h.checkpoint(execution), planFile };
  }

  it('plans first, and builds the planned group in one session, checked in full', async () => {
    const { checkpoint, planFile } = await claimed();
    h.agent.onRun = (index) => {
      if (index === 0) {
        fs.mkdirSync(path.dirname(planFile), { recursive: true });
        fs.writeFileSync(
          planFile,
          JSON.stringify({
            groups: [{ stories: ['US-01', 'US-02'], after: [], why: 'Same list.' }],
          })
        );
      }
    };

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    expect(h.agent.runs).toHaveLength(2);
    expect(h.agent.runs[0]!.prompt).toContain('You are planning how to build a feature');
    expect(h.agent.runs[1]!.prompt).toContain('You are building 2 of its 2 stories now');
    expect(checkpoint.plan?.source).toBe('agent');
    expect(checkpoint.completedUnits.sort()).toEqual([IDS.story1, IDS.story2].sort());
    expect(h.logs.some((l) => l.startsWith('build plan: {'))).toBe(true);
    const said = h.transport.progressCalls.map((c) => c.body.message ?? '');
    // One unit is checked in full as it is built: no second run at the end.
    expect(said).not.toContain('Running the full checks on the whole feature');
    expect(said.some((m) => /Building US-01, US-02/.test(m))).toBe(true);
  });

  it('builds in Feature1’s order when the agent writes no plan', async () => {
    const { checkpoint } = await claimed();
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    expect(checkpoint.plan?.source).toBe('fallback');
    expect(h.logs.some((l) => /build plan not usable/.test(l))).toBe(true);
  });

  it('sends a full-suite failure back to the agent twice, then publishes nothing', async () => {
    const { execution, checkpoint, planFile } = await claimed();
    h.agent.onRun = (index) => {
      if (index === 0) {
        fs.mkdirSync(path.dirname(planFile), { recursive: true });
        fs.writeFileSync(
          planFile,
          JSON.stringify({
            groups: [
              { stories: ['US-01'], after: [] },
              { stories: ['US-02'], after: [0] },
            ],
          })
        );
      }
    };
    const api = new RegExp(
      h.layout
        .worktreeDir(execution.tenant_id, execution.id, IDS.repoApi)
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    );
    // The quick check after the first group passes (the second changes nothing
    // more here); the full suite on the API does not.
    h.runner.when(/npm test/, { code: 1 }, { cwd: api });
    h.runner.when(/npm test/, { code: 0 }, { cwd: api, times: 1 });

    expect(await h.engine.run(checkpoint, never)).toBe('failed');

    const prompts = h.agent.runs.map((r) => r.prompt);
    expect(
      prompts.filter((p) => p.includes('The full suite, run now on the whole feature'))
    ).toHaveLength(2);
    expect(h.transport.progressCalls.map((c) => c.body.message)).toContain(
      'Running the full checks on the whole feature'
    );
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/full checks still failed/);
    expect(h.prs.open.size).toBe(0);
  });
});
