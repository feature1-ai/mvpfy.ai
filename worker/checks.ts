import { Git } from './git';
import { VerificationResult, Verifier, verificationFailed } from './verify';

/**
 * A repository's checks, run when its branch has moved and not otherwise.
 *
 * Checking after every unit is what lets a failure be sent back while it is
 * still about one story. Done naively it also means running every suite
 * after every story, and then once more before publishing — for a feature of
 * five stories that touch one repository of three, fifteen runs where five
 * mattered.
 *
 * So a result is kept against the commit it was true of. A repository whose
 * branch has not moved since its checks last passed is not run again: the
 * answer is already known, about exactly this code.
 *
 * Only a pass is kept. A failure is always run again, because the reason to
 * ask again is usually that something was just changed to fix it — and when
 * nothing was, a second run is how a flaky test stops failing an execution.
 *
 * A third outcome is kept differently. When nothing ran at all — the command
 * timed out, or does not exist — that is a statement about the command rather
 * than about the code, and re-running it learns nothing while costing the same
 * again. A timeout is twenty minutes; paid once per story and once per repair
 * attempt, a five-story feature spends over an hour discovering the same thing
 * five times and then fails at publish anyway. So it is remembered for the
 * whole execution, not against a commit, and the trade is deliberate: a story
 * that fixes a hanging command will not be noticed until the next execution.
 */
export class RepositoryChecks {
  private readonly passedAt = new Map<
    string,
    { head: string; scope: string; results: VerificationResult[] }
  >();
  private readonly nothingRan = new Map<string, VerificationResult[]>();
  private readonly onBase = new Map<string, Promise<VerificationResult[] | null>>();

  constructor(
    private readonly verifier: Pick<Verifier, 'verifyRepository'>,
    private readonly git: Pick<Git, 'headCommit'>,
    /**
     * The same checks on the commit the build started from, asked once per
     * repository and only when something failed: a check the base branch
     * already fails is not this build's to fix (judgedAgainstBase).
     */
    private readonly baseline?: (repositoryId: string) => Promise<VerificationResult[] | null>,
    /** The commit a repository's build started from, for the secrets scan (verify.ts secretsStep). */
    private readonly baseOf?: (repositoryId: string) => string | null | undefined
  ) {}

  private async againstBase(
    repositoryId: string,
    results: VerificationResult[]
  ): Promise<VerificationResult[]> {
    if (!this.baseline || !verificationFailed(results, [])) return results;
    let base = this.onBase.get(repositoryId);
    if (!base) {
      base = this.baseline(repositoryId).catch(() => null);
      this.onBase.set(repositoryId, base);
    }
    const before = await base;
    return before ? judgedAgainstBase(results, before) : results;
  }

  /** The base moved (the build caught up with it): what was learned about the old one no longer applies. */
  forgetBase(repositoryId: string): void {
    this.onBase.delete(repositoryId);
  }

  /**
   * The repository's checks at its current head. With `quick`, only what
   * changed since `quick.since` (verify.ts quickSteps): a quick pass is never
   * taken for a full one, but a full pass answers a quick question too.
   */
  async verify(
    repositoryId: string,
    worktrees: Record<string, string>,
    signal?: AbortSignal,
    quick?: { since: string; changed?: string[] }
  ): Promise<VerificationResult[]> {
    const stuck = this.nothingRan.get(repositoryId);
    if (stuck) return stuck;
    const head = await this.headOf(worktrees[repositoryId]);
    const base = this.baseOf?.(repositoryId);
    const scope = quick ? `since:${quick.since}` : '';
    const known = this.passedAt.get(repositoryId);
    if (head && known?.head === head && (known.scope === '' || known.scope === scope)) {
      return known.results;
    }

    const results = await this.againstBase(
      repositoryId,
      await this.verifier.verifyRepository(repositoryId, {
        worktrees,
        ...(signal ? { signal } : {}),
        ...(base ? { base } : {}),
        ...(quick
          ? { since: quick.since, ...(quick.changed ? { changed: quick.changed } : {}) }
          : {}),
      })
    );
    // Kept only when it is a statement about finished code: something ran,
    // nothing failed, and nobody interrupted it.
    const settled =
      !verificationFailed(results, []) &&
      results.some((r) => r.outcome === 'passed') &&
      !results.some((r) => r.outcome === 'skipped');
    if (head && settled) this.passedAt.set(repositoryId, { head, scope, results });
    else this.passedAt.delete(repositoryId);
    // Nothing ran and nothing failed: every command was unavailable. Not a
    // verdict on the code, and not worth asking again at the same price.
    // Guarded on a non-empty list so a repository with no checks configured
    // keeps its existing behaviour of being asked each time.
    if (
      !settled &&
      results.length > 0 &&
      results.every((r) => r.outcome === 'unavailable') &&
      !signal?.aborted
    ) {
      this.nothingRan.set(repositoryId, results);
    }
    return results;
  }

  /** The branch tip, or nothing when it cannot be read — which only costs a re-run. */
  private async headOf(worktree: string | undefined): Promise<string | null> {
    if (!worktree) return null;
    try {
      return await this.git.headCommit(worktree);
    } catch {
      return null;
    }
  }
}

/**
 * A failed check, written for whoever has to fix it.
 *
 * The command and the end of its output, per repository, because that is
 * what a person would paste to a colleague. The output is already redacted
 * by the runner that captured it.
 */
const SECRETS_BRIEF =
  'This is the secrets check (Talisman): something this build added looks like a secret — a key, ' +
  'token, password, private key, or a file that usually holds one. Take it out of the code and read ' +
  'it from configuration or the environment instead. Only when it is certainly not a secret (a test ' +
  "fixture, a hash), add that file to the repository's .talismanrc with a comment saying why, so a " +
  'reviewer sees the decision in the pull request. A repository without a .talismanrc is checked ' +
  'with `threshold: high`; a new .talismanrc must say `threshold: high` too, or every low-severity ' +
  'hint will start failing.';

export function failureBrief(
  failures: Array<{ repositoryName: string; result: VerificationResult }>
): string {
  return failures
    .map(({ repositoryName, result }) =>
      [
        `In ${repositoryName}, \`${result.command}\` exited with code ${result.exitCode ?? 'unknown'}.`,
        ...(result.stepId.startsWith('secrets-') ? [SECRETS_BRIEF] : []),
        result.output?.trim() ? `The end of its output:\n${result.output.trim()}` : result.summary,
      ].join('\n')
    )
    .join('\n\n');
}

/**
 * The same failure with nothing quoted from the work — safe to send to
 * Feature1, which failureBrief is not.
 *
 * `VerificationResult.output` is the tail of what a command printed, and a
 * test prints whatever the product it tests prints: a key from a fixture, a
 * row from a seeded database, the hostname of something internal. The
 * redactor only removes values it was told about, so "redact it and send a
 * short piece" is not the same guarantee as not sending it. This sends the
 * facts that are already the server's: which repository, which command, and
 * that it failed.
 */
export function failureSummary(
  failures: Array<{ repositoryName: string; result: VerificationResult }>
): string {
  const each = failures.map(
    ({ repositoryName, result }) =>
      `${repositoryName}: \`${result.command}\` exited with code ${result.exitCode ?? 'unknown'}`
  );
  return `${each.length} check${each.length === 1 ? '' : 's'} failed — ${each.join('; ')}.`;
}

/**
 * How many tests a test runner said failed, from the end of what it printed:
 * Vitest and Jest (`Tests  12 failed`), pytest (`12 failed,`), Mocha
 * (`12 failing`). Null when it does not say in a way read here.
 */
export function failingCount(output: string): number | null {
  // eslint-disable-next-line no-control-regex -- colour codes are what is being removed
  const text = output.replace(/\u001b\[[0-9;]*m/g, '');
  const patterns = [
    /^\s*Tests:?\s+(\d+) failed/m,
    /\b(\d+) failed(?:,| in |\s*\|)/,
    /\b(\d+) failing\b/,
    // node:test and other TAP reporters: `# fail 126`.
    /^# fail (\d+)\s*$/m,
    // ESLint: `✖ 12 problems (3 errors, 9 warnings)`; only errors fail it.
    /\b\d+ problems? \((\d+) errors?/,
  ];
  for (const pattern of patterns) {
    const found = text.match(pattern)?.[1];
    if (found) return Number(found);
  }
  return null;
}

/**
 * A build's checks, read against the same checks on its base commit.
 *
 * A repository whose own tests already fail before the build touches it
 * held every build back: the check could never pass, and the agent was sent
 * to "fix" tests across the product that had nothing to do with its story.
 * So a check that fails both before and after, with no more failing tests
 * after than before, does not hold the build back. It is kept as a passed
 * result that says so — on the pull request too — rather than hidden.
 *
 * Only when both counts can be read: a check whose output says nothing
 * countable, or that fails more after than before, still fails.
 */
export function judgedAgainstBase(
  after: VerificationResult[],
  before: VerificationResult[]
): VerificationResult[] {
  return after.map((result) => {
    if (result.outcome !== 'failed') return result;
    const base = before.find((b) => b.stepId === result.stepId);
    if (!base || base.outcome !== 'failed') return result;
    const was = failingCount(base.output ?? base.summary);
    const is = failingCount(result.output ?? result.summary);
    if (was === null || is === null) {
      return {
        ...result,
        reason:
          'It fails on the base branch too, but how many tests fail could not be read, so it still counts',
      };
    }
    if (is > was) {
      return {
        ...result,
        reason: `${is - was} more failing than on the base branch (${was} before this change, ${is} after)`,
      };
    }
    return {
      ...result,
      outcome: 'passed',
      failingBefore: { before: was, after: is },
      summary: `Fails on the base branch too: ${was} failing before this change, ${is} after. None of them is new.`,
      reason: `The base branch already fails ${was} test${was === 1 ? '' : 's'} here; this change adds none`,
    };
  });
}
