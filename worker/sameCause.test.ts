import { describe, expect, it } from 'vitest';
import { evidenceComment } from './lifecycle';
import { sameCauseBlock } from './prompt';
import { pullRequestBody } from './prs';
import { mergeSameCause, reportedSameCause } from './sameCause';

const snapshot = (code: string) => ({ type: 'story' as const, id: 'x', code, digest: 'd' });

describe('places with the same cause as a bug', () => {
  it('asks only a bug to look for the same cause and report what it leaves', () => {
    const block = sameCauseBlock(snapshot('FEA-BUG-93')).join('\n');
    expect(block).toMatch(/same cause elsewhere/);
    expect(block).toMatch(/SAME_CAUSE <file:line or screen> — /);
    expect(block).toMatch(/Do not fix places the criteria do not cover/);
    expect(sameCauseBlock(snapshot('FEA-US-12'))).toEqual([]);
    expect(sameCauseBlock(snapshot('FEA-F-3'))).toEqual([]);
  });

  it('reads what the agent reported, once each, as plain text', () => {
    const tail = [
      'Done. Summary of the fix.',
      'SAME_CAUSE backend/services/assistant/views/OutcomeResponseService.js:12 — Outcome chat offers "Log a bug" and cannot create it',
      '- SAME_CAUSE `Initiative chat` — offers story drafts it cannot save',
      'SAME_CAUSE backend/services/assistant/views/OutcomeResponseService.js:12 — Outcome chat offers "Log a bug" and cannot create it',
      'SAME_CAUSE x',
      'TEST_LINK_SETTING FOO=1',
    ].join('\n');
    expect(reportedSameCause(tail)).toEqual([
      'backend/services/assistant/views/OutcomeResponseService.js:12 — Outcome chat offers "Log a bug" and cannot create it',
      'Initiative chat — offers story drafts it cannot save',
    ]);
    expect(reportedSameCause('nothing to report')).toEqual([]);
    expect(mergeSameCause(['a place'], ['a place', 'another place'])).toEqual([
      'a place',
      'another place',
    ]);
  });

  it('shows them on the pull request and in the Feature1 comment, and nothing when there are none', () => {
    const base = {
      artifactCode: 'FEA-BUG-93',
      artifactTitle: 'Handover',
      executionId: 'e',
      requirementsRevision: 'r',
      acceptanceCriteria: [],
      verification: [],
    };
    const body = pullRequestBody({ ...base, sameCause: ['Outcome chat — offers Log a bug'] });
    expect(body).toContain('### Same cause, not fixed here');
    expect(body).toContain('- Outcome chat — offers Log a bug');
    expect(pullRequestBody(base)).not.toContain('Same cause');

    const comment = evidenceComment('build x', [], ['Outcome chat — offers Log a bug']);
    expect(comment).toContain('Same cause, not fixed here:');
    expect(comment).toContain('- Outcome chat — offers Log a bug');
    expect(evidenceComment('build x', [])).not.toContain('Same cause');
  });
});
