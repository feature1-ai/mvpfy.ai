import { describe, expect, it } from 'vitest';
import { ScriptedRunner } from './exec';
import { plainRedactor } from './redact';
import { Verifier, VerificationStep, secretsStep } from './verify';

const BASE = 'a'.repeat(40);
const test: VerificationStep = {
  id: 'test-r1',
  kind: 'test',
  name: 'npm test',
  command: 'npm test --silent',
  repositoryId: 'r1',
};

const verify = (runner: ScriptedRunner, base?: string) =>
  new Verifier(runner, plainRedactor, { PATH: '/bin' }, { install: false }).verifyRepository('r1', {
    worktrees: { r1: '/tmp/r1' },
    steps: [test],
    ...(base ? { base } : {}),
  });

describe('the secrets scan of what a build added', () => {
  it('scans from the base commit to the branch tip, after the repository’s own checks', async () => {
    const runner = new ScriptedRunner().when(/npm test/, { code: 0 }).when(/talisman/, { code: 0 });
    const results = await verify(runner, BASE);
    expect(results.map((r) => r.name)).toEqual(['npm test', 'Secrets in the change (Talisman)']);
    expect(runner.calls[1]?.command).toContain(`refs/heads/mvpfy %s refs/heads/mvpfy %s' "$head" "${BASE}"`);
    expect(runner.calls[1]?.command).toContain('talisman --githook pre-push');
  });

  it('fails when Talisman finds something, like any failing check', async () => {
    const runner = new ScriptedRunner()
      .when(/npm test/, { code: 0 })
      .when(/talisman/, { code: 1, stdout: '| config.js | Expected file to not contain hex encoded texts | high |' });
    const [, secrets] = await verify(runner, BASE);
    expect(secrets).toMatchObject({ outcome: 'failed', stepId: 'secrets-r1' });
    expect(secrets?.output).toContain('config.js');
  });

  it('says it could not run when Talisman is not installed, rather than passing', async () => {
    const runner = new ScriptedRunner().when(/npm test/, { code: 0 }).when(/talisman/, { code: 127 });
    const [, secrets] = await verify(runner, BASE);
    expect(secrets?.outcome).toBe('unavailable');
  });

  it('does not turn "nothing could run" into a pass', async () => {
    const runner = new ScriptedRunner().when(/npm test/, { code: 127 }).when(/talisman/, { code: 0 });
    const results = await verify(runner, BASE);
    expect(results.map((r) => r.outcome)).toEqual(['unavailable']);
  });

  it('is not run without a base commit, or with one that is not a commit', async () => {
    const runner = new ScriptedRunner().when(/npm test/, { code: 0 });
    expect((await verify(runner)).map((r) => r.name)).toEqual(['npm test']);
    expect(secretsStep('r1', 'main; rm -rf /')).toBeNull();
  });

  it('holds a repository without its own .talismanrc to high-severity findings only', () => {
    const command = secretsStep('r1', BASE)?.command ?? '';
    expect(command).toContain("'threshold: high'");
    expect(command).toContain('[ -f .talismanrc ]');
  });
});
