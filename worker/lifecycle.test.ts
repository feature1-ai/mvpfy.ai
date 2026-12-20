import { describe, expect, it } from 'vitest';
import { Feature1Lifecycle, criterionTitle, evidenceComment, trackedCodes } from './lifecycle';
import type { ToolResult } from './feature1Mcp';

/** An MCP that records calls and answers from a script, failing where told. */
function fakeMcp(fails: Record<string, string> = {}) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
      calls.push({ name, args });
      const key = `${name}:${String(args.session_id ?? '')}`;
      if (fails[key] ?? fails[name]) throw new Error(fails[key] ?? fails[name]);
      if (name === 'get_story_change_context')
        return { text: '', structured: { revision: 'rev-1' } };
      return { text: 'ok', structured: null };
    },
  };
}

const names = (mcp: ReturnType<typeof fakeMcp>) => mcp.calls.map((c) => c.name);

describe('which work items Feature1 tracks criterion by criterion', () => {
  it('keeps stories and bugs, once each, and leaves tasks and features out', () => {
    expect(
      trackedCodes(['FEA-US-597', 'FEA-BUG-9', 'FEA-T-3', 'FEA-F-205', null, 'FEA-US-597'])
    ).toEqual(['FEA-US-597', 'FEA-BUG-9']);
  });
});

describe('starting a build', () => {
  it('starts every criterion of every story before anything is built', async () => {
    const mcp = fakeMcp();
    const out = await new Feature1Lifecycle(mcp).start(['FEA-US-1', 'FEA-US-2']);
    expect(out).toEqual({ ok: true, started: ['FEA-US-1', 'FEA-US-2'], skipped: [] });
    expect(mcp.calls).toEqual([
      { name: 'mark_all_acs_in_progress', args: { session_id: 'FEA-US-1' } },
      { name: 'mark_all_acs_in_progress', args: { session_id: 'FEA-US-2' } },
    ]);
  });

  it('leaves out a story Feature1 refuses, with its reason, and starts the rest', async () => {
    const mcp = fakeMcp({
      'mark_all_acs_in_progress:FEA-US-2':
        'Bulk AC lifecycle update failed: This story needs a design before work starts.',
    });
    const out = await new Feature1Lifecycle(mcp).start(['FEA-US-1', 'FEA-US-2', 'FEA-US-3']);
    expect(out).toEqual({
      ok: true,
      started: ['FEA-US-1', 'FEA-US-3'],
      skipped: [{ code: 'FEA-US-2', reason: 'This story needs a design before work starts.' }],
    });
    expect(mcp.calls.map((c) => c.args.session_id)).toEqual(['FEA-US-1', 'FEA-US-2', 'FEA-US-3']);
  });

  it('stops with Feature1’s own reason when no story can be started', async () => {
    const mcp = fakeMcp({
      'mark_all_acs_in_progress:FEA-US-2':
        'Bulk AC lifecycle update failed: This story needs a design before work starts.',
    });
    const out = await new Feature1Lifecycle(mcp).start(['FEA-US-2']);
    expect(out).toEqual({
      ok: false,
      reason:
        'FEA-US-2 could not be started in Feature1: This story needs a design before work starts.',
    });
  });
});

describe('handing a build over', () => {
  it('attaches every pull request to every story', async () => {
    const mcp = fakeMcp();
    await new Feature1Lifecycle(mcp).attach(
      ['FEA-US-1'],
      ['https://github.com/o/a/pull/1', 'https://github.com/o/b/pull/2']
    );
    expect(mcp.calls).toEqual([
      {
        name: 'attach_pr',
        args: { session_id: 'FEA-US-1', pr_url: 'https://github.com/o/a/pull/1' },
      },
      {
        name: 'attach_pr',
        args: { session_id: 'FEA-US-1', pr_url: 'https://github.com/o/b/pull/2' },
      },
    ]);
  });

  it('marks the criteria done with the verified commit as evidence, and never marks it ready for testing', async () => {
    const mcp = fakeMcp();
    await new Feature1Lifecycle(mcp).finish(['FEA-US-1'], 'build 1234abcd', [
      {
        name: 'mvpfy-aiagent',
        headCommit: 'a'.repeat(40),
        tests: ['npm test in frontend'],
        pullRequests: ['https://github.com/o/a/pull/1'],
        outcome: 'pr_created',
      },
    ]);
    expect(names(mcp)).toEqual([
      'mark_all_acs_implementation_done',
      'get_story_change_context',
      'add_user_story_comment',
    ]);
    expect(names(mcp)).not.toContain('mark_ready_for_testing');
    const comment = mcp.calls.at(-1)?.args;
    expect(comment?.expected_revision).toBe('rev-1');
    expect(String(comment?.reason)).toMatch(
      /mvpfy-aiagent at aaaaaaaaaaaa:\n- passed: npm test in frontend/
    );
    expect(String(comment?.reason)).toMatch(/ready for its reviewer/);
  });

  it('says what stopped a build and what to do next', async () => {
    const mcp = fakeMcp();
    await new Feature1Lifecycle(mcp).stopped(
      ['FEA-US-1'],
      'build 1234abcd',
      'a check failed',
      'fix it and run it again'
    );
    expect(mcp.calls.at(-1)).toEqual({
      name: 'add_user_story_comment',
      args: {
        session_id: 'FEA-US-1',
        expected_revision: 'rev-1',
        reason:
          'mvpfy runner · build 1234abcd stopped.\n\nWhy: a check failed\n\nNext: fix it and run it again',
      },
    });
  });

  it('does not let a failed write stop the rest of the hand-over', async () => {
    const mcp = fakeMcp({ mark_all_acs_implementation_done: 'Feature1 could not be reached' });
    const lines: string[] = [];
    await new Feature1Lifecycle(mcp, (l) => lines.push(l)).finish(['FEA-US-1'], 'b', []);
    expect(names(mcp)).toContain('add_user_story_comment');
    expect(lines.join('\n')).toMatch(
      /could not mark the criteria done: Feature1 could not be reached/
    );
  });
});

describe('sending a fixed item back to its reviewer', () => {
  it('asks Feature1 for review again, and says so', async () => {
    const mcp = fakeMcp();
    const lines: string[] = [];
    expect(await new Feature1Lifecycle(mcp, (l) => lines.push(l)).reviewAgain('FEA-BUG-84')).toBe(
      true
    );
    expect(mcp.calls).toEqual([{ name: 'request_review', args: { session_id: 'FEA-BUG-84' } }]);
    expect(lines).toEqual(['FEA-BUG-84: sent back to its reviewer']);
  });

  it('is not a failure when the item was not waiting on requested changes', async () => {
    const mcp = fakeMcp({
      request_review: 'Only a story with requested changes can be sent back for review.',
    });
    expect(await new Feature1Lifecycle(mcp).reviewAgain('FEA-BUG-84')).toBe(false);
  });

  it('lets any other failure through', async () => {
    const mcp = fakeMcp({ request_review: 'Feature1 could not be reached' });
    await expect(new Feature1Lifecycle(mcp).reviewAgain('FEA-BUG-84')).rejects.toThrow(
      /could not be reached/
    );
  });
});

describe('the evidence comment', () => {
  it('names an unchanged repository as unchanged', () => {
    expect(
      evidenceComment('build x', [
        {
          name: 'mvpfy-cloud',
          headCommit: 'b'.repeat(40),
          tests: ['git rev-parse HEAD'],
          pullRequests: [],
          outcome: 'no_changes',
        },
      ])
    ).toMatch(/mvpfy-cloud: unchanged \(bbbbbbbbbbbb\)\./);
  });
});

describe('a criterion on the build log', () => {
  it('is its title when it has one, else the start of its text, on one line', () => {
    expect(criterionTitle({ title: 'Display a genuine zero', description: 'Given…' })).toBe(
      'Display a genuine zero'
    );
    expect(criterionTitle({ acceptanceCriteria: 'Given a\nstory,  when listed' })).toBe(
      'Given a story, when listed'
    );
    expect(criterionTitle('x'.repeat(200))).toHaveLength(140);
    expect(criterionTitle({})).toBe('');
  });
});

describe('reporting the evals the runner ran', () => {
  const run = {
    repository: 'agent-app',
    output: 'npm output\nEVALS passed=21 total=24 bar=22\nFAILED c7: asked twice',
    commit: 'abc123',
    pullRequestUrl: 'https://github.com/o/r/pull/9',
  };

  it('reports the score to every story, with the commit and the pull request', async () => {
    const mcp = fakeMcp();
    const log: string[] = [];
    await new Feature1Lifecycle(mcp, (l) => log.push(l)).reportEvals(['FEA-US-881'], [run]);
    expect(mcp.calls).toEqual([
      {
        name: 'report_eval_run',
        args: {
          session_id: 'FEA-US-881',
          raw: 'EVALS passed=21 total=24 bar=22\nFAILED c7: asked twice',
          commit_sha: 'abc123',
          pull_request_url: 'https://github.com/o/r/pull/9',
        },
      },
    ]);
    expect(log).toEqual(['evals: 21 of 24 passed (bar 22) · reported to FEA-US-881']);
  });

  it('logs a refusal in one line and goes on', async () => {
    const mcp = fakeMcp({
      'report_eval_run:FEA-US-1': 'The eval run was not stored: This feature has no agent spec.',
    });
    const log: string[] = [];
    await new Feature1Lifecycle(mcp, (l) => log.push(l)).reportEvals(
      ['FEA-US-1', 'FEA-US-2'],
      [{ ...run, pullRequestUrl: null }]
    );
    expect(mcp.calls.map((c) => c.args.session_id)).toEqual(['FEA-US-1', 'FEA-US-2']);
    expect(mcp.calls[1]?.args).not.toHaveProperty('pull_request_url');
    expect(log).toEqual([
      'evals: not reported to FEA-US-1: The eval run was not stored: This feature has no agent spec.',
      'evals: 21 of 24 passed (bar 22) · reported to FEA-US-2',
    ]);
  });

  it('reports nothing for output it cannot read, and says why', async () => {
    const mcp = fakeMcp();
    const log: string[] = [];
    await new Feature1Lifecycle(mcp, (l) => log.push(l)).reportEvals(
      ['FEA-US-1'],
      [{ ...run, output: 'Error: no API key' }]
    );
    expect(names(mcp)).toEqual([]);
    expect(log).toEqual(['evals: not reported, no line starts with EVALS']);
  });

  it('reports the agent-spec version of the cases it ran', async () => {
    const mcp = fakeMcp();
    await new Feature1Lifecycle(mcp).reportEvals(['FEA-US-881'], [{ ...run, specVersion: 4 }]);
    expect(mcp.calls).toHaveLength(1);
    expect(mcp.calls[0]?.args).toMatchObject({ session_id: 'FEA-US-881', spec_version: 4 });
  });

  it('reports once more without the version when an older Feature1 refuses it', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const mcp = {
      async call(_name: string, args: Record<string, unknown>): Promise<ToolResult> {
        calls.push(args);
        if ('spec_version' in args) throw new Error('Unknown argument: spec_version');
        return { text: 'ok', structured: null };
      },
    };
    const log: string[] = [];
    await new Feature1Lifecycle(mcp, (l) => log.push(l)).reportEvals(
      ['FEA-US-881'],
      [{ ...run, specVersion: 4 }]
    );
    expect(calls.map((a) => a.spec_version)).toEqual([4, undefined]);
    expect(calls[1]).not.toHaveProperty('spec_version');
    expect(log).toEqual(['evals: 21 of 24 passed (bar 22) · reported to FEA-US-881']);
  });
});

describe("asking Feature1 for the feature's latest eval cases", () => {
  const cases = JSON.stringify({
    version: 4,
    storyVersion: 3,
    path: 'evals/support-agent/cases.jsonl',
    count: 1,
    bar: 1,
    jsonl: '{"id":"c1"}\n',
  });

  it('asks story by story, and the first answer wins', async () => {
    const calls: string[] = [];
    const mcp = {
      async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
        calls.push(`${name}:${String(args.session_id)}`);
        if (args.session_id === 'FEA-US-1') throw new Error('You may not work on this story');
        return { text: cases, structured: null };
      },
    };
    const got = await new Feature1Lifecycle(mcp).latestEvalCases([
      'FEA-US-1',
      'FEA-US-2',
      'FEA-US-3',
    ]);
    expect(got).toMatchObject({ ok: true, cases: { version: 4, storyVersion: 3, count: 1 } });
    expect(calls).toEqual(['get_eval_cases:FEA-US-1', 'get_eval_cases:FEA-US-2']);
  });

  it('gives a reason when Feature1 has no such tool, said once', async () => {
    const mcp = fakeMcp({ get_eval_cases: 'Unknown tool: get_eval_cases' });
    const got = await new Feature1Lifecycle(mcp).latestEvalCases(['FEA-US-1', 'FEA-US-2']);
    expect(got).toEqual({ ok: false, reason: 'Unknown tool: get_eval_cases' });
  });

  it('refuses an answer with a path outside evals/<slug>/cases.jsonl', async () => {
    const mcp = {
      async call(): Promise<ToolResult> {
        return { text: cases.replace('evals/support-agent', '../../etc'), structured: null };
      },
    };
    const got = await new Feature1Lifecycle(mcp).latestEvalCases(['FEA-US-1']);
    expect(got).toMatchObject({ ok: false });
    expect(got.ok ? '' : got.reason).toMatch(/is not evals\/<slug>\/cases\.jsonl/);
  });
});
