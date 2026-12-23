import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IDS, featureExecution } from '../shared/runner/fixtures';
import { configFromEnv } from './config';
import { Harness, makeHarness, withDiscoverableTests } from './harness';

/**
 * A feature built file by file (MVPFY_BUILD_MODE=files), end to end through
 * the engine with the harness's fakes: the agents' plan files are written
 * the way an agent would, from the paths their prompts name.
 */

const never = new AbortController().signal;
const planFileIn = (prompt: string) => /to (\S+\.json) as JSON/.exec(prompt)?.[1] ?? null;

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

const unitTest = (file: string) => ({ file, dir: '', runner: 'node --test', asserts: 'it works' });

/** US-01 changes the API's route and adds a helper; US-02 the web list, which needs the helper. */
const plans = {
  contracts: {
    contracts: [
      {
        name: 'pageOf',
        signature: '(items, page, size)',
        repository: 'api',
        file: 'src/page.ts',
        stories: ['US-01', 'US-02'],
      },
    ],
  },
  'US-01': {
    changes: [
      {
        repository: 'api',
        file: 'src/page.ts',
        kind: 'new_file',
        symbol: 'pageOf',
        summary: 'Add pageOf.',
        provides: [{ name: 'pageOf', signature: '(items, page, size)' }],
        test: unitTest('src/page.test.ts'),
      },
      {
        repository: 'api',
        file: 'src/routes.ts',
        kind: 'modify_function',
        symbol: 'list',
        summary: 'Use pageOf.',
        needs: ['pageOf'],
        test: unitTest('src/routes.test.ts'),
      },
    ],
  },
  'US-02': {
    changes: [
      {
        repository: 'web',
        file: 'src/List.vue',
        kind: 'modify_function',
        symbol: 'List',
        summary: 'Next and previous.',
        test: unitTest('src/List.test.ts'),
      },
    ],
  },
} as Record<string, unknown>;

describe('a feature built file by file', () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness({ planned: true, byFile: true });
  });
  afterEach(() => h.cleanup());

  async function claimed(answer: Record<string, unknown> = plans) {
    const execution = await h.claim(featureExecution());
    withDiscoverableTests(h, execution, IDS.repoApi, IDS.repoWeb);
    // Every agent run leaves its file changed; which files the fake git reports is per repository.
    h.git.changes.set(IDS.repoApi, [
      'src/page.ts',
      'src/page.test.ts',
      'src/routes.ts',
      'src/routes.test.ts',
    ]);
    h.git.changes.set(IDS.repoWeb, ['src/List.vue', 'src/List.test.ts']);
    h.agent.onRun = (index) => {
      const prompt = h.agent.runs[index]!.prompt;
      const file = planFileIn(prompt);
      if (!file) return;
      if (prompt.includes('naming the shared pieces')) writeJson(file, answer.contracts ?? {});
      for (const code of ['US-01', 'US-02']) {
        if (prompt.includes(`The story: ${code}`)) writeJson(file, answer[code] ?? {});
      }
    };
    return { execution, checkpoint: h.checkpoint(execution) };
  }

  it('names the shared pieces, plans each story, builds each file, then integrates', async () => {
    const { checkpoint } = await claimed();

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    const prompts = h.agent.runs.map((r) => r.prompt);
    expect(prompts[0]).toContain('You are naming the shared pieces of a feature');
    expect(
      prompts.filter((p) => p.includes('You are planning one story of a feature'))
    ).toHaveLength(2);
    const builds = prompts.filter((p) =>
      p.includes('You are making one planned change to one file')
    );
    expect(builds).toHaveLength(3);
    const routes = builds.find((p) => p.includes('file:   src/routes.ts'))!;
    expect(routes).toContain('pageOf (src/page.ts) — (items, page, size)');
    expect(routes).toContain('Edit ONLY src/routes.ts and src/routes.test.ts');
    // The grouped plan never ran.
    expect(prompts.some((p) => p.includes('You are planning how to build a feature'))).toBe(false);
    expect(checkpoint.plan).toBeUndefined();
    expect(checkpoint.completedChanges?.sort()).toEqual(['US-01#1', 'US-01#2', 'US-02#1']);
    expect(checkpoint.completedUnits.sort()).toEqual([IDS.story1, IDS.story2].sort());

    const commands = h.runner.calls.map((c) => c.command);
    expect(commands).toContain("node --test 'src/routes.test.ts'");
    // The helper is built before the route that needs it.
    const said = h.transport.progressCalls.map((c) => c.body.message ?? '');
    const at = (re: RegExp) => said.findIndex((m) => re.test(m));
    expect(at(/Building file \d of 3 · src\/page.ts/)).toBeLessThan(
      at(/Building file \d of 3 · src\/routes.ts/)
    );
    expect(said).toContain('Running 3 unit and importing tests together on the whole feature');
    expect(said).toContain('Running the full checks on the whole feature');
    expect(h.logs.some((l) => l.startsWith('file plan: {'))).toBe(true);
    expect(h.prs.open.size).toBe(2);
  });

  it('gives a failing unit test back to the agent for that change only', async () => {
    const { checkpoint } = await claimed();
    h.runner.when(
      /node --test 'src\/List.test.ts'/,
      { code: 1, stderr: 'expected Next' },
      { times: 1 }
    );

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    const repairs = h.agent.runs.filter((r) =>
      r.prompt.includes('This is attempt 2 of 3 at this change')
    );
    expect(repairs).toHaveLength(1);
    expect(repairs[0]!.prompt).toContain('file:   src/List.vue');
  });

  it('builds the grouped way when a story’s file plan does not hold', async () => {
    const { checkpoint } = await claimed({
      ...plans,
      'US-02': { changes: [{ file: '../../etc/passwd', kind: 'new_file', summary: 'x' }] },
    });

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    expect(checkpoint.filePlan).toEqual({ unusable: 'US-02: change 1 names no usable file.' });
    expect(h.logs.some((l) => /file plan not usable .*building the grouped way/.test(l))).toBe(
      true
    );
    expect(
      h.agent.runs.some((r) => r.prompt.includes('You are planning how to build a feature'))
    ).toBe(true);
  });

  it('leaves the default build alone', async () => {
    h.cleanup();
    h = makeHarness({ planned: true });
    const execution = await h.claim(featureExecution());
    withDiscoverableTests(h, execution, IDS.repoApi, IDS.repoWeb);
    const checkpoint = h.checkpoint(execution);

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    expect(checkpoint.filePlan).toBeUndefined();
    expect(h.agent.runs[0]!.prompt).toContain('You are planning how to build a feature');
  });

  it('stops with the question when a change cannot be made in its own file', async () => {
    const { checkpoint } = await claimed();
    const onRun = h.agent.onRun!;
    h.agent.onRun = (index) => {
      onRun(index);
      if (h.agent.runs[index]!.prompt.includes('file:   src/List.vue')) {
        h.agent.outcomes = h.agent.runs.map(() => ({}));
        h.agent.outcomes[index] = { questions: ['May I change the router too?'] };
        h.agent.outcomes.push({});
      }
    };

    expect(await h.engine.run(checkpoint, never)).toBe('blocked');
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(
      /1\. May I change the router too\?/
    );
  });
});

describe('the build mode setting', () => {
  const env = (extra: Record<string, string>) => ({
    MVPFY_FAKE_FEATURE1: '1',
    MVPFY_WORKER_ROOT: '/tmp/mvpfy-config-test',
    ...extra,
  });

  it('is the grouped build unless MVPFY_BUILD_MODE says files', () => {
    expect(configFromEnv(env({}))).toMatchObject({ buildMode: 'groups', fileConcurrency: 3 });
    expect(
      configFromEnv(env({ MVPFY_BUILD_MODE: 'files', MVPFY_FILE_CONCURRENCY: '5' }))
    ).toMatchObject({ buildMode: 'files', fileConcurrency: 5 });
  });

  it('refuses anything else', () => {
    expect(() => configFromEnv(env({ MVPFY_BUILD_MODE: 'parallel' }))).toThrow(/groups or files/);
    expect(() => configFromEnv(env({ MVPFY_FILE_CONCURRENCY: '20' }))).toThrow(/between 1 and 8/);
  });
});
