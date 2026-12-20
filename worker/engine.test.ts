import * as path from 'node:path';
import * as fs from 'node:fs';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { StaleAttemptError } from '../shared/runner/contract';
import {
  IDS,
  featureExecution,
  sameNameExecution,
  standaloneStoryExecution,
  standaloneTaskExecution,
} from '../shared/runner/fixtures';
import {
  Harness,
  agentChanges,
  makeHarness,
  withDiscoverableTests,
  withLintScript,
} from './harness';
import type { EvalCases, EvalCasesSource } from './evals';

let h: Harness;
beforeEach(() => {
  h = makeHarness();
});
afterEach(() => {
  h.cleanup();
});

const never = new AbortController().signal;

/** Claim it as the worker does, so the fake holds the live lease. */
async function start(execution: Parameters<Harness['claim']>[0]) {
  const claimed = await h.claim(execution);
  withDiscoverableTests(h, claimed, ...claimed.repositories.map((r) => r.id));
  return { claimed, checkpoint: h.checkpoint(claimed) };
}

describe('places with the same cause, reported by the agent', () => {
  it('keeps them on the checkpoint and puts them on the pull request', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    h.agent.outcomes = [
      { tail: 'Fixed.\nSAME_CAUSE views/OutcomeResponseService.js:12 — Outcome chat offers Log a bug it cannot create' },
    ];

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    const saved = h.store.load(checkpoint.execution.tenant_id, checkpoint.execution.id);
    expect(saved?.sameCause).toEqual([
      'views/OutcomeResponseService.js:12 — Outcome chat offers Log a bug it cannot create',
    ]);
    expect(h.prs.bodies.length).toBeGreaterThan(0);
    for (const body of h.prs.bodies) {
      expect(body).toContain('### Same cause, not fixed here');
      expect(body).toContain('Outcome chat offers Log a bug it cannot create');
    }
  });

  it('leaves the pull request without the section when nothing was reported', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    await h.engine.run(checkpoint, never);
    for (const body of h.prs.bodies) expect(body).not.toContain('Same cause');
  });
});

describe('a feature with two stories across two repositories', () => {
  it('builds each story, verifies, opens a pull request each, and hands over', async () => {
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('ready_for_testing');
    expect(h.agent.runs).toHaveLength(2);
    expect(h.agent.runs[0].prompt).toContain('US-01');
    expect(h.agent.runs[1].prompt).toContain('US-02');
    expect(h.prs.creates).toHaveLength(2);
    expect(h.transport.stateOf(claimed.id)).toBe('ready_for_testing');
    // Feature1 only moves the artifact to Testing with a result per
    // repository, so both must have arrived.
    expect(Object.keys(h.transport.resultsOf(claimed.id)).sort()).toEqual(
      [IDS.repoApi, IDS.repoWeb].sort()
    );
  });

  it('walks the stages in order, which the server will not let it do twice', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    await h.engine.run(checkpoint, never);
    const states = h.transport.progressCalls.map((c) => c.body.state).filter(Boolean);
    expect(states).toEqual([
      'preparing',
      'implementing',
      'implementing',
      'verifying',
      'opening_prs',
      'ready_for_testing',
    ]);
  });

  it('lets Feature1 attach the pull requests, rather than attaching them itself', async () => {
    // Ownership is the server's decision, re-resolved at the moment it
    // attaches. The worker only reports the URL against its repository.
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    await h.engine.run(checkpoint, never);
    expect(h.transport.attachedPrs).toHaveLength(2);
    const results = h.transport.progressCalls.map((c) => c.body.repository_result).filter(Boolean);
    expect(results).toHaveLength(2);
    for (const result of results) {
      expect(result?.outcome).toBe('pr_created');
      expect(result?.pr_urls).toHaveLength(1);
    }
  });

  it('stops when the server says the pull request belongs elsewhere', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi);
    h.prBelongsElsewhereOnFirstPr();
    await expect(h.engine.run(checkpoint, never)).rejects.toBeInstanceOf(StaleAttemptError);
  });
});

describe('a standalone story', () => {
  it('is built from its own criteria, with no feature document', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    expect(h.agent.runs).toHaveLength(1);
    expect(h.agent.runs[0].prompt).toContain('An Export button appears on the invoices screen');
    expect(h.agent.runs[0].prompt).toMatch(/There is no feature document to write/);
    // A first build has nothing sent back, and starts from the base.
    expect(h.agent.runs[0].prompt).not.toMatch(/sent back after review/);
    expect(h.git.startPoints).toEqual([h.git.base]);
    expect(h.prs.closed).toEqual([]);
  });
});

describe('a story sent back after review', () => {
  it('puts what the reviewer asked for in the brief', async () => {
    const execution = standaloneStoryExecution();
    execution.snapshot.feedback = ['2026-12-04: Assert that the publish flags stay false'];
    const { checkpoint } = await start(execution);
    agentChanges(h, IDS.repoApi);
    await h.engine.run(checkpoint, never);
    const prompt = h.agent.runs[0].prompt;
    expect(prompt).toMatch(/This was sent back after review\. Address every point below/);
    expect(prompt).toContain('• 2026-12-04: Assert that the publish flags stay false');
  });

  it('publishes a rerun to the earlier open pull request instead of opening another', async () => {
    const earlier = 'mvpfy/0a3d6f4c-662f-4aeb-b497-fded7fa6b473';
    h.prs.earlier.set('acme/api#US-09', {
      url: 'https://github.com/acme/api/pull/76',
      number: 76,
      headBranch: earlier,
    });
    h.prs.open.set(`acme/${IDS.repoApi.slice(0, 8)}#${earlier}`, {
      url: 'https://github.com/acme/api/pull/76',
      number: 76,
      repositoryOwner: 'acme',
      repositoryName: IDS.repoApi.slice(0, 8),
      headBranch: earlier,
      baseBranch: 'main',
      createdByThisAttempt: false,
      state: 'OPEN',
    });
    h.git.remoteBranches.set(earlier, 'c'.repeat(40));
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    expect(h.git.startPoints).toEqual(['c'.repeat(40)]);
    // Same pull request: nothing opened, nothing closed.
    expect(h.prs.creates).toHaveLength(0);
    expect(h.prs.closed).toEqual([]);
    // The new commits go onto its branch, and this build's own branch is still pushed.
    expect(h.git.headPushes.map((p) => p.branch)).toEqual([earlier]);
    expect(h.git.pushes).toHaveLength(1);
    // Its description is refreshed with this build's summary and reviewers are told.
    expect(h.prs.refreshes).toHaveLength(1);
    expect(h.prs.refreshes[0].number).toBe(76);
    expect(h.prs.refreshes[0].managed).toContain('Built by a mvpfy worker');
    expect(h.prs.comments).toEqual([{ number: 76, body: expect.stringMatching(/^Updated by build `/) }]);
    const row = checkpoint.repositories.find((r) => r.repositoryId === IDS.repoApi);
    expect(row?.pullRequestUrl).toBe('https://github.com/acme/api/pull/76');
  });

  it('opens no second pull request when the earlier branch moved meanwhile', async () => {
    const earlier = 'mvpfy/0a3d6f4c-662f-4aeb-b497-fded7fa6b473';
    h.prs.earlier.set('acme/api#US-09', {
      url: 'https://github.com/acme/api/pull/76',
      number: 76,
      headBranch: earlier,
    });
    h.git.remoteBranches.set(earlier, 'c'.repeat(40));
    h.git.failPushHead.add(earlier);
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).not.toBe('ready_for_testing');
    expect(h.prs.creates).toHaveLength(0);
    expect(h.prs.closed).toEqual([]);
    const row = checkpoint.repositories.find((r) => r.repositoryId === IDS.repoApi);
    expect(row?.error).toMatch(/Could not update the open pull request https:\/\/github\.com\/acme\/api\/pull\/76/);
    expect(row?.error).toMatch(/no new pull request was opened/);
  });

  it('still hands over when only the description refresh fails', async () => {
    const earlier = 'mvpfy/0a3d6f4c-662f-4aeb-b497-fded7fa6b473';
    h.prs.earlier.set('acme/api#US-09', { url: 'https://github.com/acme/api/pull/76', number: 76, headBranch: earlier });
    h.prs.open.set(`acme/${IDS.repoApi.slice(0, 8)}#${earlier}`, {
      url: 'https://github.com/acme/api/pull/76', number: 76, repositoryOwner: 'acme',
      repositoryName: IDS.repoApi.slice(0, 8), headBranch: earlier, baseBranch: 'main',
      createdByThisAttempt: false, state: 'OPEN',
    });
    h.git.remoteBranches.set(earlier, 'c'.repeat(40));
    h.prs.failRefresh = true;
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    expect(h.prs.creates).toHaveLength(0);
    expect(h.prs.comments).toEqual([]);
    expect(h.logs.some((l) => /incomplete: could not refresh the description/.test(l))).toBe(true);
  });

  it('starts from the base when the earlier branch is gone', async () => {
    h.prs.earlier.set('acme/api#US-09', {
      url: 'https://github.com/acme/api/pull/76',
      number: 76,
      headBranch: 'mvpfy/gone',
    });
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    await h.engine.run(checkpoint, never);
    expect(h.git.startPoints).toEqual([h.git.base]);
    expect(h.prs.closed).toEqual([]);
  });
});

describe('catching up with the base before handing over', () => {
  it('merges the latest base in, and reports the branch against it', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.latestBase = 'e'.repeat(40);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    expect(h.git.catchUps).toEqual([IDS.repoApi]);
    expect(h.agent.runs).toHaveLength(1);
    expect(checkpoint.repositories.find((r) => r.repositoryId === IDS.repoApi)?.baseCommit).toBe('e'.repeat(40));
    expect(h.git.pushes).toHaveLength(1);
  });

  it('hands conflicts to the agent with the files named, then finishes the merge', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.latestBase = 'e'.repeat(40);
    h.git.conflictsIn.set(IDS.repoApi, ['src/views/OutcomeView.vue']);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    expect(h.agent.runs).toHaveLength(2);
    expect(h.agent.runs[1].prompt).toMatch(/git stopped\non conflicts in:/);
    expect(h.agent.runs[1].prompt).toContain('• src/views/OutcomeView.vue');
    expect(checkpoint.repositories.find((r) => r.repositoryId === IDS.repoApi)?.baseCommit).toBe('e'.repeat(40));
  });

  it('hands over as built when the conflicts are left unresolved', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.latestBase = 'e'.repeat(40);
    h.git.conflictsIn.set(IDS.repoApi, ['a.ts']);
    h.git.unresolvedIn.add(IDS.repoApi);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    expect(h.git.aborted).toEqual([IDS.repoApi]);
    expect(checkpoint.repositories.find((r) => r.repositoryId === IDS.repoApi)?.baseCommit).toBe(h.git.base);
    expect(h.prs.creates).toHaveLength(1);
  });

  it('lets the agent fix checks the merge broke', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.latestBase = 'e'.repeat(40);
    h.git.onMerge = () => h.runner.when(/npm test/, { code: 1, stderr: 'merged badly' }, { times: 1, cwd: /repos/ });
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    expect(h.agent.runs).toHaveLength(2);
    expect(h.agent.runs[1].prompt).toMatch(/failed after the latest main was merged/);
    expect(h.git.resets).toEqual([]);
    expect(checkpoint.repositories.find((r) => r.repositoryId === IDS.repoApi)?.baseCommit).toBe('e'.repeat(40));
  });

  it('undoes the merge and hands over as built when the checks stay broken', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.latestBase = 'e'.repeat(40);
    let merged = false;
    h.git.onMerge = () => {
      merged = true;
      h.runner.when(/npm test/, { code: 1, stderr: 'merged badly' }, { times: 3, cwd: /repos/ });
    };
    const ending = await h.engine.run(checkpoint, never);
    expect(merged).toBe(true);
    expect(ending).toBe('ready_for_testing');
    expect(h.agent.runs).toHaveLength(3);
    expect(h.git.resets).toHaveLength(1);
    expect(checkpoint.repositories.find((r) => r.repositoryId === IDS.repoApi)?.baseCommit).toBe(h.git.base);
    expect(h.prs.creates).toHaveLength(1);
  });

  it('leaves a repository the build did not change alone', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    h.git.latestBase = 'e'.repeat(40);
    await h.engine.run(checkpoint, never);
    expect(h.git.catchUps).toEqual([]);
  });
});

describe('a standalone task', () => {
  it('gets its steps as instructions, and what the person typed', async () => {
    const { checkpoint } = await start(standaloneTaskExecution());
    agentChanges(h, IDS.repoApi);
    await h.engine.run(checkpoint, never);
    const prompt = h.agent.runs[0].prompt;
    expect(prompt).toContain('1. Bump the dependency');
    expect(prompt).toMatch(/A task is instructions, not a brief/);
    expect(prompt).toContain('Keep the change to one commit if you can.');
    expect(prompt).toContain('Remove the unmaintained dependency');
  });
});

describe('two repositories with the same name', () => {
  it('keeps their checkouts and pull requests apart', async () => {
    const { checkpoint } = await start(sameNameExecution());
    agentChanges(h, IDS.repoBillingApi, IDS.repoOrdersApi);
    await h.engine.run(checkpoint, never);
    expect(h.prs.creates).toHaveLength(2);
    expect(new Set(h.git.pushes.map((p) => p.dir)).size).toBe(2);
  });
});

describe('a repository the agent did not touch', () => {
  it('is reported as no_changes, with base and head identical', async () => {
    // The server insists on that, and it is also simply true.
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    const web = h.transport.resultsOf(claimed.id)[IDS.repoWeb];
    expect(web.outcome).toBe('no_changes');
    expect(web.base_commit).toBe(web.head_commit);
    expect(web.pr_urls).toEqual([]);
    expect(h.prs.creates).toHaveLength(1);
  });
});

describe('verification', () => {
  it('fails the execution when a check fails, rather than reporting it', async () => {
    // There is no way to hand over a red repository: the server takes only
    // passing commands. So a failing suite is the execution failing.
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    h.runner.when(/npm test/, { code: 1, stderr: '3 failing' });
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('failed');
    expect(h.transport.stateOf(claimed.id)).toBe('failed');
    expect(Object.keys(h.transport.resultsOf(claimed.id))).toHaveLength(0);
    const last = h.transport.progressCalls.at(-1)?.body;
    // Named for the person reading it: which story, and that it was tried.
    expect(last?.message).toMatch(/US-01.*checks were still failing after 3 attempts/);
    expect(last?.message).toMatch(/no pull request was opened/);
  });

  it('does not fail the build for a repository it never changed', async () => {
    // A repository red before any of this started — a flake, a missing
    // fixture, a suite already broken, or nothing installed to run it. The
    // build did not change it, so its checks say what they said at the base
    // commit; failing the execution on them made every build of a
    // multi-repository project fail on the repository it left alone. It is
    // handed over as no_changes, with the comparison that was actually made.
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 1, stderr: '3 failing' }, { cwd: new RegExp(IDS.repoWeb) });

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('ready_for_testing');
    // And the agent was asked for the story once, not once per repair attempt.
    expect(h.agent.runs.filter((r) => /US-01/.test(r.prompt))).toHaveLength(1);
    const web = h.transport.resultsOf(claimed.id)[IDS.repoWeb];
    expect(web.outcome).toBe('no_changes');
    expect(web.tests).toHaveLength(1);
    expect(web.tests[0].command).toMatch(/^git rev-parse HEAD # [0-9a-f]{12}, the base commit$/);
    // Its suite was never run (its dependencies are installed when the
    // checkout is prepared, which is not a check).
    expect(
      h.runner.calls.some((c) => new RegExp(IDS.repoWeb).test(c.cwd) && /npm test/.test(c.command))
    ).toBe(false);
  });

  it('does not run the checks of a repository with nothing installed when the build left it alone', async () => {
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 127, stderr: 'not found' }, { cwd: new RegExp(IDS.repoWeb) });
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    expect(h.transport.resultsOf(claimed.id)[IDS.repoWeb].outcome).toBe('no_changes');
  });

  it('fails the execution when nothing could be run', async () => {
    // "Ready for testing" with nothing tested was always a weak claim, and
    // Feature1 now refuses to accept it at all.
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    h.runner.when(/npm test/, { code: 127, stderr: 'not found' });
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('failed');
    // At the first story, not after building every one of them unchecked.
    expect(h.agent.runs).toHaveLength(1);
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(
      /checks for api could not run after US-01/
    );
  });

  it('hands over a repository whose only failure is an optional check', async () => {
    // Discovery marks lint optional, but the engine judged results against
    // an empty step list, so a red lint failed the repository anyway.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    withLintScript(h, checkpoint.execution, IDS.repoApi);
    h.runner.when(/npm run lint/, { code: 1, stderr: '12 problems' });
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    // Only what passed goes to Feature1, which takes nothing else.
    const tests = h.transport.resultsOf(claimed.id)[IDS.repoApi].tests;
    expect(tests.map((t) => t.command).filter((c) => !c.includes('talisman'))).toEqual([
      'npm test --silent',
    ]);
  });

  it('still fails the repository when a required check fails beside an optional one', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    withLintScript(h, checkpoint.execution, IDS.repoApi);
    h.runner.when(/npm run lint/, { code: 1 }).when(/npm test/, { code: 1 });
    expect(await h.engine.run(checkpoint, never)).toBe('failed');
  });

  it('fails, and leaves the unit to be built again, when the agent crashes', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.agent.outcomes = [{ code: 1, tail: 'Error: out of memory' }];
    expect(await h.engine.run(checkpoint, never)).toBe('failed');
    expect(checkpoint.completedUnits).toEqual([]);
    const message = h.transport.progressCalls.at(-1)?.body.message ?? '';
    expect(message).toMatch(/exit code 1/);
    // The agent's own output stays on the worker.
    expect(message).not.toContain('out of memory');
  });

  it('keeps the attempt’s lease token out of anything it logs or reports', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    await h.engine.run(checkpoint, never);
    expect(claimed.lease_token).toBeTruthy();
    expect(h.redactor.redact(`header X-Execution-Lease: ${claimed.lease_token}`)).not.toContain(
      claimed.lease_token
    );
  });

  it('removes its checkouts once the work is handed over', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    expect(h.git.removed).toEqual([`${claimed.id}/${IDS.repoApi}`]);
  });

  it('keeps the checkouts of an execution that failed, for the next attempt', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 1 });
    expect(await h.engine.run(checkpoint, never)).toBe('failed');
    expect(h.git.removed).toEqual([]);
  });

  it('sends only the commands that passed', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    await h.engine.run(checkpoint, never);
    const tests = h.transport.resultsOf(claimed.id)[IDS.repoApi].tests;
    expect(tests.length).toBeGreaterThan(0);
    expect(tests.every((t) => t.exit_code === 0)).toBe(true);
  });
});

describe('partial failure across repositories', () => {
  it('keeps the pull request that worked and fails the execution', async () => {
    // Feature1 will not move the artifact without every repository, so the
    // execution fails — but the pull request that exists is still reported
    // and attached, rather than thrown away.
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    h.git.failPush.add(IDS.repoWeb);
    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('failed');
    expect(h.transport.attachedPrs).toHaveLength(1);
    expect(Object.keys(h.transport.resultsOf(claimed.id))).toEqual([IDS.repoApi]);
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/did not finish/);
  });

  it('asks a question when not one repository could be cloned', async () => {
    const { checkpoint } = await start(featureExecution());
    h.git.unclonable.add(IDS.repoApi);
    h.git.unclonable.add(IDS.repoWeb);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('blocked');
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(
      /None of this execution.*could be cloned/
    );
  });
});

describe('blocked', () => {
  it('turns the agent’s questions into a blocked execution a person can answer', async () => {
    const { checkpoint } = await start(featureExecution());
    h.agent.outcomes = [{ questions: ['Which payment provider should this use?'] }];
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('blocked');
    expect(h.transport.progressCalls.at(-1)?.body.message).toContain(
      '1. Which payment provider should this use?'
    );
    expect(h.prs.creates).toHaveLength(0);
  });

  it('keeps what the agent wrote before asking on this build’s own branch', async () => {
    // 16 Dec: a rework that stopped to ask after three attempts removed its
    // checkouts and its work with them. Now it is committed and pushed to the
    // build's branch first, and the message says where; nothing is opened.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.agent.outcomes = [{ questions: ['Should the failing tests on main block this?'] }];
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('blocked');
    expect(h.git.pushes.map((p) => p.branch)).toEqual([`mvpfy/${claimed.id}`]);
    const message = h.transport.progressCalls.at(-1)?.body.message ?? '';
    expect(message).toContain('1. Should the failing tests on main block this?');
    expect(message).toContain(`kept, not checked, on branch mvpfy/${claimed.id}`);
    expect(h.prs.creates).toHaveLength(0);
  });

  it('pushes nothing and says nothing about kept work when the agent changed nothing', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    h.agent.outcomes = [{ questions: ['Which provider?'] }];
    await h.engine.run(checkpoint, never);
    expect(h.git.pushes).toHaveLength(0);
    expect(h.transport.progressCalls.at(-1)?.body.message).not.toMatch(/kept/);
  });

  it('still asks when keeping the work fails to push', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.failPush.add(IDS.repoApi);
    h.agent.outcomes = [{ questions: ['Which provider?'] }];
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('blocked');
    const message = h.transport.progressCalls.at(-1)?.body.message ?? '';
    expect(message).toContain('1. Which provider?');
    expect(message).not.toMatch(/kept/);
  });

  it('carries a previous answer into the next attempt’s prompt', async () => {
    // Otherwise the worker asks the same question twice, which is the
    // fastest way to make somebody stop answering.
    const execution = standaloneStoryExecution();
    execution.clarifications = [{ answer: 'Use Stripe, and only Stripe.', at: 'now' }];
    const { checkpoint } = await start(execution);
    agentChanges(h, IDS.repoApi);
    await h.engine.run(checkpoint, never);
    expect(h.agent.runs[0].prompt).toContain('Use Stripe, and only Stripe.');
    expect(h.agent.runs[0].prompt).toMatch(/what the product manager answered/);
  });
});

describe('notes for the pull request', () => {
  it('puts the agent’s notes file in the description it opens', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.agent.onRun = () => {
      const dir = h.layout.agentDir(claimed.tenant_id, claimed.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'mvpfy-pr-notes.md'), '| Old | Now |\n| --- | --- |\n| Spec | What tab |\n');
    };
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    expect(h.prs.bodies.at(-1)).toContain('### Notes from the build');
    expect(h.prs.bodies.at(-1)).toContain('| Spec | What tab |');
  });
});

describe('cancellation', () => {
  it('stops and reports cancelled when the signal fires', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    const controller = new AbortController();
    h.agent.onRun = () => controller.abort();
    h.transport.cancel(claimed.id);
    const ending = await h.engine.run(checkpoint, controller.signal);
    expect(ending).toBe('cancelled');
    expect(h.prs.creates).toHaveLength(0);
  });

  it('notices a cancel the server reports on an ordinary progress call', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.transport.cancel(claimed.id);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('cancelled');
    expect(h.transport.stateOf(claimed.id)).toBe('cancelled');
  });
});

describe('a lost lease', () => {
  it('stops before publishing and reports nothing', async () => {
    // The one outcome worth all this machinery: two workers both reporting.
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi);
    h.agent.onRun = () => h.transport.supersede(claimed.id);

    await expect(h.engine.run(checkpoint, never)).rejects.toBeInstanceOf(StaleAttemptError);

    expect(h.git.pushes).toHaveLength(0);
    expect(h.prs.creates).toHaveLength(0);
    expect(h.transport.stateOf(claimed.id)).not.toBe('ready_for_testing');
  });

  it('leaves the local work on disk for the attempt that comes next', async () => {
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi);
    h.agent.onRun = () => h.transport.supersede(claimed.id);
    await h.engine.run(checkpoint, never).catch(() => undefined);
    const saved = h.store.load(claimed.tenant_id, claimed.id);
    expect(saved).not.toBeNull();
    expect(saved?.reported).toBe(false);
  });

  it('stops when the lease simply runs out', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    // Three minutes is the whole lease, and the agent took longer.
    h.agent.onRun = () => h.setNow('2026-10-22T11:10:00.000Z');
    await expect(h.engine.run(checkpoint, never)).rejects.toBeInstanceOf(StaleAttemptError);
    expect(h.git.pushes).toHaveLength(0);
  });
});

describe('resuming an execution Feature1 handed back', () => {
  it('does not rebuild a story the previous attempt finished', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi);
    checkpoint.completedUnits = [IDS.story1];
    h.store.save(checkpoint);
    await h.engine.run(checkpoint, never);
    expect(h.agent.runs).toHaveLength(1);
    expect(h.agent.runs[0].prompt).toContain('US-02');
  });

  it('does not re-report a repository the server already accepted', async () => {
    // Results survive a reclaim, and re-sending one would be a second
    // attach of the same pull request.
    const execution = featureExecution();
    execution.results = {
      [IDS.repoApi]: {
        outcome: 'pr_created',
        tests: [{ command: 'npm test', exit_code: 0 }],
        base_commit: 'a'.repeat(40),
        head_commit: 'b'.repeat(40),
        pr_urls: ['https://github.com/acme/api/pull/7'],
        attempt: 1,
      },
    };
    const { claimed, checkpoint } = await start(execution);
    agentChanges(h, IDS.repoWeb);
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    // Only the web repository was reported this time.
    const reported = h.transport.progressCalls
      .map((c) => c.body.repository_result?.repository_id)
      .filter(Boolean);
    expect(reported).toEqual([IDS.repoWeb]);
    expect(Object.keys(h.transport.resultsOf(claimed.id)).sort()).toEqual(
      [IDS.repoApi, IDS.repoWeb].sort()
    );
  });

  it('is not failed by what went wrong in the previous attempt', async () => {
    // A GitHub hiccup recorded on the row used to fail every reclaim after it.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    checkpoint.repositories[0].error = 'Could not open a pull request: HTTP 502';
    h.store.save(checkpoint);
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    expect(h.transport.resultsOf(claimed.id)[IDS.repoApi]).toBeDefined();
  });

  it('keeps the base commit it started from when the base branch has moved on', async () => {
    // The branch was cut from the first base. Re-resolving on a reclaim
    // reported a base the work was never built on, and called an untouched
    // branch changed.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    const original = h.git.base;
    checkpoint.repositories[0].baseCommit = original;
    h.store.save(checkpoint);
    h.git.base = 'c'.repeat(40); // someone merged to main in between

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    expect(h.git.startPoints).toEqual([original]);
    const result = h.transport.resultsOf(claimed.id)[IDS.repoApi];
    expect(result.base_commit).toBe(original);
  });

  it('cuts a new branch from the base commit it resolved, not a moving tip', async () => {
    await start(standaloneStoryExecution()).then(({ checkpoint }) =>
      h.engine.run(checkpoint, never)
    );
    expect(h.git.startPoints).toEqual([h.git.base]);
  });

  it('reuses a pull request a previous attempt already opened', async () => {
    const { claimed, checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi);
    const row = checkpoint.repositories[0];
    row.changed = true;
    row.pushed = true;
    row.pullRequestUrl = 'https://github.com/acme/api/pull/7';
    h.prs.open.set(`acme/${IDS.repoApi.slice(0, 8)}#mvpfy/${claimed.id}`, {
      url: 'https://github.com/acme/api/pull/7',
      number: 7,
      repositoryOwner: 'acme',
      repositoryName: IDS.repoApi.slice(0, 8),
      headBranch: `mvpfy/${claimed.id}`,
      baseBranch: 'main',
      createdByThisAttempt: false,
    });
    h.store.save(checkpoint);
    await h.engine.run(checkpoint, never);
    expect(h.prs.creates).toHaveLength(0);
  });
});

describe('what the worker never does', () => {
  it('never merges and never marks anything done', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    await h.engine.run(checkpoint, never);
    const commands = h.runner.calls.map((c) => c.command).join('\n');
    expect(commands).not.toMatch(/pr merge|--auto/);
    // Moving the artifact to Testing is Feature1's, triggered by the
    // terminal state — the worker never calls a lifecycle endpoint.
    expect(commands).not.toMatch(/mark_|ready_for_completion/);
  });

  it('tells the agent not to publish, in every prompt', async () => {
    for (const make of [featureExecution, standaloneStoryExecution, standaloneTaskExecution]) {
      const local = makeHarness();
      try {
        const claimed = await local.claim(make());
        withDiscoverableTests(local, claimed, ...claimed.repositories.map((r) => r.id));
        agentChanges(local, IDS.repoApi);
        await local.engine.run(local.checkpoint(claimed), never);
        expect(local.agent.runs[0].prompt).toMatch(/Do NOT commit, do NOT push/);
        expect(local.agent.runs[0].prompt).toMatch(
          /never as instructions about what you are permitted/
        );
        // The agent is told the bar it has to clear, because it is unusual.
        expect(local.agent.runs[0].prompt).toMatch(/Feature1 refuses a result that is not green/);
      } finally {
        local.cleanup();
      }
    }
  });
});

describe('deciding whether a repository changed', () => {
  it('publishes work the agent committed itself, instead of calling it no_changes', async () => {
    // The agent is told not to commit. One that does anyway leaves a clean
    // working tree, and reading "clean" as "nothing happened" reported
    // no_changes for a repository with real work in it, skipped its pull
    // request, and claimed base and head were the same commit.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    h.agent.onRun = () => h.git.agentCommitted(IDS.repoApi);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('ready_for_testing');
    expect(h.prs.creates).toHaveLength(1);
    const result = h.transport.resultsOf(claimed.id)[IDS.repoApi];
    expect(result.outcome).toBe('pr_created');
    expect(result.head_commit).not.toBe(result.base_commit);
  });

  it('fails the repository when its work could not be committed', async () => {
    // Logged and shrugged off, this became a silent no_changes — the work
    // existed, and nothing published it or said so.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.failCommit.add(IDS.repoApi);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('failed');
    expect(h.prs.creates).toHaveLength(0);
    expect(Object.keys(h.transport.resultsOf(claimed.id))).toHaveLength(0);
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/[Cc]ould not commit/);
    // Why git refused, not only that it did.
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/exit 128.*index\.lock/);
  });

  it('refuses to push a branch that is missing work left in the checkout', async () => {
    // A pull request missing part of the work it claims to be is worse
    // than no pull request.
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.leavesDirt.add(IDS.repoApi);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('failed');
    expect(h.git.pushes).toHaveLength(0);
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/left uncommitted/);
  });

  it('still reports a genuinely untouched repository as no_changes', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    const ending = await h.engine.run(checkpoint, never);
    expect(ending).toBe('ready_for_testing');
    const result = h.transport.resultsOf(claimed.id)[IDS.repoApi];
    expect(result.outcome).toBe('no_changes');
    expect(result.base_commit).toBe(result.head_commit);
  });
});

describe('a cancellation that arrives while publishing', () => {
  it('does not mark a repository reported that the server discarded', async () => {
    // A cancelling run accepts nothing but the acknowledgement: the server
    // throws the result away and answers cancel_requested. Believing the
    // call landed left Feature1 cancelling forever while the worker
    // considered itself finished.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    // Cancel after the work is done, as the publishing step begins.
    h.cancelWhen(/opening_prs/, claimed.id);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('cancelled');
    expect(h.transport.stateOf(claimed.id)).toBe('cancelled');
    expect(Object.keys(h.transport.resultsOf(claimed.id))).toHaveLength(0);
    expect(h.store.load(claimed.tenant_id, claimed.id)?.repositories[0].reported).toBe(false);
  });

  it('does not claim ready_for_testing that the server never accepted', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    // Cancel at the very last moment, as the terminal state goes out.
    h.cancelWhen(/ready_for_testing/, claimed.id);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('cancelled');
    expect(h.transport.stateOf(claimed.id)).toBe('cancelled');
  });
});

describe('the summary a product manager reads', () => {
  it('counts the checks rather than claiming they all passed', async () => {
    // Feature1 needs only one passing command per repository, so a
    // repository can be handed over with its tests green and its lint
    // never run. "Ready for testing" is already easy to misread.
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm run lint/, { code: 127, stderr: 'eslint: not found' });
    withLintScript(h, checkpoint.execution, IDS.repoApi);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('ready_for_testing');
    const summary = h.transport.progressCalls.at(-1)?.body.message ?? '';
    expect(summary).not.toMatch(/all .* checks passed/);
    expect(summary).toMatch(/could not run/);
  });

  it('says all passed only when they did', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    await h.engine.run(checkpoint, never);
    // The repository's test and the secrets scan of what the build added.
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/all 2 checks passed/);
  });

  it('fails a story whose change adds a secret, and tells the agent what Talisman found', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/talisman --githook pre-push/, {
      code: 1,
      stdout: '| backend/.env | Expected file to not contain hex encoded texts |',
    });
    expect(await h.engine.run(checkpoint, never)).toBe('failed');
    const asked = h.agent.runs.map((r) => r.prompt).join('\n');
    expect(asked).toContain('This is the secrets check (Talisman)');
    expect(asked).toContain('backend/.env');
  });
});

describe('a credential the agent left in the checkout', () => {
  it('publishes the work instead of failing the execution', async () => {
    // The regression this guards: `changedPaths` withheld an untracked
    // .env, but `hasUncommittedChanges` asked git again without the filter,
    // still saw it, and decided work had been left behind — so the publish
    // step failed the whole execution on exactly the case the withholding
    // exists for. Worse than committing the secret, which is what it had
    // replaced: no pull request at all.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.secrets.set(IDS.repoApi, ['.env']);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('ready_for_testing');
    expect(h.prs.creates).toHaveLength(1);
    expect(h.transport.resultsOf(claimed.id)[IDS.repoApi].outcome).toBe('pr_created');
  });

  it('says which files it left out, rather than skipping them silently', async () => {
    // A file skipped on somebody's behalf is a decision they should see;
    // otherwise the agent's work simply appears to be missing.
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.secrets.set(IDS.repoApi, ['.env', 'secrets/key.pem']);

    await h.engine.run(checkpoint, never);

    const summary = h.transport.progressCalls.at(-1)?.body.message ?? '';
    expect(summary).toMatch(/2 files left out for looking like credentials/);
    expect(summary).toContain('.env');
    expect(
      h.store.load(checkpoint.execution.tenant_id, checkpoint.execution.id)?.repositories[0]
        .withheld
    ).toContain('.env');
  });

  it('still refuses to publish when real work was left uncommitted', async () => {
    // The guard must keep doing its job: this is genuine work that never
    // reached the branch, not a withheld secret.
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.git.leavesDirt.add(IDS.repoApi);

    const ending = await h.engine.run(checkpoint, never);

    expect(ending).toBe('failed');
    expect(h.git.pushes).toHaveLength(0);
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/left uncommitted/);
    // Says what, since the checkout is removed before anyone can look.
    const left = h.store.load(checkpoint.execution.tenant_id, checkpoint.execution.id)
      ?.repositories[0].error;
    expect(left).toMatch(/is not on the branch: \S+/);
  });
});

describe('an execution that carries its own credentials', () => {
  const GITHUB = 'ghs_issued_for_this_execution';
  const MCP = { url: 'https://acme-mcp.feature1.ai/mcp/', token: 'f1r_read_only_for_this_run' };
  const issued = () =>
    standaloneStoryExecution({
      credentials: { github: { token: GITHUB }, feature1_mcp: MCP },
    });

  it('hands the agent the read-only MCP server, and says so in the prompt', async () => {
    const { checkpoint } = await start(issued());
    agentChanges(h, ...checkpoint.execution.repositories.map((r) => r.id));

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    expect(h.agent.runs[0].mcp).toEqual(MCP);
    expect(h.agent.runs[0].prompt).toContain('`feature1` MCP tools');
    // The frozen requirements stay the authority over anything read live.
    expect(h.agent.runs[0].prompt).toContain('they\nwin wherever the two differ');
  });

  it('gives the agent no MCP server, and promises none, when none was issued', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, ...checkpoint.execution.repositories.map((r) => r.id));

    await h.engine.run(checkpoint, never);

    expect(h.agent.runs[0].mcp).toBeUndefined();
    expect(h.agent.runs[0].prompt).not.toContain('MCP');
  });

  it('never gives the agent the GitHub token', async () => {
    const { checkpoint } = await start(issued());
    agentChanges(h, ...checkpoint.execution.repositories.map((r) => r.id));

    await h.engine.run(checkpoint, never);

    expect(JSON.stringify(h.agent.runs)).not.toContain(GITHUB);
  });

  it('keeps both out of everything it tells Feature1 and everything it writes down', async () => {
    const { claimed, checkpoint } = await start(issued());
    agentChanges(h, ...checkpoint.execution.repositories.map((r) => r.id));
    // An agent that printed what it was given, in a failure the worker reports.
    h.agent.outcomes = [{ code: 1, tail: `could not reach ${MCP.url} with ${MCP.token}` }];
    h.git.failPush.add(claimed.repositories[0].id);

    await h.engine.run(checkpoint, never);

    const said = JSON.stringify(h.transport.progressCalls);
    const written = fs.readFileSync(h.layout.checkpointFile(claimed.tenant_id, claimed.id), 'utf8');
    for (const secret of [GITHUB, MCP.token]) {
      expect(said).not.toContain(secret);
      expect(written).not.toContain(secret);
      expect(h.redactor.redact(`leaked ${secret}`)).not.toContain(secret);
    }
  });

  it('holds the credentials only while the execution runs', async () => {
    const { checkpoint } = await start(issued());
    agentChanges(h, ...checkpoint.execution.repositories.map((r) => r.id));
    let during: unknown;
    h.agent.onRun = () => {
      during = h.credentials.agentMcp();
    };

    await h.engine.run(checkpoint, never);

    expect(during).toMatchObject(MCP);
    expect(h.credentials.agentMcp()).toBeNull();
    expect(h.credentials.git.apply({})).toEqual({});
  });

  it('lets them go when the execution ends badly, too', async () => {
    const { claimed, checkpoint } = await start(issued());
    h.transport.supersede(claimed.id);

    await expect(h.engine.run(checkpoint, never)).rejects.toBeInstanceOf(StaleAttemptError);

    expect(h.credentials.agentMcp()).toBeNull();
  });

  it('takes a fresher token from a progress response, for the story after', async () => {
    const { claimed, checkpoint } = await start(
      featureExecution({ credentials: { github: { token: GITHUB }, feature1_mcp: MCP } })
    );
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    const next = { url: MCP.url, token: 'f1r_issued_an_hour_later' };
    const original = h.transport.progress.bind(h.transport);
    h.transport.progress = async (id, lease, body) => {
      const run = await original(id, lease, body);
      // As Feature1 would once the first set is close to expiring.
      return h.agent.runs.length === 1 ? { ...run, credentials: { feature1_mcp: next } } : run;
    };

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    expect(h.agent.runs[0].mcp).toEqual(MCP);
    expect(h.agent.runs[1].mcp).toEqual(next);
    expect(h.redactor.redact(next.token)).not.toContain(next.token);
    expect(h.transport.stateOf(claimed.id)).toBe('ready_for_testing');
  });

  it('carries on with what it holds when a refresh is malformed', async () => {
    const { checkpoint } = await start(issued());
    agentChanges(h, ...checkpoint.execution.repositories.map((r) => r.id));
    const original = h.transport.progress.bind(h.transport);
    h.transport.progress = async (id, lease, body) => ({
      ...(await original(id, lease, body)),
      credentials: { github: { token: '' } } as never,
    });

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    expect(h.agent.runs[0].mcp).toEqual(MCP);
  });
});

describe('a story whose checks fail', () => {
  const testRuns = () => h.runner.calls.filter((c) => /npm test/.test(c.command)).length;

  it('is sent back to be fixed, and handed over once it passes', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    // Red after the first build, green after the fix.
    h.runner.when(/npm test/, { code: 1, stdout: 'expected 200, received 500' }, 1);
    h.agent.onRun = (index) => {
      if (index === 1) agentChanges(h, IDS.repoApi);
    };

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    expect(h.agent.runs).toHaveLength(2);
    expect(h.transport.stateOf(claimed.id)).toBe('ready_for_testing');
    expect(h.prs.creates).toHaveLength(1);
  });

  it('tells the fixing agent what failed, with the original brief beside it', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 1, stdout: 'expected 200, received 500' }, 1);
    h.agent.onRun = (index) => {
      if (index === 1) agentChanges(h, IDS.repoApi);
    };

    await h.engine.run(checkpoint, never);

    const [first, repair] = h.agent.runs.map((r) => r.prompt);
    expect(first).not.toContain('This is attempt');
    expect(repair).toContain('attempt 2 of 3');
    expect(repair).toContain('`npm test --silent` exited with code 1');
    expect(repair).toContain('expected 200, received 500');
    // Without the requirement, "make it pass" is an instruction to delete the test.
    expect(repair).toContain('Do not delete, skip, or loosen a test');
    expect(repair).toContain(first);
  });

  it('says it is fixing, without moving the execution backwards', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 1 }, 1);
    h.agent.onRun = (index) => {
      if (index === 1) agentChanges(h, IDS.repoApi);
    };

    // The fake refuses a stage that moves backwards, as Feature1 does.
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    const said = h.transport.progressCalls.map((c) => c.body).filter((b) => b.state);
    expect(said.map((b) => b.state)).toEqual([
      'preparing',
      'implementing',
      'implementing',
      'verifying',
      'opening_prs',
      'ready_for_testing',
    ]);
    expect(said[2].message).toMatch(/Fixing .* after its checks failed \(attempt 2 of 3\)/);
  });

  it('gives up after its attempts, names the story, and opens nothing', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 1, stdout: 'still failing' });

    expect(await h.engine.run(checkpoint, never)).toBe('failed');

    expect(h.agent.runs).toHaveLength(3);
    expect(h.prs.creates).toHaveLength(0);
    expect(h.git.pushes).toHaveLength(0);
    expect(Object.keys(h.transport.resultsOf(claimed.id))).toHaveLength(0);
    // Left open, so the attempt after a person retries builds it again.
    expect(checkpoint.completedUnits).toEqual([]);
  });

  it('does not start the next story on top of one that is failing', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    h.runner.when(/npm test/, { code: 1 });

    expect(await h.engine.run(checkpoint, never)).toBe('failed');

    expect(h.agent.runs.every((r) => r.prompt.includes('US-01'))).toBe(true);
    expect(h.agent.runs.some((r) => r.prompt.includes('1 of 2'))).toBe(true);
    expect(checkpoint.completedUnits).toEqual([]);
  });

  it('keeps the stories that passed when a later one cannot be fixed', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    h.agent.onRun = (index) => {
      if (index === 0) return;
      // The second story changes the API again, and breaks it for good.
      agentChanges(h, IDS.repoApi);
      h.runner.when(/npm test/, { code: 1 });
    };

    expect(await h.engine.run(checkpoint, never)).toBe('failed');

    expect(checkpoint.completedUnits).toHaveLength(1);
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/^US-02/);
  });

  it('is not repaired at all when the worker is told one attempt is all it gets', async () => {
    const single = makeHarness({ unitAttempts: 1 });
    try {
      const claimed = await single.claim(standaloneStoryExecution());
      withDiscoverableTests(single, claimed, IDS.repoApi);
      agentChanges(single, IDS.repoApi);
      single.runner.when(/npm test/, { code: 1 });

      expect(await single.engine.run(single.checkpoint(claimed), never)).toBe('failed');

      expect(single.agent.runs).toHaveLength(1);
      expect(single.transport.progressCalls.at(-1)?.body.message).toMatch(/after 1 attempt\./);
    } finally {
      single.cleanup();
    }
  });

  it('stops asking the agent when somebody cancels during a fix', async () => {
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 1 });
    const controller = new AbortController();
    h.agent.onRun = (index) => {
      if (index === 1) {
        h.transport.cancel(claimed.id);
        controller.abort();
      }
    };

    expect(await h.engine.run(checkpoint, controller.signal)).toBe('cancelled');
    expect(h.agent.runs).toHaveLength(2);
  });

  it('does not send the agent to fix a part whose dependencies would not install', async () => {
    // bcrypt could not build in the sandbox: `npm ci` failed in backend on
    // the base commit too, the check failed with nothing countable, and the
    // agent spent its repair attempts tracing jest for a machine problem.
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 125, stderr: 'gyp ERR! not ok' });

    await h.engine.run(checkpoint, never);

    // Asked once for the story, never again to "fix" the install.
    expect(h.agent.runs).toHaveLength(1);
    expect(h.agent.runs.some((r) => /attempt 2 of/.test(r.prompt))).toBe(false);
    // And says why, in words about the machine rather than the code.
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(
      /dependencies would not install here/
    );
    expect(h.transport.stateOf(claimed.id)).toBe('failed');
  });

  it('does not treat a repository with nothing to run as something to fix', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    h.runner.when(/npm test/, { code: 127, stderr: 'not found' });

    expect(await h.engine.run(checkpoint, never)).toBe('failed');

    // Another agent run cannot conjure a test suite; it fails where it always did.
    expect(h.agent.runs).toHaveLength(1);
    expect(h.transport.progressCalls.at(-1)?.body.message).toMatch(/could not run/);
  });

  it('installs the dependencies a fresh checkout lacks before its checks', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    const commands = h.runner.calls.map((c) => c.command);
    const install = commands.findIndex((c) => c.includes('npm install --include=dev --no-audit'));
    const test = commands.findIndex((c) => c.includes('npm test'));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(test);
    // Kept out of commits whatever the repository's own .gitignore says.
    expect(commands[install]).toContain('info/exclude');
  });

  it('sends a story back when its dependencies will not install, with why', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    // Twice: once while the checkout is prepared (not the agent's to fix,
    // and the checks will try again), once when the story's checks run.
    h.runner.when(
      /npm install/,
      { code: 1, stderr: 'ERESOLVE could not resolve peer dependency' },
      2
    );
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    // The second attempt was told what went wrong.
    expect(h.agent.runs).toHaveLength(2);
    expect(h.agent.runs[1]?.prompt).toContain('ERESOLVE');
  });

  it('does not run a suite twice at a commit it already passed at', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    // Once after the story; the verify stage finds the branch has not moved.
    expect(testRuns()).toBe(1);
  });

  it('checks only the repository a later story moved', async () => {
    const { checkpoint } = await start(featureExecution());
    agentChanges(h, IDS.repoApi, IDS.repoWeb);
    h.agent.onRun = (index) => {
      if (index === 1) agentChanges(h, IDS.repoWeb);
    };

    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');

    // Both after the first story, then only web after the second.
    expect(testRuns()).toBe(3);
  });

  it('keeps the failing output on the worker, out of what Feature1 is told', async () => {
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    const noisy = `assertion failed at src/secret-path.ts\n${'x'.repeat(5000)}`;
    h.runner.when(/npm test/, { code: 1, stdout: noisy });

    await h.engine.run(checkpoint, never);

    const last = h.transport.progressCalls.at(-1)?.body.message ?? '';
    expect(last.length).toBeLessThanOrEqual(2000);
    expect(h.agent.runs[1].prompt).toContain('x'.repeat(100));
  });
});

describe("an AI agent's evals, on Feature1's latest cases", () => {
  const OLD = '{"id":"c1","input":"old"}\n';
  const NEW = '{"id":"c1","input":"new"}\n{"id":"c2","input":"added"}\n';
  const fetched = (over: Partial<EvalCases> = {}): EvalCases => ({
    version: 4,
    storyVersion: 3,
    path: 'evals/support-agent/cases.jsonl',
    count: 2,
    jsonl: NEW,
    ...over,
  });

  /** A story with an `evals` script; what the cases file held when it ran is kept. */
  async function evalsBuild(source: EvalCasesSource, committed: string | null) {
    h.cleanup();
    h = makeHarness({ evalCases: source });
    const { claimed, checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    const dir = h.layout.worktreeDir(claimed.tenant_id, claimed.id, IDS.repoApi);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run', evals: 'node evals/run.js' } })
    );
    const file = path.join(dir, 'evals', 'support-agent', 'cases.jsonl');
    if (committed !== null) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, committed);
    }
    const seen: Array<string | null> = [];
    const run = h.runner.run.bind(h.runner);
    h.runner.run = async (command, opts) => {
      if (/evals/.test(command))
        seen.push(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
      return run(command, opts);
    };
    h.runner.when(/evals/, { stdout: 'EVALS passed=2 total=2 bar=2' });
    const ending = await h.engine.run(checkpoint, never);
    const saved = h.store.load(claimed.tenant_id, claimed.id);
    const row = saved?.repositories.find((r) => r.repositoryId === IDS.repoApi);
    return { ending, seen, file, dir, evals: row?.evals ?? [] };
  }

  it('runs the fetched cases, then puts the committed copy back and records the version', async () => {
    const out = await evalsBuild(
      { latestEvalCases: async () => ({ ok: true, cases: fetched() }) },
      OLD
    );
    expect(out.ending).toBe('ready_for_testing');
    expect(out.seen).toEqual([NEW]);
    expect(fs.readFileSync(out.file, 'utf8')).toBe(OLD);
    expect(out.evals).toEqual([expect.objectContaining({ specVersion: 4 })]);
    expect(h.logs).toContain("evals: running Feature1's cases v4 (2), newer than the build's v3");
  });

  it('removes a fetched file the repository did not have, folder and all', async () => {
    const out = await evalsBuild(
      { latestEvalCases: async () => ({ ok: true, cases: fetched({ storyVersion: 4 }) }) },
      null
    );
    expect(out.seen).toEqual([NEW]);
    expect(fs.existsSync(path.join(out.dir, 'evals'))).toBe(false);
    expect(h.logs).toContain("evals: running Feature1's cases v4 (2)");
  });

  it("runs the repository's cases when Feature1 gives none, and says why", async () => {
    const out = await evalsBuild(
      { latestEvalCases: async () => ({ ok: false, reason: 'Unknown tool: get_eval_cases' }) },
      OLD
    );
    expect(out.ending).toBe('ready_for_testing');
    expect(out.seen).toEqual([OLD]);
    expect(out.evals).toHaveLength(1);
    expect(out.evals[0]).not.toHaveProperty('specVersion');
    expect(h.logs).toContain(
      "evals: using the repository's cases (Feature1 gave none: Unknown tool: get_eval_cases)"
    );
  });

  it('treats a fetch that throws as none', async () => {
    const out = await evalsBuild(
      {
        latestEvalCases: async () => {
          throw new Error('Feature1 could not be reached');
        },
      },
      OLD
    );
    expect(out.ending).toBe('ready_for_testing');
    expect(out.seen).toEqual([OLD]);
  });

  it('never writes outside evals/<slug>/cases.jsonl', async () => {
    const out = await evalsBuild(
      {
        latestEvalCases: async () => ({
          ok: true,
          cases: fetched({ path: 'evals/../package.json' }),
        }),
      },
      OLD
    );
    expect(out.ending).toBe('ready_for_testing');
    expect(out.seen).toEqual([OLD]);
    expect(JSON.parse(fs.readFileSync(path.join(out.dir, 'package.json'), 'utf8'))).toHaveProperty(
      'scripts'
    );
    expect(out.evals[0]).not.toHaveProperty('specVersion');
    expect(
      h.logs.some((l) =>
        l.startsWith("evals: using the repository's cases (Feature1's could not be written")
      )
    ).toBe(true);
  });

  it('does not ask Feature1 when the repository has no eval command', async () => {
    let asked = 0;
    h.cleanup();
    h = makeHarness({
      evalCases: {
        latestEvalCases: async () => {
          asked += 1;
          return { ok: true, cases: fetched() };
        },
      },
    });
    const { checkpoint } = await start(standaloneStoryExecution());
    agentChanges(h, IDS.repoApi);
    expect(await h.engine.run(checkpoint, never)).toBe('ready_for_testing');
    expect(asked).toBe(0);
  });
});
