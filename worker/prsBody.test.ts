import { describe, expect, it } from 'vitest';
import { MANAGED_END, MANAGED_START, managedSection, mergeManagedBody, pullRequestBody } from './prs';

const summary = (n: number) =>
  pullRequestBody({
    artifactCode: 'FEA-US-621',
    artifactTitle: 'Review reruns in the original open pull request',
    executionId: `exec-${n}`,
    requirementsRevision: `rev-${n}`,
    acceptanceCriteria: [{ id: 'AC001', text: `criterion for build ${n}` }],
    verification: [{ name: 'npm test', outcome: 'passed' }],
  });

describe('the worker-owned part of a pull request description', () => {
  it('replaces only the marked section and keeps notes above and below it', () => {
    const current = `Reviewer note: **check the migration**\n\n${managedSection(summary(1))}\n\n- [ ] tried on staging\n`;
    const next = mergeManagedBody(current, summary(2));
    expect(next).toContain('Reviewer note: **check the migration**');
    expect(next).toContain('- [ ] tried on staging');
    expect(next).toContain('criterion for build 2');
    expect(next).not.toContain('criterion for build 1');
    expect(next.split(MANAGED_START)).toHaveLength(2);
    expect(next.split(MANAGED_END)).toHaveLength(2);
  });

  it('is the same after refreshing twice', () => {
    const once = mergeManagedBody(managedSection(summary(1)), summary(2));
    expect(mergeManagedBody(once, summary(2))).toBe(once);
  });

  it('takes over an older unmarked worker description without losing text around it', () => {
    const current = `Please look at the empty state first.\n\n${summary(1)}\nMerged after QA sign-off.\n`;
    const next = mergeManagedBody(current, summary(2));
    expect(next).toContain('Please look at the empty state first.');
    expect(next).toContain('Merged after QA sign-off.');
    expect(next).toContain('criterion for build 2');
    expect(next).not.toContain('criterion for build 1');
    expect(next.split(MANAGED_START)).toHaveLength(2);
  });

  it('keeps a description it did not write, word for word, under its own section', () => {
    const current = 'Hand-written description\nwith two lines';
    const next = mergeManagedBody(current, summary(2));
    expect(next.startsWith(MANAGED_START)).toBe(true);
    expect(next).toContain('Hand-written description\nwith two lines');
  });
});
