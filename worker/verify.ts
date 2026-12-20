import * as fs from 'node:fs';
import { reusingDependencies } from './dependencyReuse';
import * as path from 'node:path';
import { checkEnv } from './childEnv';
import { INSTALL_FAILED, discoverChecks, partInstalls } from './discovery';
import { RAW_CHAR_LIMIT } from './evals';
import { CommandRunner } from './exec';
import { Redactor } from './redact';

/**
 * A command the worker decides to run in a repository.
 *
 * Feature1 does not send these. It takes the *result* — and only passing
 * ones — so choosing what to run is the worker's job, and saying honestly
 * what it chose is part of the record.
 */
export interface VerificationStep {
  id: string;
  kind: 'test' | 'lint' | 'build' | 'typecheck' | 'other';
  name: string;
  command: string;
  repositoryId: string;
  optional?: boolean;
  timeoutMs?: number;
  /** Runs in an ecosystem's image on the workspace's Docker engine (discovery.ts). */
  needsEngine?: boolean;
  /** The command limited to what changed since `{since}` (discovery.ts). */
  scoped?: string;
  /** The folder a part's check belongs to. */
  part?: string;
  /** An AI agent's eval command (discovery.ts); its whole output is kept. */
  evals?: boolean;
}

export type VerificationOutcome = 'passed' | 'failed' | 'skipped' | 'unavailable';

export interface VerificationResult {
  stepId: string;
  kind: VerificationStep['kind'];
  name: string;
  command: string;
  repositoryId: string;
  outcome: VerificationOutcome;
  exitCode: number | null;
  durationMs: number;
  summary: string;
  reason?: string;
  discovered?: boolean;
  /**
   * The end of what a failing command printed, redacted. Kept on the worker
   * and handed to the agent that has to fix it; never sent to Feature1.
   */
  output?: string;
  /**
   * A step whose failure does not fail the repository — carried on the
   * result, because the engine judges results and never sees the steps that
   * discovery chose (it passed none, so a failing optional lint failed the
   * repository anyway).
   */
  optional?: boolean;
  /**
   * A check that fails on the base branch too, and no worse after the
   * change: how many failed on the commit the build started from, and how
   * many with the change (checks.ts, judgedAgainstBase). Such a check does
   * not hold the build back, and says why.
   */
  failingBefore?: { before: number; after: number };
  /** An eval command's result: `output` is then what it printed, pass or fail. */
  evals?: boolean;
}

/**
 * Deciding whether it actually worked.
 *
 * The rule this file exists for: **a successful agent exit is not proof of
 * anything.** An agent that writes no code at all exits zero. So verification
 * is run by the worker, against commands the assignment named, and the result
 * records what was run, what it returned, and how long it took.
 *
 * The other rule is that a check which could not run is never counted as a
 * pass. "No test script in this repository" and "every test passed" are
 * wildly different claims, and a reviewer reading `ready_for_testing` has to
 * be able to tell them apart — so `unavailable` is its own outcome, with the
 * reason beside it.
 */

export interface VerifyOptions {
  signal?: AbortSignal;
  /** Where each repository's checkout is, by repository id. */
  worktrees: Record<string, string>;
  /**
   * The commit the build started from. Given, the change since it is also
   * scanned for secrets (secretsStep); not given — the base checkout itself,
   * a test link's checks — there is no change to scan.
   */
  base?: string;
  /**
   * Quick checks: only what changed since this commit. Fan-out test commands
   * narrow to the changed packages, a part with nothing changed under it is
   * left out, and the secrets scan waits for the full run at the end.
   */
  since?: string;
  /** Files changed since `since`, for leaving untouched parts out. */
  changed?: string[];
}

/**
 * Secrets the change adds: keys, tokens, private keys, passwords, and files
 * that look like them, found by Talisman (github.com/thoughtworks/talisman).
 *
 * Only what this build added, from the base commit to the branch tip: the
 * repository's history is not this build's to answer for. A finding fails
 * the check like a failing test, so the agent gets Talisman's table naming
 * the file and the reason and has to take the secret out; a repository can
 * say "this one is fine" in its own .talismanrc, which Talisman reads, and
 * which then shows up in the pull request for a reviewer to see.
 */
/**
 * What a repository without its own .talismanrc is held to. Talisman's
 * default fails on any low-severity hint — the word "password" or "token" in
 * ordinary code — and on mvpfy-aiagent that failed all of its last twelve
 * merged pull requests. At "high" those twelve pass while a private key, a
 * GitHub token and an AWS secret key are still caught (tried on 6 Dec 2026).
 */
const TALISMAN_DEFAULTS = ['threshold: high', 'version: "1.0"'];

export function secretsStep(repositoryId: string, base: string): VerificationStep | null {
  if (!/^[0-9a-f]{7,40}$/i.test(base)) return null;
  return {
    id: `secrets-${repositoryId}`,
    kind: 'other',
    name: 'Secrets in the change (Talisman)',
    command: [
      'command -v talisman >/dev/null || { echo "Talisman is not installed on this runner" >&2; exit 127; }',
      'head=$(git rev-parse HEAD)',
      `[ "$head" = "${base}" ] && { echo "Nothing changed since the base commit"; exit 0; }`,
      `range=$(printf 'refs/heads/mvpfy %s refs/heads/mvpfy %s' "$head" "${base}")`,
      // The repository's own .talismanrc when it has one; otherwise only
      // high-severity findings fail (TALISMAN_DEFAULTS), from a config kept
      // outside the checkout so nothing is left behind to be committed.
      '[ -f .talismanrc ] && { echo "$range" | talisman --githook pre-push; exit $?; }',
      'cfg=$(mktemp -d)',
      `printf '%s\\n' ${TALISMAN_DEFAULTS.map((l) => `'${l}'`).join(' ')} > "$cfg/.talismanrc"`,
      'gitdir=$(git rev-parse --absolute-git-dir); top=$(pwd)',
      '(cd "$cfg" && echo "$range" | GIT_DIR="$gitdir" GIT_WORK_TREE="$top" talisman --githook pre-push)',
      'code=$?; rm -rf "$cfg"; exit $code',
    ].join('\n'),
    repositoryId,
    timeoutMs: 5 * 60_000,
  };
}

/**
 * What Feature1 needs, and what the worker therefore has to produce.
 *
 * The server accepts a repository result only when it carries at least one
 * command with exit code zero. There is no way to report a repository whose
 * checks failed, and no way to report one where nothing ran: both are a
 * failed execution with a message instead.
 *
 * That is a stricter bar than the worker set for itself, and it is the
 * right way round — "ready for testing" with nothing tested was always a
 * weak claim. It does mean a repository with no runnable check cannot be
 * handed over, which is worth knowing before pointing a worker at one.
 *
 * (The rule itself is enforced in canReport, below.)
 */

const DEFAULT_STEP_TIMEOUT = 20 * 60_000;

/**
 * Whether a node_modules folder holds anything. A test link's stack mounts
 * one into the checkout as an empty mount point (a volume over
 * /app/node_modules), so its being there said nothing: the checks then
 * found no test runner and nothing ran.
 */
function installed(dir: string): boolean {
  try {
    return fs.readdirSync(dir).some((name) => name !== '.DS_Store');
  } catch {
    return false;
  }
}

/** The last few lines, which is where a test runner puts its summary. */
function summarise(text: string, redactor: Redactor): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return redactor.line(lines.slice(-3).join(' · ')) || '(no output)';
}

/**
 * Enough of a failure to fix it from.
 *
 * Both streams, because test runners disagree about which one carries the
 * assertion, and the end of each, because that is where the failure is.
 */
function failureOutput(stdout: string, stderr: string, redactor: Redactor): string {
  const tail = (text: string) => text.trim().slice(-FAILURE_OUTPUT_CHARS);
  return redactor.redact([tail(stdout), tail(stderr)].filter(Boolean).join('\n'));
}

const FAILURE_OUTPUT_CHARS = 3000;

export class Verifier {
  constructor(
    private readonly runner: CommandRunner,
    private readonly redactor: Redactor,
    // The repo's own scripts run here; they get no credentials (childEnv.ts).
    private readonly env: NodeJS.ProcessEnv = checkEnv(),
    /**
     * Whether to install a JavaScript checkout's dependencies first. Not where
     * the checks run in the product's own running container, which has them.
     */
    private readonly options: { install?: boolean } = {}
  ) {}

  /**
   * Commands worth trying when the assignment named none.
   *
   * The engine names no steps, so this is how every repository is checked:
   * the contract leaves choosing the checks to the worker. Every result from
   * here is marked `discovered`, because "tests passed" from a command nobody
   * asked for is a weaker claim than one that was specified, and the report
   * should not blur the two.
   */
  discoverSteps(repositoryId: string, worktree: string): VerificationStep[] {
    return this.stepsFrom(
      repositoryId,
      discoverChecks(worktree).filter((check) => !check.evals)
    );
  }

  /**
   * The repository's eval commands (discovery.ts), apart from its checks:
   * they call a model, so they cost money and take minutes, and run once on
   * the finished build rather than after every story or on the base commit.
   */
  evalSteps(repositoryId: string, worktree: string): VerificationStep[] {
    return this.stepsFrom(
      repositoryId,
      discoverChecks(worktree).filter((check) => check.evals)
    );
  }

  /** Run a repository's eval commands. Never a reason to fail the build. */
  async runEvals(
    repositoryId: string,
    worktree: string,
    signal?: AbortSignal
  ): Promise<VerificationResult[]> {
    const results: VerificationResult[] = [];
    for (const step of this.evalSteps(repositoryId, worktree)) {
      results.push(
        await this.runStep(step, worktree, { discovered: true, ...(signal ? { signal } : {}) })
      );
    }
    return results;
  }

  private stepsFrom(
    repositoryId: string,
    checks: ReturnType<typeof discoverChecks>
  ): VerificationStep[] {
    return checks.map((check) => ({
      id: `${check.id}-${repositoryId}`,
      kind: check.kind,
      name: check.name,
      command: check.command,
      repositoryId,
      ...(check.optional ? { optional: true } : {}),
      ...(check.needsEngine ? { needsEngine: true } : {}),
      ...(check.scoped ? { scoped: check.scoped } : {}),
      ...(check.part ? { part: check.part } : {}),
      ...(check.evals ? { evals: true } : {}),
    }));
  }

  /** Run one step and say exactly what happened. */
  async runStep(
    step: VerificationStep,
    worktree: string | undefined,
    opts: { signal?: AbortSignal; discovered?: boolean }
  ): Promise<VerificationResult> {
    const base = {
      stepId: step.id,
      kind: step.kind,
      name: step.name,
      command: this.redactor.line(step.command, 200),
      repositoryId: step.repositoryId,
      ...(opts.discovered ? { discovered: true } : {}),
      ...(step.optional ? { optional: true } : {}),
    };
    if (step.needsEngine && !this.env.DOCKER_HOST) {
      return {
        ...base,
        outcome: 'unavailable',
        exitCode: null,
        durationMs: 0,
        summary: 'Not run',
        reason:
          "This check runs in its language's own image, on the workspace's Docker engine, and this runner has none",
      };
    }
    if (!worktree) {
      return {
        ...base,
        outcome: 'unavailable',
        exitCode: null,
        durationMs: 0,
        summary: 'Not run',
        reason: `No checkout for ${step.repositoryId}, so this could not run`,
      };
    }
    const res = await this.runner.run(step.command, {
      cwd: worktree,
      env: this.env,
      timeoutMs: step.timeoutMs ?? DEFAULT_STEP_TIMEOUT,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.cancelled) {
      return {
        ...base,
        outcome: 'skipped',
        exitCode: res.code,
        durationMs: res.durationMs,
        summary: 'Cancelled',
        reason: 'The execution was cancelled while this was running',
      };
    }
    if (res.timedOut) {
      return {
        ...base,
        outcome: 'unavailable',
        exitCode: res.code,
        durationMs: res.durationMs,
        summary: summarise(res.stdout || res.stderr, this.redactor),
        reason: `Took longer than ${(step.timeoutMs ?? DEFAULT_STEP_TIMEOUT) / 1000}s and was stopped`,
      };
    }
    // A part whose dependencies would not install never ran its tests. That
    // is the machine, not the code: a test failure here sent the agent to
    // spend its repair attempts on a native module it could not build.
    if (res.code === INSTALL_FAILED) {
      return {
        ...base,
        outcome: 'unavailable',
        exitCode: res.code,
        durationMs: res.durationMs,
        summary: summarise(res.stderr || res.stdout, this.redactor),
        reason: 'Its dependencies would not install here, so its tests did not run',
      };
    }
    // 127 is the shell saying it could not find the command. Reporting that
    // as a failing test would send somebody looking for a bug in the code.
    if (res.code === 127) {
      return {
        ...base,
        outcome: 'unavailable',
        exitCode: 127,
        durationMs: res.durationMs,
        summary: summarise(res.stderr || res.stdout, this.redactor),
        reason: 'The command was not found in this checkout',
      };
    }
    if (step.evals) {
      // Read for its EVALS line whatever the exit code: a score below the bar
      // may exit non-zero, and is still a score.
      const printed = /^\s*EVALS\b/m.test(res.stdout) ? res.stdout : `${res.stdout}\n${res.stderr}`;
      return {
        ...base,
        evals: true,
        outcome: res.code === 0 ? 'passed' : 'failed',
        exitCode: res.code,
        durationMs: res.durationMs,
        summary: summarise(res.stdout || res.stderr, this.redactor),
        output: this.redactor.redact(printed.trim()).slice(-RAW_CHAR_LIMIT),
      };
    }
    return {
      ...base,
      outcome: res.code === 0 ? 'passed' : 'failed',
      exitCode: res.code,
      durationMs: res.durationMs,
      summary: summarise(res.code === 0 ? res.stdout : res.stderr || res.stdout, this.redactor),
      ...(res.code === 0 ? {} : { output: failureOutput(res.stdout, res.stderr, this.redactor) }),
    };
  }

  /**
   * Install a checkout's dependencies before the agent works in it: the
   * root's, then each part's. The names of the parts whose install failed;
   * their checks say so when they run.
   */
  async prepare(repositoryId: string, worktree: string, signal?: AbortSignal): Promise<string[]> {
    if (this.options.install === false) return [];
    const failed: string[] = [];
    if (await this.installDependencies(repositoryId, worktree, signal)) failed.push('(root)');
    for (const { part, command } of partInstalls(worktree)) {
      const res = await this.runner.run(reusingDependencies(command), {
        cwd: path.join(worktree, part),
        env: this.env,
        timeoutMs: 20 * 60_000,
        ...(signal ? { signal } : {}),
      });
      if (res.code !== 0) failed.push(part);
    }
    return failed;
  }

  /** Every step for one repository, in order. */
  /**
   * Install a JavaScript repository's dependencies when its checkout has
   * none, so its checks can start at all.
   *
   * A fresh checkout has no node_modules, and `npm test` then fails as "not
   * found" — which reads as nothing to run, not as a failure. A build of
   * three stories went through all of them that way with not one test run,
   * and only the final check noticed. The install runs where the checks run,
   * with the same environment and no credentials; its own scripts are the
   * repository's code like any other.
   *
   * Resolves with nothing when there was nothing to do or it worked, and
   * with a failed result, carrying the end of the installer's output, when
   * it did not.
   */
  private async installDependencies(
    repositoryId: string,
    worktree: string,
    signal?: AbortSignal
  ): Promise<VerificationResult | null> {
    const has = (file: string) => fs.existsSync(path.join(worktree, file));
    if (!has('package.json') || installed(path.join(worktree, 'node_modules'))) return null;
    const install = has('pnpm-lock.yaml')
      ? 'corepack pnpm install --frozen-lockfile'
      : has('yarn.lock')
        ? 'corepack yarn install --frozen-lockfile'
        : has('package-lock.json') || has('npm-shrinkwrap.json')
          ? 'npm ci --include=dev --no-audit --no-fund'
          : 'npm install --include=dev --no-audit --no-fund';
    // Never committed by accident, whatever the repository's own .gitignore says.
    const exclude =
      'git check-ignore -q node_modules || echo node_modules/ >> "$(git rev-parse --git-path info/exclude)"';
    const started = Date.now();
    const res = await this.runner.run(`${exclude}\n${reusingDependencies(install)}`, {
      cwd: worktree,
      env: this.env,
      timeoutMs: 20 * 60_000,
      ...(signal ? { signal } : {}),
    });
    if (res.code === 0) return null;
    const output = this.redactor.redact(`${res.stdout}\n${res.stderr}`).trim().split('\n');
    return {
      stepId: `install-${repositoryId}`,
      kind: 'other',
      name: 'Installing dependencies',
      command: install,
      repositoryId,
      outcome: res.cancelled ? 'skipped' : 'failed',
      exitCode: res.code,
      durationMs: Date.now() - started,
      summary: `\`${install}\` did not finish`,
      output: output.slice(-40).join('\n'),
    };
  }

  async verifyRepository(
    repositoryId: string,
    opts: VerifyOptions & { steps?: VerificationStep[] }
  ): Promise<VerificationResult[]> {
    const worktree = opts.worktrees[repositoryId];
    let steps = opts.steps ?? [];
    let discovered = false;
    if (steps.length === 0 && worktree) {
      steps = this.discoverSteps(repositoryId, worktree);
      discovered = true;
    }
    if (steps.length === 0) {
      // Said out loud rather than left as an empty list: a reviewer must not
      // read "nothing failed" as "everything was checked".
      return [
        {
          stepId: `none-${repositoryId}`,
          kind: 'other',
          name: 'Verification',
          command: '',
          repositoryId,
          outcome: 'unavailable',
          exitCode: null,
          durationMs: 0,
          summary: 'Nothing was verified',
          reason: 'No runnable check could be found in this repository',
        },
      ];
    }
    if (opts.since) steps = quickSteps(steps, opts.since, opts.changed);
    const results: VerificationResult[] = [];
    if (discovered && worktree && this.options.install !== false) {
      const installed = await this.installDependencies(repositoryId, worktree, opts.signal);
      // Checks that cannot start without the dependencies say only "not
      // found"; this says why, and goes back to the agent as a failure.
      if (installed) return [installed];
    }
    for (const step of steps) {
      results.push(
        await this.runStep(step, worktree, {
          ...(opts.signal ? { signal: opts.signal } : {}),
          discovered,
        })
      );
    }
    // Only once the repository's own checks have run: a clean secrets scan
    // says nothing about whether the code works, so it must not turn
    // "nothing could run" into a repository that can be handed over.
    const secrets =
      opts.base && worktree && !opts.since ? secretsStep(repositoryId, opts.base) : null;
    if (secrets && results.some((r) => r.outcome === 'passed' || r.outcome === 'failed')) {
      results.push(
        await this.runStep(secrets, worktree, opts.signal ? { signal: opts.signal } : {})
      );
    }
    return results;
  }
}

/**
 * The quick form of a repository's checks, for what changed since a commit:
 * a step that can narrow itself does, and a part nothing changed under is
 * left out. Everything else runs as it is.
 */
export function quickSteps(
  steps: VerificationStep[],
  since: string,
  changed?: string[]
): VerificationStep[] {
  if (!/^[0-9a-f]{7,40}$/i.test(since)) return steps;
  return steps
    .filter((step) => !step.part || !changed || changed.some((f) => f.startsWith(`${step.part}/`)))
    .map((step) =>
      step.scoped
        ? {
            ...step,
            name: `${step.name} (changed packages)`,
            command: step.scoped.replace(/\{since\}/g, since),
          }
        : step
    );
}

/**
 * Something ran and said no. An optional step never counts.
 */
export function verificationFailed(
  results: VerificationResult[],
  steps: VerificationStep[]
): boolean {
  const optional = new Set(steps.filter((s) => s.optional).map((s) => s.id));
  return results.some((r) => !r.optional && !optional.has(r.stepId) && r.outcome === 'failed');
}

/**
 * Whether this repository can be handed to Feature1 at all.
 *
 * It needs at least one command that ran and passed, and nothing that ran
 * and failed. Anything else and the server refuses the result — so the
 * worker finds out here, before it spends a lease discovering it.
 */
export function canReport(
  results: VerificationResult[],
  steps: VerificationStep[]
): { ok: true } | { ok: false; reason: string } {
  if (verificationFailed(results, steps)) {
    const failed = results.filter((r) => r.outcome === 'failed');
    return {
      ok: false,
      reason: `${failed.length} check${failed.length === 1 ? '' : 's'} failed: ${failed
        .map((r) => r.name)
        .join(', ')}`,
    };
  }
  if (!results.some((r) => r.outcome === 'passed')) {
    const why = results.find((r) => r.reason)?.reason ?? 'nothing ran';
    return { ok: false, reason: `No check passed in this repository — ${why}` };
  }
  return { ok: true };
}
