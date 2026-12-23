import * as fs from 'node:fs';
import * as os from 'node:os';
import { usageLimitIn, usageLimitMessage } from './usageLimit';
import * as path from 'node:path';
import {
  Execution,
  ExecutionState,
  RepositoryResult,
  STAGES,
  Snapshot,
  StaleAttemptError,
} from '../shared/runner/contract';
import {
  authorisedRepository,
  parseCredentials,
  passingTests,
  repositoryResultProblem,
  unitsOf,
} from '../shared/runner/validate';
import { Feature1Transport, withRetry } from './transport';
import { ExecutionCheckpoint, ExecutionStore, RepositoryCheckpoint } from './store';
import { Layout, executionBranch } from './layout';
import { Git, gitFailureText, parseGitHubRepo } from './git';
import { Verifier, VerificationResult, canReport } from './verify';
import { PullRequests, pullRequestBody } from './prs';
import { AgentKind, AgentRunner } from './agentRun';
import { Redactor } from './redact';
import { CredentialSession } from './credentials';
import {
  buildMergePrompt,
  buildPlanPrompt,
  buildPrompt,
  buildRepairPrompt,
  commitMessageFor,
  criterionText,
} from './prompt';
import {
  BuildPlan,
  fallbackPlan,
  groupUnits,
  membersOf,
  readPlan,
  readPlanFile,
} from './buildPlan';
import { readGuidance } from './guidance';
import { requestedLinkSettings } from './linkSettings';
import { mergeSameCause, reportedSameCause } from './sameCause';
import { notesFileFor, readNotes } from './prNotes';
import { RepositoryChecks, failureBrief, failureSummary } from './checks';
import { UnitDriver, UnitRunOutcome, runUnits } from '../shared/unitRunner';
import { runFileQueue } from '../shared/fileQueue';
import {
  FileChange,
  FilePlan,
  FilePlanResult,
  fileKey,
  mergeFilePlans,
  neighbourCode,
  readContracts,
  readJsonFile,
  readStoryChanges,
  storyKey,
  storyPlanFile,
  testCommand,
} from './filePlan';
import {
  buildContractsPrompt,
  buildFileChangePrompt,
  buildFileRepairPrompt,
  buildStoryFilesPrompt,
} from './filePrompt';
import { importingTests } from './importers';
import { EvalCasesFetch, EvalCasesSource, casesLine, placeCases } from './evals';

/**
 * One execution, from a claimed run to a terminal state Feature1 accepted.
 *
 * Three ideas hold it together.
 *
 * **Nothing is believed because an agent said so.** An agent that writes no
 * code exits zero. Feature1 agrees: it accepts commit shas and passing
 * commands, not an account of what happened. So after the agent finishes
 * the worker goes and looks — what changed, what was committed, what the
 * checks returned, whether a pull request already exists.
 *
 * **Every step is a checkpoint.** The worker is killed mid-execution as a
 * matter of routine, and a lease lasts three minutes. Resuming is not an
 * optimisation: an execution that starts over opens a second pull request,
 * and nothing in GitHub stops it.
 *
 * **The lease is checked immediately before every publishing step.** Working
 * past a lost lease wastes time. Publishing past one lets two workers both
 * report on the same execution, and Feature1's 409 is the only thing
 * standing between us and that.
 */

export interface EngineDeps {
  transport: Feature1Transport;
  store: ExecutionStore;
  layout: Layout;
  git: Git;
  verifier: Verifier;
  pullRequests: PullRequests;
  agent: AgentRunner;
  redactor: Redactor;
  agentKind: AgentKind;
  agentModel?: string;
  /**
   * Tries each story gets, the first included, before the execution fails.
   * 1 turns repair off: a failing check then fails the execution at once.
   */
  unitAttempts?: number;
  /**
   * The credentials a claim carries, when Feature1 issues them. Without it
   * the worker runs on whatever its operator configured, as it always has.
   */
  credentials?: CredentialSession;
  /**
   * Plan a feature's stories into groups first (buildPlan.ts), build a group
   * per session with quick checks on what it changed, and run the full suite
   * once at the end. Off, every story is its own session, checked in full.
   */
  planned?: boolean;
  /**
   * 'files': plan each story's changes file by file and build one queue per
   * file, several files at once (filePlan.ts, shared/fileQueue.ts). Absent or
   * 'groups', the build is exactly as before. A file plan that does not hold
   * falls back to the grouped build.
   */
  buildMode?: 'groups' | 'files';
  /** Most files built (and stories planned) at once in the 'files' mode. */
  fileConcurrency?: number;
  /**
   * Feature1's latest cases for an AI agent's evals (evals.ts), run instead
   * of the copy committed in the repository. Without it, or when Feature1
   * gives none, the repository's own cases are run.
   */
  evalCases?: EvalCasesSource;
  log?: (message: string) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * A first try and two repairs. Enough to fix a failure the agent can see,
 * and few enough that a story which cannot pass stops within the hour
 * instead of spending the day.
 */
export const DEFAULT_UNIT_ATTEMPTS = 3;
/** Files built at once in the 'files' mode, unless configured. */
export const DEFAULT_FILE_CONCURRENCY = 3;

/** How a story is named to a person: its code and its title. */
/** Tries the agent gets at checks that fail only after the base was merged in. */
const MERGE_REPAIRS = 2;
/** Tries the agent gets at the full suite, run once the whole feature is built. */
const FULL_CHECK_REPAIRS = 2;

/** Files whose change means dependencies have to be installed again. */
const MANIFEST =
  /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|Pipfile\.lock|go\.(mod|sum)|Gemfile(\.lock)?|composer\.(json|lock)|Cargo\.(toml|lock))$/;

function unitLabel(unit: Snapshot): string {
  return `${unit.code ?? unit.id} — ${unit.title ?? 'work'}`;
}

/** Why an execution stopped. What the worker tells Feature1 last. */
export type Ending = 'ready_for_testing' | 'blocked' | 'failed' | 'cancelled';

/**
 * Feature1 answered `cancel_requested` instead of doing what was asked.
 *
 * Thrown rather than returned, because it was returned once and the two
 * call sites that mattered — reporting a repository and reporting the final
 * state — both ignored it. The server had recorded nothing and the worker
 * marked itself finished, so an execution somebody cancelled sat in
 * Feature1 as `cancelling` forever while the worker believed it was done.
 *
 * As an exception there is no call site to forget: every call goes through
 * one place, and the only body exempt is the acknowledgement itself.
 */
export class CancellationRequested extends Error {
  constructor() {
    super('Feature1 asked for this execution to be cancelled');
    this.name = 'CancellationRequested';
  }
}

export class ExecutionEngine {
  private readonly now: () => Date;
  private readonly retry: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Advanced by every successful progress call. Checked before publishing. */
  private leaseUntil = 0;
  private superseded = false;

  constructor(private readonly deps: EngineDeps) {
    this.now = deps.now ?? (() => new Date());
    this.retry = (operation) => withRetry(operation, deps.sleep ? { sleep: deps.sleep } : {});
  }

  private log(message: string): void {
    this.deps.log?.(this.deps.redactor.line(message, 500));
  }

  /**
   * Say something to Feature1, and learn three things back: that the lease
   * is still ours, when it now expires, and whether somebody cancelled.
   *
   * Every call goes through here, including the empty ones, because the
   * heartbeat and the progress report are the same request — which means
   * the worker never has to choose between telling Feature1 what it is
   * doing and staying alive.
   */
  private async say(
    checkpoint: ExecutionCheckpoint,
    body: Parameters<Feature1Transport['progress']>[2]
  ): Promise<void> {
    const { execution } = checkpoint;
    const response = await this.retry(() =>
      this.deps.transport.progress(execution.id, execution.lease_token, body)
    );
    const until = Date.parse(response?.lease_until ?? '');
    if (!Number.isNaN(until)) this.leaseUntil = until;
    this.renewCredentials(response?.credentials);
    // A cancelling run accepts nothing but the acknowledgement: the server
    // discards whatever was sent and answers this flag. Believing the call
    // landed is how a repository gets marked reported that the server never
    // recorded.
    if (response?.cancel_requested && body.state !== 'cancelled') {
      throw new CancellationRequested();
    }
    if (body.state) {
      checkpoint.state = body.state;
      this.deps.store.save(checkpoint, this.now());
    }
  }

  /**
   * Take newer credentials from a progress response.
   *
   * A GitHub app token lasts an hour and a feature can take longer, so the
   * heartbeat is how a long execution keeps being able to push. A malformed
   * set is dropped rather than fatal: the ones already held still work, and
   * failing an execution over a refresh it may not need helps nobody.
   */
  private renewCredentials(raw: unknown): void {
    if (!this.deps.credentials || raw === undefined || raw === null) return;
    try {
      this.deps.redactor.remember(...this.deps.credentials.refresh(parseCredentials(raw)));
    } catch (error) {
      this.log(
        `ignoring credentials Feature1 sent with a progress response: ${(error as Error).message}`
      );
    }
  }

  /**
   * Refuse to go on.
   *
   * Called immediately before each publishing step, naming it, so the log
   * says what was not done rather than only that something was not.
   */
  private assertLive(step: string): void {
    if (this.superseded) {
      throw new StaleAttemptError(`${step} stopped: this attempt was superseded`);
    }
    if (this.leaseUntil && this.now().getTime() >= this.leaseUntil) {
      throw new StaleAttemptError(`${step} stopped: the lease expired before it ran`);
    }
  }

  /** A heartbeat, for the loop that keeps the lease alive while work runs. */
  async beat(checkpoint: ExecutionCheckpoint): Promise<{ cancelRequested: boolean }> {
    try {
      await this.say(checkpoint, {});
      return { cancelRequested: false };
    } catch (error) {
      if (error instanceof CancellationRequested) return { cancelRequested: true };
      throw error;
    }
  }

  /**
   * Run it.
   *
   * A `StaleAttemptError` escaping is the one case where nothing is
   * reported: by then this worker has no standing to say anything about the
   * execution, and Feature1 has given it to somebody else.
   */
  async run(checkpoint: ExecutionCheckpoint, signal: AbortSignal): Promise<Ending> {
    const { execution } = checkpoint;
    this.leaseUntil = Date.parse(execution.lease_until ?? '') || 0;
    this.superseded = false;
    // The lease token is this attempt's credential: kept out of every log and
    // report from here on, as config.ts always said it was. Nothing did it.
    this.deps.redactor.remember(execution.lease_token);
    // Same for whatever the claim issued — remembered before anything can
    // print it, and forgotten by the session when this attempt ends.
    this.deps.redactor.remember(...(this.deps.credentials?.begin(execution) ?? []));
    try {
      return await this.attempt(checkpoint, signal);
    } finally {
      this.deps.credentials?.end();
    }
  }

  private async attempt(checkpoint: ExecutionCheckpoint, signal: AbortSignal): Promise<Ending> {
    const { execution } = checkpoint;
    try {
      return await this.execute(checkpoint, signal);
    } catch (error) {
      if (error instanceof StaleAttemptError) {
        this.superseded = true;
        this.log(`${execution.id}: ${error.message} — stopping without reporting`);
        this.deps.store.save(checkpoint, this.now());
        throw error;
      }
      if (error instanceof CancellationRequested) {
        // Wherever it was noticed, the answer is the same: stop, and say so
        // in the one way the server will accept.
        this.log(`${execution.id}: cancelled`);
        return this.finish(checkpoint, 'cancelled', 'Cancelled before it finished');
      }
      const message = this.deps.redactor.line((error as Error).message ?? String(error));
      this.log(`${execution.id} failed: ${message}`);
      return this.finish(checkpoint, 'failed', `The execution stopped: ${message}`);
    }
  }

  private async execute(checkpoint: ExecutionCheckpoint, signal: AbortSignal): Promise<Ending> {
    const { execution } = checkpoint;

    // -- prepare ------------------------------------------------------------
    await this.stage(checkpoint, 'preparing', 'Setting up the checkouts');
    const worktrees: Record<string, string> = {};
    for (const repo of execution.repositories) {
      const row = this.deps.store.repository(checkpoint, repo.id);
      if (row.reported) continue; // A previous attempt already finished it.
      // What went wrong last attempt is not this attempt's problem. Left in
      // the checkpoint, one GitHub 502 failed every reclaim after it, at the
      // `if (row.error)` in publishRepository, however healthy things became.
      delete row.error;
      try {
        const authorised = authorisedRepository(execution, repo.id);
        // Resolved once per execution, then kept. The branch is cut from this
        // commit, so re-resolving on a reclaim — after the base had moved —
        // made an untouched branch look changed and sent Feature1 a base the
        // work was never built on.
        row.baseCommit ??= await this.deps.git.baseCommit(execution.tenant_id, authorised);
        // An item sent back after review: its last pull request is still
        // open. Start from that work rather than from nothing, so the build
        // fixes what the review asked for instead of redoing it all.
        if (row.continues === undefined) {
          row.continues = await this.earlierPullRequest(execution, authorised);
          this.deps.store.save(checkpoint, this.now());
        }
        worktrees[repo.id] = await this.deps.git.prepareWorktree(
          execution.tenant_id,
          execution.id,
          authorised,
          row.continues?.commit ?? row.baseCommit
        );
        row.prepared = true;
      } catch (error) {
        row.prepared = false;
        row.error = this.deps.redactor.line(
          gitFailureText(error)
        );
      }
      this.deps.store.save(checkpoint, this.now());
    }
    // Dependencies first, so the agent's own test runs find them.
    for (const [repositoryId, tree] of Object.entries(worktrees)) {
      if (signal.aborted) break;
      const failed = await this.deps.verifier.prepare(repositoryId, tree, signal);
      if (failed.length > 0) {
        const name = authorisedRepository(execution, repositoryId).name;
        this.deps.log?.(`${name}: dependencies did not install in ${failed.join(', ')}`);
      }
    }
    const outstanding = execution.repositories.filter(
      (r) => !this.deps.store.repository(checkpoint, r.id).reported
    );
    if (outstanding.length > 0 && Object.keys(worktrees).length === 0) {
      return this.blocked(
        checkpoint,
        'None of this execution’s repositories could be cloned. Check the repository URLs ' +
          'and that the worker’s git credentials can read them.'
      );
    }

    // -- plan ---------------------------------------------------------------
    const questionsFile = path.join(
      this.deps.layout.agentDir(execution.tenant_id, execution.id),
      'mvpfy-questions.md'
    );
    const stories = unitsOf(execution);
    const byFile = await this.filePlanFor(checkpoint, worktrees, stories, signal);
    if (!byFile && this.deps.planned && stories.length > 1 && !checkpoint.plan) {
      if (signal.aborted) return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
      checkpoint.plan = await this.planBuild(checkpoint, worktrees, stories, questionsFile, signal);
      this.deps.store.save(checkpoint, this.now());
    }
    if (checkpoint.plan) {
      // One line, read by mvpfy cloud to show the plan beside the build.
      this.deps.log?.(`build plan: ${this.deps.redactor.redact(JSON.stringify(checkpoint.plan))}`);
    }

    // -- implement ----------------------------------------------------------
    // Grouped as planned: stories that touch the same code in one session.
    const units = checkpoint.plan ? groupUnits(checkpoint.plan, stories) : stories;
    // With more than one unit, each gets quick checks (what it changed) and
    // the full suite runs once at the end; with one, its checks are the full ones.
    // Built file by file, the full suite always runs once at the end.
    const quick = Boolean(byFile) || (Boolean(this.deps.planned) && units.length > 1);
    // One story at a time, each checked before the next is started. See
    // shared/unitRunner.ts for why: a failure found now is about one story,
    // and a failure found after the fifth is about all of them.
    const checks = new RepositoryChecks(
      this.deps.verifier,
      this.deps.git,
      (repositoryId) => this.checksOnBase(checkpoint, repositoryId, signal),
      // The secrets scan covers what the build added since this commit.
      (repositoryId) => this.deps.store.repository(checkpoint, repositoryId).baseCommit
    );
    const built = byFile
      ? await this.buildByFile({ checkpoint, worktrees, plan: byFile, stories, checks, signal })
      : await runUnits<Snapshot, Ending>(
          units,
          this.unitDriver({ checkpoint, worktrees, units, questionsFile, checks, signal, quick }),
          {
            // By story, so a resumed build — planned again or not — skips what is built.
            isDone: (unit) =>
              membersOf(unit).every((m) => checkpoint.completedUnits.includes(m.id)),
            markDone: (unit) => {
              for (const m of membersOf(unit)) {
                if (!checkpoint.completedUnits.includes(m.id)) checkpoint.completedUnits.push(m.id);
              }
              this.deps.store.save(checkpoint, this.now());
            },
          },
          { maxAttempts: this.deps.unitAttempts ?? DEFAULT_UNIT_ATTEMPTS }
        );
    if (built.kind === 'stopped') return built.stop;
    if (built.kind === 'exhausted') {
      // Nothing is published. The stories after this one were never built,
      // and a pull request holding part of a feature whose checks fail is
      // not something to hand a reviewer. The commits stay in the checkout
      // for the attempt that comes next.
      const tries = `${built.attempts} attempt${built.attempts === 1 ? '' : 's'}`;
      // `reportable`, never `failure`: the brief the agent was given quotes the
      // end of what the failing command printed, and verify.ts says in as many
      // words that output is kept on the worker. Redacting a 600-character
      // slice of it is not the same promise — the redactor removes values it
      // was told about, and a test prints whatever its product prints.
      const why = built.reportable ? `${this.deps.redactor.line(built.reportable, 600)} ` : '';
      return this.finish(
        checkpoint,
        'failed',
        `${unitLabel(built.unit)}: its checks were still failing after ${tries}. ${why}` +
          'The work so far is kept for a retry; no pull request was opened.'
      );
    }

    // -- the full suite, once ----------------------------------------------
    if (quick) {
      const full = await this.checkWholeBuild(
        checkpoint,
        worktrees,
        units,
        questionsFile,
        checks,
        signal
      );
      if (full !== 'passed') return full;
    }

    // -- catch up -----------------------------------------------------------
    // The base has usually moved while this built. Bring it in now, so the
    // pull request is mergeable when it opens and the checks below run on
    // what would actually land.
    for (const repositoryId of Object.keys(worktrees)) {
      if (signal.aborted) return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
      const caught = await this.catchUp(checkpoint, repositoryId, worktrees, units, questionsFile, checks, signal);
      if (caught === 'cancelled') return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
    }

    // -- verify -------------------------------------------------------------
    if (signal.aborted) return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
    await this.stage(checkpoint, 'verifying', 'Running the checks');
    const verification: Record<string, VerificationResult[]> = {};
    let fetchedCases: Promise<EvalCasesFetch> | null = null;
    const latestCases = () => (fetchedCases ??= this.fetchCases());
    for (const repositoryId of Object.keys(worktrees)) {
      // A repository this run never changed is not this build's to answer
      // for: its head is still the base commit, so whatever its checks say
      // they said before the build started. Running them anyway made every
      // build of a multi-repository project fail on the one it did not touch
      // (red on its base, or with nothing installed to run). What is reported
      // for it is the comparison that was actually made.
      const base = this.deps.store.repository(checkpoint, repositoryId).baseCommit;
      const tree = worktrees[repositoryId];
      const rows =
        base && tree && !(await this.changedSince(tree, base))
          ? [unchangedCheck(repositoryId, base)]
          : // Through the same cache the stories used, so a repository already
            // checked at this commit is not run a second time just to be sure.
            await checks.verify(repositoryId, worktrees, signal);
      verification[repositoryId] = rows;
      const row = this.deps.store.repository(checkpoint, repositoryId);
      // An AI agent's evals, once, on what is about to be published. Kept out
      // of `verification`: a score is reported to Feature1, it never decides
      // whether the repository can be handed over.
      const { evals, specVersion } =
        tree && rows[0]?.stepId !== 'unchanged' && !signal.aborted
          ? await this.runEvals(repositoryId, tree, latestCases, signal)
          : { evals: [], specVersion: null };
      const head = evals.length && tree ? await this.deps.git.headCommit(tree).catch(() => '') : '';
      for (const r of evals.filter((e) => !e.output)) {
        this.log(`${repositoryId}: ${r.name} did not run: ${r.reason ?? r.summary}`);
      }
      const printed = evals
        .filter((r) => r.output && head)
        .map((r) => ({
          name: r.name,
          output: r.output ?? '',
          commit: head,
          ...(specVersion !== null ? { specVersion } : {}),
        }));
      if (printed.length) row.evals = printed;
      else delete row.evals;
      row.checks = rows.map((r) => ({
        command: r.command,
        name: r.name,
        outcome: r.outcome,
        exitCode: r.exitCode,
        ...(r.reason ? { reason: r.reason } : {}),
      }));
      this.deps.store.save(checkpoint, this.now());
    }

    // -- publish ------------------------------------------------------------
    if (signal.aborted) return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
    await this.stage(checkpoint, 'opening_prs', 'Opening pull requests');
    const blockedBy: string[] = [];
    for (const repositoryId of Object.keys(worktrees)) {
      const problem = await this.publishRepository(
        checkpoint,
        repositoryId,
        worktrees,
        verification[repositoryId] ?? []
      );
      if (problem) blockedBy.push(problem);
    }

    // Feature1 moves the artifact to Testing only when every repository has
    // a verified result, and refuses the call otherwise — so the worker
    // decides here rather than being told.
    const unfinished = execution.repositories.filter(
      (r) => !this.deps.store.repository(checkpoint, r.id).reported
    );
    if (unfinished.length > 0) {
      return this.finish(
        checkpoint,
        'failed',
        `${unfinished.length} of ${execution.repositories.length} repositories did not finish. ` +
          blockedBy.join(' ')
      );
    }
    return this.finish(checkpoint, 'ready_for_testing', this.summaryFor(checkpoint));
  }

  /**
   * How one story is built and judged.
   *
   * `work` is the agent; `check` is the repositories' own suites, run by the
   * worker. They are separate so that the agent finishing is never what
   * makes a story done.
   */
  private unitDriver(run: {
    checkpoint: ExecutionCheckpoint;
    worktrees: Record<string, string>;
    units: Snapshot[];
    questionsFile: string;
    checks: RepositoryChecks;
    signal: AbortSignal;
    /** Check only what each unit changed; the full suite runs at the end. */
    quick?: boolean;
  }): UnitDriver<Snapshot, Ending> {
    const { checkpoint, worktrees, units, questionsFile, checks, signal, quick } = run;
    // Where each unit started, per repository: its quick checks cover what it changed since.
    const startedAt = new Map<string, Record<string, string>>();
    const { execution } = checkpoint;
    const stop = async (ending: Promise<Ending>) => ({ kind: 'stop' as const, stop: await ending });
    const cancelled = () => stop(this.finish(checkpoint, 'cancelled', 'Cancelled part-way'));
    // Which repositories each unit has changed, accumulated across its
    // attempts: a repair may touch a repository the first attempt did not, and
    // the check has to cover everything this story has now altered.
    const touchedByUnit = new Map<string, Set<string>>();
    const noteTouched = (unit: Snapshot, repositoryIds: string[]) => {
      const seen = touchedByUnit.get(unit.id) ?? new Set<string>();
      for (const id of repositoryIds) seen.add(id);
      touchedByUnit.set(unit.id, seen);
    };

    return {
      work: async (unit, attempt) => {
        if (signal.aborted) return cancelled();
        const label = unitLabel(unit);
        const grouped = units.some((u) => membersOf(u).length > 1);
        const position = `${grouped ? 'group ' : ''}${units.indexOf(unit) + 1} of ${units.length}`;
        if (quick && !startedAt.has(unit.id)) {
          const heads: Record<string, string> = {};
          for (const [repositoryId, tree] of Object.entries(worktrees)) {
            const head = await this.deps.git.headCommit(tree).catch(() => null);
            if (head) heads[repositoryId] = head;
          }
          startedAt.set(unit.id, heads);
        }
        // Both are the implementing stage as far as Feature1 is concerned: a
        // stage may not move backwards, and fixing a story is still building it.
        await this.stage(
          checkpoint,
          'implementing',
          attempt.number === 1
            ? `Building ${label} (${position})`
            : `Fixing ${label} after its checks failed (attempt ${attempt.number} of ${attempt.of})`
        );

        // Asked for each run, not once: a long feature outlives a token, and
        // the session holds whichever one the last heartbeat brought.
        const planningMcp = this.deps.credentials?.agentMcp() ?? null;
        const guidance = readGuidance(this.deps.layout.root);
        const brief = {
          execution,
          worktrees,
          questionsFile,
          unit,
          planningContext: Boolean(planningMcp),
          ...(guidance ? { guidance } : {}),
        };
        const outcome = await this.deps.agent.run({
          kind: this.deps.agentKind,
          ...(this.deps.agentModel ? { model: this.deps.agentModel } : {}),
          step: `${unit.code ?? unit.id} · ${attempt.failure === undefined ? 'build' : `fix ${attempt.number}`}`,
          prompt:
            attempt.failure === undefined
              ? buildPrompt(brief)
              : buildRepairPrompt(brief, {
                  failure: attempt.failure,
                  attempt: attempt.number,
                  of: attempt.of,
                }),
          cwd: this.deps.layout.executionDir(execution.tenant_id, execution.id),
          agentDir: this.deps.layout.agentDir(execution.tenant_id, execution.id),
          questionsFile,
          ...(planningMcp ? { mcp: { url: planningMcp.url, token: planningMcp.token } } : {}),
          signal,
        });
        if (outcome.cancelled || signal.aborted) return cancelled();
        if (outcome.questions.length > 0) {
          // Feature1 takes one message, and a person reads it. Numbered, so
          // the answer can address them one at a time. What the agent wrote
          // before asking is committed and pushed to this build's branch
          // first: the checkouts are removed when the run ends, and a build
          // that stopped to ask used to take its work with it (16 Dec, a
          // three-attempt rework lost that way).
          noteTouched(unit, await this.commitUnit(checkpoint, worktrees, unit));
          this.deps.store.save(checkpoint, this.now());
          const kept = await this.keepBlockedWork(checkpoint, worktrees);
          const asked = outcome.questions.map((q, i) => `${i + 1}. ${q}`).join(' ');
          return stop(this.blocked(checkpoint, kept ? `${asked} ${kept}` : asked));
        }
        if (outcome.code !== 0 || outcome.timedOut) {
          // An agent that crashed or ran out of time did not finish the unit.
          // It used to be logged and then counted as done anyway — verified,
          // handed over half-built, and never attempted again on a reclaim.
          // What it did write is committed, so the next attempt builds on it,
          // and the unit stays open for that attempt. The tail stays on the
          // worker for the operator; it is never reported.
          this.log(`${execution.id}: agent exited ${outcome.code} on ${label}: ${outcome.tail}`);
          noteTouched(unit, await this.commitUnit(checkpoint, worktrees, unit));
          this.deps.store.save(checkpoint, this.now());
          const why = outcome.timedOut
            ? 'ran out of time'
            : `stopped with exit code ${outcome.code ?? 'unknown'}`;
          // The tail is the last few thousand characters; a long final message
          // from the agent pushes the refusal out of it, so look further back too.
          const limit = outcome.timedOut
            ? null
            : (usageLimitIn(outcome.tail) ?? usageLimitIn((outcome.output ?? '').slice(-200_000)));
          return stop(
            this.finish(
              checkpoint,
              'failed',
              limit
                ? usageLimitMessage(limit, label)
                : `The coding agent ${why} while building ${label}.`
            )
          );
        }
        for (const setting of requestedLinkSettings(outcome.tail)) {
          this.log(`link setting: ${setting.key}=${setting.value}`);
        }
        const notes = readNotes(notesFileFor(questionsFile), (t) => this.deps.redactor.redact(t));
        if (notes) checkpoint.prNotes = notes;
        const sameCause = reportedSameCause(outcome.tail);
        if (sameCause.length) {
          checkpoint.sameCause = mergeSameCause(checkpoint.sameCause, sameCause);
          for (const line of sameCause) this.log(`same cause: ${line}`);
        }
        noteTouched(unit, await this.commitUnit(checkpoint, worktrees, unit));
        return { kind: 'done' };
      },

      check: async (unit) => {
        const failures: Array<{ repositoryName: string; result: VerificationResult }> = [];
        // Only the repositories this story changed. Checking all of them made
        // the first story answer for the state of the whole product: a
        // repository already red at its base commit — a flake, a missing
        // fixture, a suite that was broken before any of this started — failed
        // US-01, and every repair attempt was spent telling the agent to fix
        // something buildRepairPrompt also tells it is not its to fix. The
        // execution then ended naming the wrong cause, with the later stories
        // never built. A whole-repository failure is still caught, in the
        // verify stage, where it is reported against the repository.
        const touched = touchedByUnit.get(unit.id) ?? new Set<string>();
        for (const repositoryId of Object.keys(worktrees)) {
          if (!touched.has(repositoryId)) continue;
          if (signal.aborted) return cancelled();
          const since = quick ? startedAt.get(unit.id)?.[repositoryId] : undefined;
          const tree = worktrees[repositoryId];
          const changed =
            since && tree
              ? await this.deps.git
                  .changedBetween(tree, since, await this.deps.git.headCommit(tree))
                  .catch(() => undefined)
              : undefined;
          const results = await checks.verify(
            repositoryId,
            worktrees,
            signal,
            since ? { since, ...(changed ? { changed } : {}) } : undefined
          );
          const repositoryName = authorisedRepository(execution, repositoryId).name;
          // Checks found but none could start. Not a pass: a story counted as
          // checked when nothing ran would go to the next, and the next, and
          // the build would only find out at the end. Stop here, saying why.
          const found = results.filter((r) => !r.stepId.startsWith('none-'));
          if (found.length > 0 && found.every((r) => r.outcome === 'unavailable')) {
            const why = found[0]?.reason ?? 'the command could not be started';
            return stop(
              this.finish(
                checkpoint,
                'failed',
                `The checks for ${repositoryName} could not run after ${unitLabel(unit)}: ${why}.`
              )
            );
          }
          for (const result of results) {
            // Only what ran and said no. A repository with nothing to run is
            // not something another attempt can fix, and is dealt with where
            // it always was: it cannot be handed over.
            if (result.outcome === 'failed' && !result.optional) {
              failures.push({ repositoryName, result });
            }
          }
        }
        if (signal.aborted) return cancelled();
        if (failures.length === 0) return { kind: 'passed' };
        this.log(
          `${execution.id}: ${unitLabel(unit)} failed ${failures.length} check(s): ` +
            failures.map((f) => `${f.repositoryName} ${f.result.name}`).join(', ')
        );
        return {
          kind: 'failed',
          failure: failureBrief(failures),
          reportable: failureSummary(failures),
        };
      },
    };
  }

  /** Move to a stage. Throws CancellationRequested if somebody cancelled. */
  private async stage(
    checkpoint: ExecutionCheckpoint,
    state: ExecutionState,
    message: string
  ): Promise<void> {
    this.log(`${checkpoint.execution.id} → ${state}: ${message}`);
    checkpoint.lastMessage = message;
    await this.say(checkpoint, { state, message: this.deps.redactor.line(message, 2000) });
  }

  /**
   * The repository's checks on the commit this build started from, in a
   * checkout of their own beside the build's, then taken away. Null when
   * there is no base to check.
   */
  private async checksOnBase(
    checkpoint: ExecutionCheckpoint,
    repositoryId: string,
    signal: AbortSignal
  ): Promise<VerificationResult[] | null> {
    const { execution } = checkpoint;
    const repo = authorisedRepository(execution, repositoryId);
    const row = this.deps.store.repository(checkpoint, repositoryId);
    const commit = row.baseCommit ?? (await this.deps.git.baseCommit(execution.tenant_id, repo));
    if (!commit) return null;
    const dir = path.join(
      this.deps.layout.executionDir(execution.tenant_id, execution.id),
      'base',
      repositoryId
    );
    this.log(
      `${repo.name}: a check failed; running the checks on the base commit ${commit.slice(0, 12)} to compare`
    );
    try {
      await this.deps.git.commitCheckout(execution.tenant_id, repo, commit, dir);
      return await this.deps.verifier.verifyRepository(repositoryId, {
        worktrees: { [repositoryId]: dir },
        signal,
      });
    } finally {
      await this.deps.git
        .removeCheckout(execution.tenant_id, repositoryId, dir)
        .catch(() => undefined);
    }
  }

  /**
   * Commit whatever the agent left uncommitted, per repository.
   *
   * Note what this does NOT decide: whether the repository changed. The
   * agent is told not to commit, and mostly does not, but an agent that
   * commits anyway leaves a clean working tree — and reading "clean" as
   * "nothing happened" reported `no_changes` for a repository with real
   * work in it, skipped its pull request, and claimed base and head were
   * the same commit when they were not. That question is answered from the
   * branch instead, in `changedSince`.
   *
   * A commit that fails is recorded against the repository rather than
   * logged and forgotten, for the same reason: work that is not committed
   * is not on the branch, and the honest outcome is a repository that did
   * not finish.
   */
  private async commitUnit(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>,
    unit: Snapshot
  ): Promise<string[]> {
    this.assertLive('committing');
    // Which repositories this unit actually changed. Returned because the
    // per-unit check uses it to decide what to run: a repository the story
    // never opened cannot have been broken by it.
    const touched: string[] = [];
    for (const [repositoryId, tree] of Object.entries(worktrees)) {
      const row = this.deps.store.repository(checkpoint, repositoryId);
      try {
        const { paths, withheld } = await this.deps.git.uncommitted(tree);
        // Said out loud. A file skipped for looking like a credential is a
        // decision somebody should know was made on their behalf — silently
        // leaving it out is how an agent's work appears to be missing.
        if (withheld.length > 0) {
          row.withheld = [...new Set([...(row.withheld ?? []), ...withheld])];
          this.log(
            `${repositoryId}: not committing ${withheld.length} file(s) that look like ` +
              `credentials — ${withheld.join(', ')}`
          );
        }
        if (paths.length === 0) continue;
        // Before the commit, not after: the files are in the worktree either
        // way, so the checks see this story's work whether committing it
        // succeeded or not, and a failed commit is exactly when the checks
        // should still run.
        touched.push(repositoryId);
        const sha = await this.deps.git.commit(
          tree,
          commitMessageFor(checkpoint.execution, unit),
          paths
        );
        if (sha) row.headCommit = sha;
      } catch (error) {
        row.error = `Could not commit the work in this repository: ${this.deps.redactor.line(
          gitFailureText(error)
        )}`;
        this.log(`${repositoryId}: ${row.error}`);
      }
    }
    this.deps.store.save(checkpoint, this.now());
    return touched;
  }

  /**
   * Does this branch hold anything the base does not?
   *
   * Asked of git rather than inferred from the working tree, so it is true
   * whoever made the commits — the worker, or an agent that ignored the
   * instruction not to.
   */
  /**
   * Push what a build that stopped to ask has committed, so it is not lost
   * when the checkouts are removed. Only this build's own branch, never a
   * pull request's branch and never the base: nothing is opened or reported,
   * and the work is not verified. Returns one sentence naming where the work
   * is, or '' when there was nothing to keep. Never throws: a push that fails
   * is logged and the question still goes out.
   */
  private async keepBlockedWork(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>
  ): Promise<string> {
    const { execution } = checkpoint;
    const branch = executionBranch(execution.id);
    const kept: string[] = [];
    for (const [repositoryId, tree] of Object.entries(worktrees)) {
      try {
        const repo = authorisedRepository(execution, repositoryId);
        const row = this.deps.store.repository(checkpoint, repositoryId);
        const baseCommit =
          row.baseCommit ?? (await this.deps.git.baseCommit(execution.tenant_id, repo));
        if (!(await this.changedSince(tree, baseCommit))) continue;
        this.assertLive(`keeping the work in ${repo.name}`);
        await this.deps.git.push(tree, branch, repo.base_branch);
        kept.push(repo.name);
      } catch (err) {
        // A superseded attempt must stop, not carry on to report a question.
        if (err instanceof StaleAttemptError) throw err;
        this.log(
          `${execution.id}: could not keep the work in ${repositoryId} before stopping: ` +
            (err instanceof Error ? err.message : String(err))
        );
      }
    }
    if (kept.length === 0) return '';
    return (
      `The work so far is kept, not checked, on branch ${branch} in ${kept.join(', ')}; ` +
      'no pull request was opened.'
    );
  }

  private async changedSince(tree: string, baseCommit: string): Promise<boolean> {
    const head = await this.deps.git.headCommit(tree);
    return head !== baseCommit;
  }

  /**
   * Ask the agent how to build a feature's stories: which go together, and
   * which wait on which (buildPlan.ts). Read-only for the agent; whatever it
   * writes, the plan is checked, and the plain one used when it does not hold.
   */
  private async planBuild(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>,
    stories: Snapshot[],
    questionsFile: string,
    signal: AbortSignal
  ): Promise<BuildPlan> {
    const { execution } = checkpoint;
    const planFile = path.join(
      this.deps.layout.agentDir(execution.tenant_id, execution.id),
      'mvpfy-plan.json'
    );
    await this.stage(
      checkpoint,
      'implementing',
      `Planning how to build its ${stories.length} stories`
    );
    try {
      const outcome = await this.askAgent(
        checkpoint,
        worktrees,
        [execution.snapshot],
        questionsFile,
        signal,
        'plan',
        (ctx) => buildPlanPrompt(ctx, planFile)
      );
      if (outcome.cancelled || signal.aborted) {
        return fallbackPlan(stories, 'Planning was cancelled.');
      }
      const plan = readPlan(readPlanFile(planFile), stories);
      if (plan.note)
        this.log(
          `${execution.id}: build plan not usable (${plan.note}); building in Feature1's order`
        );
      return plan;
    } catch (error) {
      if (error instanceof CancellationRequested || error instanceof StaleAttemptError) throw error;
      return fallbackPlan(stories, `Planning failed: ${(error as Error).message}`);
    }
  }

  // -- the file-by-file build (MVPFY_BUILD_MODE=files) -------------------------

  /**
   * The file plan for this execution, made once; null when the mode is off,
   * when this is not a feature, or when the plan did not hold — and then the
   * build goes on exactly as it would without the mode.
   */
  private async filePlanFor(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>,
    stories: Snapshot[],
    signal: AbortSignal
  ): Promise<FilePlan | null> {
    const { execution } = checkpoint;
    if (this.deps.buildMode !== 'files') return null;
    if ((execution.snapshot.stories ?? []).length === 0) return null;
    if (checkpoint.filePlan) return 'unusable' in checkpoint.filePlan ? null : checkpoint.filePlan;
    if (signal.aborted) return null;
    const result = await this.planFiles(checkpoint, worktrees, stories, signal);
    checkpoint.filePlan = result.ok ? result.plan : { unusable: result.note };
    this.deps.store.save(checkpoint, this.now());
    if (!result.ok) {
      this.log(`${execution.id}: file plan not usable (${result.note}); building the grouped way`);
      return null;
    }
    const { plan } = result;
    for (const note of plan.notes) this.log(`file plan: ${note}`);
    // One line, read by mvpfy cloud beside the build, as the grouped plan's is.
    this.deps.log?.(
      `file plan: ${this.deps.redactor.redact(
        JSON.stringify({
          contracts: plan.contracts.map((c) => `${c.name} · ${c.file}`),
          files: plan.files.map((f) => ({ file: f.file, changes: f.changes })),
        })
      )}`
    );
    return plan;
  }

  /** The agent, in a folder of its own, so runs side by side do not share files. */
  private async askAgentAlone(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>,
    job: { step: string; folder: string; unit: Snapshot; signal: AbortSignal },
    prompt: (ctx: Parameters<typeof buildPrompt>[0]) => string
  ) {
    const { execution } = checkpoint;
    const agentDir = path.join(
      this.deps.layout.agentDir(execution.tenant_id, execution.id),
      'jobs',
      job.folder.replace(/[^A-Za-z0-9_.-]/g, '_')
    );
    fs.mkdirSync(agentDir, { recursive: true });
    const questionsFile = path.join(agentDir, 'mvpfy-questions.md');
    const planningMcp = this.deps.credentials?.agentMcp() ?? null;
    const guidance = readGuidance(this.deps.layout.root);
    const outcome = await this.deps.agent.run({
      kind: this.deps.agentKind,
      ...(this.deps.agentModel ? { model: this.deps.agentModel } : {}),
      step: job.step,
      prompt: prompt({
        execution,
        worktrees,
        questionsFile,
        unit: job.unit,
        planningContext: Boolean(planningMcp),
        ...(guidance ? { guidance } : {}),
      }),
      cwd: this.deps.layout.executionDir(execution.tenant_id, execution.id),
      agentDir,
      questionsFile,
      ...(planningMcp ? { mcp: { url: planningMcp.url, token: planningMcp.token } } : {}),
      signal: job.signal,
    });
    return { outcome, questionsFile };
  }

  /**
   * Plan: name the shared pieces, then every story's file changes at the
   * same time, then merge them into a queue per file (filePlan.ts). All of
   * it read-only for the agents, and none of it trusted.
   */
  private async planFiles(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>,
    stories: Snapshot[],
    signal: AbortSignal
  ): Promise<FilePlanResult> {
    const { execution } = checkpoint;
    const agentDir = this.deps.layout.agentDir(execution.tenant_id, execution.id);
    const repos = execution.repositories
      .filter((r) => worktrees[r.id])
      .map((r) => ({ id: r.id, name: r.name }));
    const width = Math.max(1, this.deps.fileConcurrency ?? DEFAULT_FILE_CONCURRENCY);
    try {
      await this.stage(
        checkpoint,
        'implementing',
        `Naming the pieces its ${stories.length} stories share`
      );
      const contractsFile = path.join(agentDir, 'files-plan', 'contracts.json');
      fs.mkdirSync(path.dirname(contractsFile), { recursive: true });
      const named = await this.askAgentAlone(
        checkpoint,
        worktrees,
        { step: 'contracts', folder: 'contracts', unit: execution.snapshot, signal },
        (ctx) => buildContractsPrompt(ctx, contractsFile)
      );
      if (named.outcome.cancelled || signal.aborted)
        return { ok: false, note: 'Planning was cancelled.' };
      const contracts = readContracts(readJsonFile(contractsFile), repos, stories);
      await this.stage(
        checkpoint,
        'implementing',
        `Planning its ${stories.length} stories file by file, ${Math.min(width, stories.length)} at a time`
      );
      const results: Array<ReturnType<typeof readStoryChanges>> = new Array(stories.length);
      let next = 0;
      const lane = async () => {
        while (next < stories.length && !signal.aborted) {
          const index = next++;
          const story = stories[index]!;
          const file = storyPlanFile(agentDir, storyKey(story));
          await this.askAgentAlone(
            checkpoint,
            worktrees,
            {
              step: `${storyKey(story)} · plan files`,
              folder: `plan-${storyKey(story)}`,
              unit: story,
              signal,
            },
            (ctx) => buildStoryFilesPrompt(ctx, story, contracts, file)
          );
          results[index] = readStoryChanges(readJsonFile(file), story, repos);
        }
      };
      await Promise.all(Array.from({ length: Math.min(width, stories.length) }, lane));
      if (signal.aborted) return { ok: false, note: 'Planning was cancelled.' };
      const perStory: Parameters<typeof mergeFilePlans>[1] = [];
      for (const [index, result] of results.entries()) {
        if (!result) return { ok: false, note: `${storyKey(stories[index]!)} was not planned.` };
        if (!result.ok) return { ok: false, note: result.note };
        perStory.push({ story: storyKey(stories[index]!), changes: result.changes });
      }
      return mergeFilePlans(contracts, perStory);
    } catch (error) {
      if (error instanceof CancellationRequested || error instanceof StaleAttemptError) throw error;
      return { ok: false, note: `Planning failed: ${(error as Error).message}` };
    }
  }

  /**
   * Implement, then integrate. One file is the unit: its queue is taken one
   * change at a time, files side by side (shared/fileQueue.ts). Each change is
   * one agent run told to write that file and its unit test only, judged by
   * that unit test, and committed by the worker on its own. Once every queue
   * is empty, every unit test and every test importing a changed file run
   * together; the full suite follows, as in the grouped build.
   *
   * Returns what runUnits returns, so execute() treats both builds alike.
   */
  private async buildByFile(run: {
    checkpoint: ExecutionCheckpoint;
    worktrees: Record<string, string>;
    plan: FilePlan;
    stories: Snapshot[];
    checks: RepositoryChecks;
    signal: AbortSignal;
  }): Promise<UnitRunOutcome<Snapshot, Ending>> {
    const { checkpoint, worktrees, plan, stories, signal } = run;
    const { execution } = checkpoint;
    const byId = new Map(plan.changes.map((c) => [c.id, c]));
    const storyOf = (change: FileChange): Snapshot =>
      stories.find((s) => storyKey(s) === change.story) ?? execution.snapshot;
    const fileIndex = new Map(plan.files.map((f, i) => [f.key, i]));
    const queueOf = new Map(plan.files.map((f) => [f.key, f]));
    checkpoint.completedChanges ??= [];
    // One commit at a time: git has one index.
    let committing: Promise<unknown> = Promise.resolve();
    const serially = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = committing.then(fn, fn);
      committing = next.catch(() => undefined);
      return next;
    };
    // Files held by changes in progress, so one job's leftovers are told apart from another's work.
    const active = new Map<string, string[]>();
    type Stop = () => Promise<Ending>;
    const cancelled: Stop = () => this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
    const placeOf = (change: FileChange) => {
      const key = fileKey(change.repository, change.file);
      const queue = queueOf.get(key)!;
      return (
        `file ${fileIndex.get(key)! + 1} of ${plan.files.length} · ${change.file} · ` +
        `change ${queue.changes.indexOf(change.id) + 1} of ${queue.changes.length}`
      );
    };

    const commitChange = (change: FileChange) =>
      serially(async () => {
        this.assertLive('committing');
        const tree = worktrees[change.repository];
        if (!tree) return;
        const row = this.deps.store.repository(checkpoint, change.repository);
        const mine = [change.file, ...(change.test ? [change.test.file] : [])];
        try {
          const { paths } = await this.deps.git.uncommitted(tree);
          const owned = paths.filter((p) => mine.includes(p));
          const othersHeld = new Set([...active.values()].flat());
          const stray = paths.filter((p) => !mine.includes(p) && !othersHeld.has(p));
          if (stray.length) {
            this.log(
              `${change.id}: changed ${stray.length} file(s) outside its own, left for the end: ` +
                stray.slice(0, 10).join(', ')
            );
          }
          if (owned.length === 0) return;
          const sha = await this.deps.git.commit(
            tree,
            `${change.story}: ${change.file}${change.symbol ? ` (${change.symbol})` : ''}\n\n` +
              `${change.summary.replace(/\s+/g, ' ').slice(0, 300)}\n\n` +
              `mvpfy-change: ${change.id}\nmvpfy-execution: ${execution.id}`,
            owned
          );
          if (sha) row.headCommit = sha;
        } catch (error) {
          row.error = `Could not commit the work in this repository: ${this.deps.redactor.line(
            gitFailureText(error)
          )}`;
          this.log(`${change.repository}: ${row.error}`);
        }
        this.deps.store.save(checkpoint, this.now());
      });

    const items = plan.order.map((id) => {
      const change = byId.get(id)!;
      return {
        id,
        queue: fileKey(change.repository, change.file),
        locks: [
          fileKey(change.repository, change.file),
          ...(change.test ? [fileKey(change.repository, change.test.file)] : []),
        ],
        waitsFor: change.waitsFor,
        change,
      };
    });
    type Item = (typeof items)[number];

    const outcome = await runFileQueue<Item, Stop>(
      items,
      {
        work: async ({ change }, attempt) => {
          if (signal.aborted) return { kind: 'stop', stop: cancelled };
          const place = placeOf(change);
          await this.stage(
            checkpoint,
            'implementing',
            attempt.number === 1
              ? `Building ${place}`
              : `Fixing ${change.id} in ${change.file} after its unit test failed (attempt ${attempt.number} of ${attempt.of})`
          );
          const tree = worktrees[change.repository] ?? '';
          const queue = queueOf.get(fileKey(change.repository, change.file))!;
          const info = {
            contracts: plan.contracts,
            provided: change.needs.map((name) => {
              const owner = plan.changes.find((c) => c.provides.some((p) => p.name === name));
              const contract = plan.contracts.find((c) => c.name === name);
              const signature =
                owner?.provides.find((p) => p.name === name)?.signature ??
                contract?.signature ??
                '';
              return {
                name,
                signature,
                file: owner?.file ?? contract?.file ?? 'already in the code',
              };
            }),
            neighbours: tree ? neighbourCode(tree, change.neighbours) : '',
            place,
            earlier: queue.changes
              .slice(0, queue.changes.indexOf(change.id))
              .map((id) => byId.get(id)!),
          };
          active.set(change.id, [change.file, ...(change.test ? [change.test.file] : [])]);
          try {
            const { outcome: ran, questionsFile } = await this.askAgentAlone(
              checkpoint,
              worktrees,
              {
                step: `${change.id} · ${attempt.failure === undefined ? 'build' : `fix ${attempt.number}`}`,
                folder: `${change.id}-${attempt.number}`,
                unit: storyOf(change),
                signal,
              },
              (ctx) =>
                attempt.failure === undefined
                  ? buildFileChangePrompt(ctx, change, info)
                  : buildFileRepairPrompt(ctx, change, info, {
                      failure: attempt.failure,
                      attempt: attempt.number,
                      of: attempt.of,
                    })
            );
            if (ran.cancelled || signal.aborted) return { kind: 'stop', stop: cancelled };
            const notes = readNotes(notesFileFor(questionsFile), (t) =>
              this.deps.redactor.redact(t)
            );
            if (notes)
              checkpoint.prNotes = [checkpoint.prNotes, notes].filter(Boolean).join('\n\n');
            if (ran.questions.length > 0) {
              await commitChange(change);
              const asked = ran.questions.map((q, i) => `${i + 1}. ${q}`).join(' ');
              return {
                kind: 'stop',
                stop: async () => {
                  const kept = await this.keepBlockedWork(checkpoint, worktrees);
                  return this.blocked(checkpoint, kept ? `${asked} ${kept}` : asked);
                },
              };
            }
            if (ran.code !== 0 || ran.timedOut) {
              this.log(`${execution.id}: agent exited ${ran.code} on ${change.id}: ${ran.tail}`);
              await commitChange(change);
              const why = ran.timedOut
                ? 'ran out of time'
                : `stopped with exit code ${ran.code ?? 'unknown'}`;
              const label = `${change.id} (${change.file})`;
              const limit = ran.timedOut
                ? null
                : (usageLimitIn(ran.tail) ?? usageLimitIn((ran.output ?? '').slice(-200_000)));
              return {
                kind: 'stop',
                stop: () =>
                  this.finish(
                    checkpoint,
                    'failed',
                    limit
                      ? usageLimitMessage(limit, label)
                      : `The coding agent ${why} while building ${label}.`
                  ),
              };
            }
            await commitChange(change);
            return { kind: 'done' };
          } finally {
            active.delete(change.id);
          }
        },
        check: async ({ change }) => {
          if (!change.test) return { kind: 'passed' };
          if (signal.aborted) return { kind: 'stop', stop: cancelled };
          const result = await this.deps.verifier.runStep(
            {
              id: `unit-${change.id}`,
              kind: 'test',
              name: `unit test ${change.test.file}`,
              command: testCommand(change.test),
              repositoryId: change.repository,
            },
            worktrees[change.repository],
            { signal }
          );
          if (result.outcome === 'passed') return { kind: 'passed' };
          if (result.outcome !== 'failed') {
            // Not a pass, and not the change's fault either: the run at the
            // end, with every test together, is where it counts.
            this.log(
              `${change.id}: its unit test did not run (${result.reason ?? result.summary})`
            );
            return { kind: 'passed' };
          }
          const repositoryName = authorisedRepository(execution, change.repository).name;
          const failures = [{ repositoryName, result }];
          return {
            kind: 'failed',
            failure: failureBrief(failures),
            reportable: failureSummary(failures),
          };
        },
      },
      {
        isDone: ({ id }) => checkpoint.completedChanges!.includes(id),
        markDone: ({ id }) => {
          if (!checkpoint.completedChanges!.includes(id)) checkpoint.completedChanges!.push(id);
          this.deps.store.save(checkpoint, this.now());
        },
      },
      {
        maxAttempts: this.deps.unitAttempts ?? DEFAULT_UNIT_ATTEMPTS,
        concurrency: this.deps.fileConcurrency ?? DEFAULT_FILE_CONCURRENCY,
      }
    );

    const last = stories[stories.length - 1] ?? execution.snapshot;
    if (outcome.kind === 'stopped') {
      return { kind: 'stopped', unit: storyOf(outcome.unit.change), stop: await outcome.stop() };
    }
    if (outcome.kind === 'exhausted') {
      const { change } = outcome.unit;
      return {
        kind: 'exhausted',
        unit: {
          ...storyOf(change),
          id: change.id,
          code: change.id,
          title: `${change.file}, its unit test`,
        },
        attempts: outcome.attempts,
        failure: outcome.failure,
        ...(outcome.reportable ? { reportable: outcome.reportable } : {}),
      };
    }
    if (outcome.kind === 'stuck') {
      return {
        kind: 'stopped',
        unit: last,
        stop: await this.finish(
          checkpoint,
          'failed',
          `${outcome.waiting.length} planned change(s) could never start: ` +
            `${outcome.waiting
              .slice(0, 5)
              .map((w) => w.id)
              .join(', ')}. The work so far is kept; no pull request was opened.`
        ),
      };
    }
    for (const story of stories) {
      if (!checkpoint.completedUnits.includes(story.id)) checkpoint.completedUnits.push(story.id);
    }
    // Whatever an agent wrote outside its own file, committed now that nobody is writing.
    await this.commitUnit(checkpoint, worktrees, last);

    const integrated = await this.integrateByFile(checkpoint, worktrees, plan, last, signal);
    if (integrated !== 'passed') return { kind: 'stopped', unit: last, stop: integrated };
    return { kind: 'completed' };
  }

  /**
   * Every planned unit test, and every test that imports a file the build
   * changed, run together on the whole feature. A failure goes to the agent
   * with the whole feature in view, a bounded number of times.
   */
  private async integrateByFile(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>,
    plan: FilePlan,
    last: Snapshot,
    signal: AbortSignal
  ): Promise<'passed' | Ending> {
    const { execution } = checkpoint;
    const steps: Array<{ repositoryId: string; command: string; name: string }> = [];
    for (const [repositoryId, tree] of Object.entries(worktrees)) {
      const planned = plan.changes.filter((c) => c.repository === repositoryId && c.test);
      const seen = new Set<string>();
      const add = (test: NonNullable<FileChange['test']>, why: string) => {
        if (seen.has(test.file)) return;
        seen.add(test.file);
        steps.push({ repositoryId, command: testCommand(test), name: `${why} ${test.file}` });
      };
      for (const c of planned) add(c.test!, 'unit test');
      const base = this.deps.store.repository(checkpoint, repositoryId).baseCommit;
      if (!base) continue;
      const head = await this.deps.git.headCommit(tree).catch(() => base);
      if (head === base) continue;
      const changed = await this.deps.git
        .changedBetween(tree, base, head)
        .catch(() => [] as string[]);
      for (const file of importingTests(tree, changed)) {
        if (seen.has(file)) continue;
        // Run the way this repository's planned tests run, nearest folder first.
        const like = planned
          .map((c) => c.test!)
          .filter(
            (t) =>
              (t.dir === '' || file.startsWith(`${t.dir}/`)) &&
              path.extname(t.file) === path.extname(file)
          )
          .sort((a, b) => b.dir.length - a.dir.length)[0];
        if (!like) {
          this.log(
            `${repositoryId}: ${file} imports a changed file; no planned runner fits it, so the full suite has to cover it`
          );
          continue;
        }
        add({ ...like, file, asserts: '' }, 'imports a changed file:');
      }
    }
    if (steps.length === 0) return 'passed';
    const failing = async () => {
      const out: Array<{ repositoryName: string; result: VerificationResult }> = [];
      for (const step of steps) {
        if (signal.aborted) break;
        const result = await this.deps.verifier.runStep(
          { id: `integrate-${out.length}`, kind: 'test', ...step },
          worktrees[step.repositoryId],
          { signal }
        );
        if (result.outcome === 'failed') {
          out.push({
            repositoryName: authorisedRepository(execution, step.repositoryId).name,
            result,
          });
        } else if (result.outcome !== 'passed') {
          this.log(`${step.name} did not run: ${result.reason ?? result.summary}`);
        }
      }
      return out;
    };
    await this.stage(
      checkpoint,
      'implementing',
      `Running ${steps.length} unit and importing tests together on the whole feature`
    );
    let failures = await failing();
    for (let attempt = 1; failures.length > 0 && attempt <= FULL_CHECK_REPAIRS; attempt += 1) {
      if (signal.aborted) return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
      this.log(
        `${execution.id}: tests failed together (${failures.map((f) => `${f.repositoryName} ${f.result.name}`).join(', ')})`
      );
      await this.stage(
        checkpoint,
        'implementing',
        `Fixing the tests that fail together (attempt ${attempt} of ${FULL_CHECK_REPAIRS})`
      );
      const whole: Snapshot = {
        ...execution.snapshot,
        id: `group:${execution.snapshot.id}`,
        stories: execution.snapshot.stories ?? [],
      };
      const { outcome } = await this.askAgentAlone(
        checkpoint,
        worktrees,
        { step: `integrate ${attempt}`, folder: `integrate-${attempt}`, unit: whole, signal },
        (ctx) =>
          buildRepairPrompt(ctx, {
            failure:
              'The feature was built file by file, and each change passed its own unit test. Run ' +
              'together on the whole feature, these tests did not pass:\n\n' +
              failureBrief(failures),
            attempt,
            of: FULL_CHECK_REPAIRS,
          })
      );
      if (outcome.cancelled || signal.aborted)
        return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
      await this.commitUnit(checkpoint, worktrees, last);
      failures = await failing();
    }
    if (failures.length === 0) return 'passed';
    return this.finish(
      checkpoint,
      'failed',
      `Tests still failed once every file change was put together: ${this.deps.redactor.line(
        failureSummary(failures),
        600
      )} The work so far is kept for a retry; no pull request was opened.`
    );
  }

  /**
   * The full suite on everything the build changed, once every unit is built
   * and passed its quick checks. A failure goes to the agent with the whole
   * feature in view, a bounded number of times; still failing, nothing is
   * published, as when a story's own checks cannot be made to pass.
   */
  private async checkWholeBuild(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>,
    units: Snapshot[],
    questionsFile: string,
    checks: RepositoryChecks,
    signal: AbortSignal
  ): Promise<'passed' | Ending> {
    const { execution } = checkpoint;
    const failing = async () => {
      const out: Array<{ repositoryName: string; result: VerificationResult }> = [];
      for (const repositoryId of Object.keys(worktrees)) {
        const row = this.deps.store.repository(checkpoint, repositoryId);
        const tree = worktrees[repositoryId];
        if (!tree || !row.baseCommit || !(await this.changedSince(tree, row.baseCommit))) continue;
        const repositoryName = authorisedRepository(execution, repositoryId).name;
        for (const result of await checks.verify(repositoryId, worktrees, signal)) {
          if (result.outcome === 'failed' && !result.optional) out.push({ repositoryName, result });
        }
      }
      return out;
    };
    await this.stage(checkpoint, 'implementing', 'Running the full checks on the whole feature');
    let failures = await failing();
    for (let attempt = 1; failures.length > 0 && attempt <= FULL_CHECK_REPAIRS; attempt += 1) {
      if (signal.aborted) return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
      this.log(
        `${execution.id}: the full checks failed (${failures.map((f) => `${f.repositoryName} ${f.result.name}`).join(', ')})`
      );
      await this.stage(
        checkpoint,
        'implementing',
        `Fixing the full checks on the whole feature (attempt ${attempt} of ${FULL_CHECK_REPAIRS})`
      );
      // The whole feature in view: every story, each to its own criteria.
      const whole: Snapshot = {
        ...execution.snapshot,
        id: `group:${execution.snapshot.id}`,
        stories: execution.snapshot.stories ?? [],
      };
      const outcome = await this.askAgent(
        checkpoint,
        worktrees,
        [whole],
        questionsFile,
        signal,
        `full checks ${attempt}`,
        (ctx) =>
          buildRepairPrompt(ctx, {
            failure:
              'Every story is built and passed the checks on what it changed. The full suite, run ' +
              'now on the whole feature, did not pass:\n\n' +
              failureBrief(failures),
            attempt,
            of: FULL_CHECK_REPAIRS,
          })
      );
      if (outcome.cancelled || signal.aborted)
        return this.finish(checkpoint, 'cancelled', 'Cancelled part-way');
      await this.commitUnit(checkpoint, worktrees, units[units.length - 1] ?? execution.snapshot);
      failures = await failing();
    }
    if (failures.length === 0) return 'passed';
    return this.finish(
      checkpoint,
      'failed',
      `The full checks still failed once the whole feature was built: ${this.deps.redactor.line(
        failureSummary(failures),
        600
      )} The work so far is kept for a retry; no pull request was opened.`
    );
  }

  /**
   * A repository's eval commands, on Feature1's latest cases when it gives
   * them (written over the repository's copy for the run, then put back), on
   * the repository's own otherwise. Nothing here fails the build: a fetch or
   * a write that goes wrong runs the repository's cases, as before.
   */
  private async runEvals(
    repositoryId: string,
    tree: string,
    latestCases: () => Promise<EvalCasesFetch>,
    signal: AbortSignal
  ): Promise<{ evals: VerificationResult[]; specVersion: number | null }> {
    if (!this.deps.evalCases || this.deps.verifier.evalSteps(repositoryId, tree).length === 0) {
      return {
        evals: await this.deps.verifier.runEvals(repositoryId, tree, signal),
        specVersion: null,
      };
    }
    const fetched = await latestCases();
    let restore: (() => void) | null = null;
    if (!fetched.ok) {
      this.log(`evals: using the repository's cases (Feature1 gave none: ${fetched.reason})`);
    } else {
      try {
        restore = placeCases(tree, fetched.cases);
        this.log(`evals: ${casesLine(fetched.cases)}`);
      } catch (error) {
        this.log(
          `evals: using the repository's cases (Feature1's could not be written: ${(error as Error).message})`
        );
      }
    }
    try {
      const evals = await this.deps.verifier.runEvals(repositoryId, tree, signal);
      return { evals, specVersion: restore && fetched.ok ? fetched.cases.version : null };
    } finally {
      if (restore) {
        try {
          restore();
        } catch (error) {
          this.log(`evals: Feature1's cases could not be put back: ${(error as Error).message}`);
        }
      }
    }
  }

  /** Feature1's latest cases, asked once per build; a throw is a reason. */
  private async fetchCases(): Promise<EvalCasesFetch> {
    try {
      return (await this.deps.evalCases?.latestEvalCases()) ?? { ok: false, reason: 'not asked' };
    } catch (error) {
      return { ok: false, reason: (error as Error).message || 'the request failed' };
    }
  }

  /**
   * Merge the latest base branch into one repository's finished branch.
   *
   * Only a branch with work on it and not yet pushed: one already pushed is
   * past the point where its head may change. A clean merge is done by the
   * worker; a conflicted one is handed to the agent with the files named,
   * then finished by the worker only when no conflict marker is left. When
   * it cannot be done the merge is abandoned and the branch handed over as
   * built — the pull request then says it needs a rebase, as it would have
   * before — rather than failing work that is otherwise finished.
   *
   * 'moved' when the branch now holds a newer base, so the base's checks
   * have to be asked again.
   */
  private async catchUp(
    checkpoint: ExecutionCheckpoint,
    repositoryId: string,
    worktrees: Record<string, string>,
    units: Snapshot[],
    questionsFile: string,
    checks: RepositoryChecks,
    signal: AbortSignal
  ): Promise<'unchanged' | 'moved' | 'cancelled'> {
    const { execution } = checkpoint;
    const row = this.deps.store.repository(checkpoint, repositoryId);
    const tree = worktrees[repositoryId];
    if (!tree || row.reported || row.pushed || row.error || !row.baseCommit) return 'unchanged';
    if (!(await this.changedSince(tree, row.baseCommit))) return 'unchanged';
    const repo = authorisedRepository(execution, repositoryId);
    const before = await this.deps.git.headCommit(tree);
    let merge: Awaited<ReturnType<Git['catchUp']>>;
    try {
      merge = await this.deps.git.catchUp(execution.tenant_id, repo, tree);
    } catch (error) {
      this.log(
        `${repo.name}: could not bring in the latest ${repo.base_branch}, handing over as built: ` +
          this.deps.redactor.line(
            gitFailureText(error)
          )
      );
      return 'unchanged';
    }
    if (merge.outcome === 'up_to_date') {
      if (merge.base === row.baseCommit) return 'unchanged';
      row.baseCommit = merge.base;
      this.deps.store.save(checkpoint, this.now());
      checks.forgetBase(repositoryId);
      return 'moved';
    }
    if (merge.outcome === 'conflicts') {
      await this.stage(
        checkpoint,
        'implementing',
        `Resolving conflicts with the latest ${repo.base_branch} in ${repo.name}`
      );
      this.log(`${repo.name}: conflicts with ${repo.base_branch} in ${merge.conflicts.join(', ')}`);
      const outcome = await this.askAgent(checkpoint, worktrees, units, questionsFile, signal, 'merge conflicts', (ctx) =>
        buildMergePrompt(ctx, {
          repositoryName: repo.name,
          baseBranch: repo.base_branch,
          worktree: tree,
          conflicts: merge.conflicts,
        })
      );
      if (outcome.cancelled || signal.aborted) return 'cancelled';
      const done = await this.deps.git.concludeMerge(tree, merge.conflicts, merge.base);
      if (!done.ok) {
        this.log(
          `${repo.name}: conflicts with ${repo.base_branch} were left in ${done.unresolved.join(', ')}; ` +
            'handing over as built'
        );
        return 'unchanged';
      }
    }
    const builtOn = row.baseCommit;
    row.baseCommit = merge.base;
    row.headCommit = await this.deps.git.headCommit(tree);
    this.deps.store.save(checkpoint, this.now());
    checks.forgetBase(repositoryId);
    this.log(`${repo.name}: brought in ${repo.base_branch} at ${merge.base.slice(0, 12)}`);
    // What came in may need installing before the checks can run.
    const changed = await this.deps.git
      .changedBetween(tree, before, row.headCommit)
      .catch(() => [] as string[]);
    if (changed.some((f) => MANIFEST.test(f))) {
      await this.deps.verifier.prepare(repositoryId, tree, signal);
    }

    // The work passed its checks before the merge. When the merged result
    // does not, the agent gets to fix it — a resolution that kept both
    // sides can still break a test either side relied on. Failing that, the
    // merge is undone: catching up must never leave a build worse off than
    // it would have been without it (FEA-BUG-34 failed outright on 4 Dec).
    const failing = async () =>
      (await checks.verify(repositoryId, worktrees, signal))
        .filter((r) => r.outcome === 'failed' && !r.optional)
        .map((result) => ({ repositoryName: repo.name, result }));
    let failures = await failing();
    for (let attempt = 1; failures.length > 0 && attempt <= MERGE_REPAIRS; attempt += 1) {
      if (signal.aborted) return 'cancelled';
      await this.stage(
        checkpoint,
        'implementing',
        `Fixing the checks after bringing in ${repo.base_branch} in ${repo.name} (attempt ${attempt} of ${MERGE_REPAIRS})`
      );
      const outcome = await this.askAgent(checkpoint, worktrees, units, questionsFile, signal, `checks after merge ${attempt}`, (ctx) =>
        buildRepairPrompt(ctx, {
          failure:
            `These failed after the latest ${repo.base_branch} was merged into this branch; they ` +
            `passed before it. Fix how the two fit together, keeping what came from ${repo.base_branch}.\n\n` +
            failureBrief(failures),
          attempt,
          of: MERGE_REPAIRS,
        })
      );
      if (outcome.cancelled || signal.aborted) return 'cancelled';
      await this.commitUnit(checkpoint, worktrees, units[units.length - 1] ?? execution.snapshot);
      failures = await failing();
    }
    if (failures.length > 0) {
      this.log(
        `${repo.name}: the checks still failed after bringing in ${repo.base_branch} ` +
          `(${failures.map((f) => f.result.name).join(', ')}); undoing the merge and handing over as built`
      );
      await this.deps.git.resetTo(tree, before);
      row.baseCommit = builtOn;
      row.headCommit = before;
      delete row.error;
      this.deps.store.save(checkpoint, this.now());
      checks.forgetBase(repositoryId);
      if (changed.some((f) => MANIFEST.test(f))) {
        await this.deps.verifier.prepare(repositoryId, tree, signal);
      }
    }
    return 'moved';
  }

  /** One run of the agent on this execution's checkouts, with the brief `prompt` writes. */
  private async askAgent(
    checkpoint: ExecutionCheckpoint,
    worktrees: Record<string, string>,
    units: Snapshot[],
    questionsFile: string,
    signal: AbortSignal,
    step: string,
    prompt: (ctx: Parameters<typeof buildPrompt>[0]) => string
  ) {
    const { execution } = checkpoint;
    const planningMcp = this.deps.credentials?.agentMcp() ?? null;
    const guidance = readGuidance(this.deps.layout.root);
    return this.deps.agent.run({
      kind: this.deps.agentKind,
      ...(this.deps.agentModel ? { model: this.deps.agentModel } : {}),
      step,
      prompt: prompt({
        execution,
        worktrees,
        questionsFile,
        unit: units[units.length - 1] ?? execution.snapshot,
        planningContext: Boolean(planningMcp),
        ...(guidance ? { guidance } : {}),
      }),
      cwd: this.deps.layout.executionDir(execution.tenant_id, execution.id),
      agentDir: this.deps.layout.agentDir(execution.tenant_id, execution.id),
      questionsFile,
      ...(planningMcp ? { mcp: { url: planningMcp.url, token: planningMcp.token } } : {}),
      signal,
    });
  }

  /**
   * Push, open the pull request, and report the repository.
   *
   * Returns a sentence when the repository cannot be handed over, which is
   * not the same as an error: a repository whose checks failed is a
   * perfectly ordinary outcome that Feature1 simply will not accept as a
   * result. The reason travels into the execution's failure message.
   */
  private async publishRepository(
    checkpoint: ExecutionCheckpoint,
    repositoryId: string,
    worktrees: Record<string, string>,
    verification: VerificationResult[]
  ): Promise<string | null> {
    const { execution } = checkpoint;
    const row = this.deps.store.repository(checkpoint, repositoryId);
    if (row.reported) return null;
    const repo = authorisedRepository(execution, repositoryId);
    const tree = worktrees[repositoryId];
    const branch = executionBranch(execution.id);

    // Feature1 takes only green results. Found out here rather than by
    // spending a lease on a 400.
    const verdict = canReport(verification, []);
    if (!verdict.ok) {
      row.error = verdict.reason;
      this.deps.store.save(checkpoint, this.now());
      return `${repo.name}: ${verdict.reason}.`;
    }

    // A commit that would not happen means the work is not on the branch.
    // Reporting the repository anyway would publish less than was built.
    if (row.error) return `${repo.name}: ${row.error}`;

    try {
      const baseCommit =
        row.baseCommit ?? (await this.deps.git.baseCommit(execution.tenant_id, repo));
      row.baseCommit = baseCommit;
      row.changed = await this.changedSince(tree, baseCommit);

      if (!row.changed) {
        // Nothing here, and that is an ordinary outcome. Feature1 insists
        // base and head match for it, which they do because the branch is
        // still sitting on the base commit.
        row.headCommit = baseCommit;
        row.outcome = 'no_changes';
        return this.reportRepository(checkpoint, row, verification, []);
      }

      // Anything left uncommitted at this point never reached the branch,
      // and pushing would open a pull request missing part of the work it
      // claims to be.
      const leftBehind = await this.deps.git.changedPaths(tree);
      if (leftBehind.length > 0) {
        // Named, because the checkout is gone by the time anyone reads this
        // and "something was left" sends them looking for what it was.
        const shown = leftBehind.slice(0, 5).join(', ');
        const more = leftBehind.length > 5 ? ` and ${leftBehind.length - 5} more` : '';
        row.error = `Work was left uncommitted in this checkout and is not on the branch: ${shown}${more}`;
        this.deps.store.save(checkpoint, this.now());
        return `${repo.name}: ${row.error}.`;
      }

      // A rerun of an item whose pull request is still open publishes to
      // that pull request's branch, so its number, review discussion and
      // reviewers stay where they are (FEA-US-621). This build's own branch
      // is pushed as well: the test link and the review read it.
      const continuing = row.continues && !row.continues.closed ? row.continues : null;
      this.assertLive(`pushing ${repo.name}`);
      if (!row.pushed) {
        await this.deps.git.push(tree, branch, repo.base_branch);
        row.pushed = true;
        this.deps.store.save(checkpoint, this.now());
      }
      if (continuing && !row.pushedToContinued) {
        try {
          // Never forced: the build started from that branch's commit, so
          // this is a fast-forward unless somebody pushed to it meanwhile —
          // and then nothing of theirs is replaced.
          await this.deps.git.pushHead(tree, continuing.branch, repo.base_branch);
        } catch (error) {
          row.error = this.deps.redactor.line(
            `Could not update the open pull request ${continuing.url}: its branch ${continuing.branch} ` +
              `changed after this build started, or the push was refused ` +
              `(${gitFailureText(error)}). ` +
              `Nothing was replaced and no new pull request was opened; run it again to build on the latest`
          );
          this.deps.store.save(checkpoint, this.now());
          return `${repo.name}: ${row.error}.`;
        }
        row.pushedToContinued = true;
        this.deps.store.save(checkpoint, this.now());
      }
      row.commits = await this.deps.git.commitsSince(tree, baseCommit);
      row.headCommit = await this.deps.git.headCommit(tree);
      // Which files this build changed, one per line, for mvpfy cloud: it
      // keeps two builds that touch the same files from running side by side.
      const files = await this.deps.git
        .changedBetween(tree, baseCommit, row.headCommit)
        .catch(() => [] as string[]);
      for (const file of files.slice(0, 300)) this.log(`changed: ${repo.name}:${file}`);

      this.assertLive(`opening the pull request for ${repo.name}`);
      const origin = await this.deps.git.originUrl(tree);
      const github = PullRequests.repoFrom(origin);
      if (!github) throw new Error(`Could not tell which GitHub repository ${origin} is`);
      const managed = pullRequestBody({
          ...(execution.snapshot.code ? { artifactCode: execution.snapshot.code } : {}),
          artifactTitle: execution.snapshot.title ?? 'Implementation',
          executionId: execution.id,
          requirementsRevision: execution.snapshot.digest,
          acceptanceCriteria: (execution.snapshot.acceptanceCriteria ?? [])
            .map((ac, i) => ({ id: String(ac.id ?? i), text: criterionText(ac) }))
            .filter((ac) => ac.text),
          verification: verification.map((r) => ({
            name: r.name,
            outcome: r.outcome,
            ...(r.reason ? { reason: r.reason } : {}),
          })),
          ...(checkpoint.sameCause?.length ? { sameCause: checkpoint.sameCause } : {}),
          ...(checkpoint.prNotes ? { notes: checkpoint.prNotes } : {}),
        });
      const pr = await this.deps.pullRequests.ensure({
        worktree: tree,
        owner: github.owner,
        name: github.name,
        headBranch: continuing?.branch ?? branch,
        baseBranch: repo.base_branch,
        title:
          `${execution.snapshot.code ?? ''} ${execution.snapshot.title ?? 'Implementation'}`.trim(),
        body: managed,
      });
      // Written down the moment it exists. A crash between opening and
      // recording is how a second pull request gets opened on the retry.
      row.pullRequestUrl = pr.url;
      row.outcome = 'pr_created';
      this.deps.store.save(checkpoint, this.now());
      if (!pr.createdByThisAttempt) await this.refreshPullRequest(checkpoint, row, tree, github, pr.number, managed);
      await this.closeEarlierPullRequest(checkpoint, row, github, pr.url);
      return this.reportRepository(checkpoint, row, verification, [pr.url]);
    } catch (error) {
      if (error instanceof StaleAttemptError) throw error;
      row.error = this.deps.redactor.line(
        gitFailureText(error)
      );
      this.deps.store.save(checkpoint, this.now());
      return `${repo.name}: ${row.error}.`;
    }
  }

  /**
   * The open pull request an earlier build opened for this item in this
   * repository, with the commit its branch is on. Null when there is none,
   * or when it cannot be told: a build then starts from the base as always.
   */
  private async earlierPullRequest(
    execution: Execution,
    repo: ReturnType<typeof authorisedRepository>
  ): Promise<RepositoryCheckpoint['continues']> {
    const code = execution.snapshot.code;
    const github = parseGitHubRepo(repo.url);
    if (!code || !github) return null;
    try {
      const open = await this.deps.pullRequests.openForItem(os.tmpdir(), github.owner, github.name, code);
      if (!open || open.headBranch === executionBranch(execution.id)) return null;
      const commit = await this.deps.git.remoteBranchCommit(execution.tenant_id, repo, open.headBranch);
      if (!commit) return null;
      this.deps.log?.(`${repo.name}: continuing from ${open.url} (${open.headBranch})`);
      return { url: open.url, number: open.number, branch: open.headBranch, commit };
    } catch (error) {
      this.deps.log?.(`${repo.name}: could not look for an earlier pull request: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * The pull request was already open (a rerun): bring the worker's part of
   * its description up to this build and tell its reviewers what changed.
   * Best effort — the commits are already on its branch — but a refresh that
   * did not happen is said in the run log rather than passed over.
   */
  private async refreshPullRequest(
    checkpoint: ExecutionCheckpoint,
    row: RepositoryCheckpoint,
    tree: string,
    github: { owner: string; name: string },
    number: number,
    managed: string
  ): Promise<void> {
    if (row.refreshed) return;
    const target = { worktree: tree, owner: github.owner, name: github.name };
    try {
      const ok = await this.deps.pullRequests.refreshBody(target, number, managed);
      if (!ok) {
        this.deps.log?.(`incomplete: could not refresh the description of ${row.pullRequestUrl}; the new commits are on it`);
        return;
      }
      const commits = row.commits?.length ?? 0;
      await this.deps.pullRequests.comment(
        target,
        number,
        `Updated by build \`${checkpoint.execution.id}\`: ${commits} new commit${commits === 1 ? '' : 's'} on this branch. ` +
          `The summary above shows this build's criteria and checks; review notes and comments are unchanged.`
      );
      row.refreshed = true;
      this.deps.store.save(checkpoint, this.now());
    } catch (error) {
      this.deps.log?.(`incomplete: could not refresh ${row.pullRequestUrl}: ${(error as Error).message}`);
    }
  }

  /** The earlier pull request this build continued is replaced by the new one: close it, saying so. */
  private async closeEarlierPullRequest(
    checkpoint: ExecutionCheckpoint,
    row: RepositoryCheckpoint,
    github: { owner: string; name: string },
    newUrl: string
  ): Promise<void> {
    const earlier = row.continues;
    if (!earlier || earlier.closed || earlier.url === newUrl) return;
    try {
      const closed = await this.deps.pullRequests.close(
        os.tmpdir(),
        github.owner,
        github.name,
        earlier.number,
        `Superseded by ${newUrl}: the next build of this item started from this branch, kept its work and continues there.`
      );
      if (closed) {
        earlier.closed = true;
        this.deps.store.save(checkpoint, this.now());
      } else {
        this.deps.log?.(`could not close the earlier pull request ${earlier.url}; close it by hand`);
      }
    } catch (error) {
      this.deps.log?.(`could not close the earlier pull request ${earlier.url}: ${(error as Error).message}`);
    }
  }

  /**
   * Hand one repository to Feature1, which attaches its pull requests.
   *
   * The attach is the server's, not the worker's — it re-resolves ownership
   * at that moment and refuses a pull request that belongs to a different
   * repository. That refusal is a 409 and is not retried: a pull request
   * attached to the wrong artifact is the kind of mistake nobody finds for
   * weeks, and the server catching it is the point.
   */
  private async reportRepository(
    checkpoint: ExecutionCheckpoint,
    row: RepositoryCheckpoint,
    verification: VerificationResult[],
    prUrls: string[]
  ): Promise<string | null> {
    const result: RepositoryResult = {
      repository_id: row.repositoryId,
      outcome: row.outcome ?? 'no_changes',
      base_commit: row.baseCommit ?? '',
      head_commit: row.headCommit ?? row.baseCommit ?? '',
      tests: passingTests(verification.map((r) => ({ command: r.command, exitCode: r.exitCode }))),
      pr_urls: prUrls,
    };
    // Checked against the server's own rules first: a malformed result is
    // a 400 that costs an attempt, and the mistake would be ours.
    const problem = repositoryResultProblem(result);
    if (problem) {
      row.error = `Could not report this repository: ${problem}`;
      this.deps.store.save(checkpoint, this.now());
      return `${row.repositoryId}: ${problem}.`;
    }
    this.assertLive(`reporting ${row.repositoryId}`);
    await this.say(checkpoint, { repository_result: result });
    row.reported = true;
    this.deps.store.save(checkpoint, this.now());
    return null;
  }

  /**
   * The one sentence a product manager reads.
   *
   * It used to end "all checks passed" unconditionally, which was a lie in
   * the ordinary case: Feature1 needs only one passing command per
   * repository, so a repository can be handed over with its tests green and
   * its lint never run. "Ready for testing" is already easy to read as
   * "checked"; the summary must not help.
   */
  private summaryFor(checkpoint: ExecutionCheckpoint): string {
    const rows = checkpoint.repositories;
    const opened = rows.filter((r) => r.pullRequestUrl).length;
    const untouched = rows.filter((r) => r.outcome === 'no_changes').length;
    const withheld = [...new Set(rows.flatMap((r) => r.withheld ?? []))];
    const checks = rows.flatMap((r) => r.checks);
    const ran = checks.filter((c) => c.outcome === 'passed').length;
    const missed = checks.filter((c) => c.outcome !== 'passed');
    return [
      `${opened} pull request${opened === 1 ? '' : 's'} opened`,
      ...(untouched ? [`${untouched} repository needed no change`] : []),
      missed.length === 0
        ? `all ${ran} check${ran === 1 ? '' : 's'} passed`
        : `${ran} check${ran === 1 ? '' : 's'} passed, ${missed.length} could not run ` +
          `(${[...new Set(missed.map((c) => c.name))].join(', ')})`,
      ...(withheld.length > 0
        ? [
            `${withheld.length} file${withheld.length === 1 ? '' : 's'} left out for looking ` +
              `like credentials (${withheld.join(', ')})`,
          ]
        : []),
    ].join('; ');
  }

  private async blocked(checkpoint: ExecutionCheckpoint, question: string): Promise<Ending> {
    return this.finish(checkpoint, 'blocked', question);
  }

  /**
   * The last word, sent once.
   *
   * Recorded as reported only after Feature1 accepts it, so a worker that
   * dies between sending and recording sends it again on restart — which is
   * safe because the server treats a terminal state re-sent with the same
   * lease as a no-op.
   */
  private async finish(
    checkpoint: ExecutionCheckpoint,
    state: Ending,
    message: string
  ): Promise<Ending> {
    checkpoint.state = state;
    checkpoint.lastMessage = message;
    this.deps.store.save(checkpoint, this.now());
    try {
      await this.say(checkpoint, { state, message: this.deps.redactor.line(message, 2000) });
    } catch (error) {
      if (!(error instanceof CancellationRequested)) throw error;
      // Somebody cancelled while this was being written. The server took
      // none of it, so saying it was reported would be false — acknowledge
      // the cancellation instead, which is the only thing it will accept.
      this.log(`${checkpoint.execution.id}: cancelled while reporting ${state}`);
      return this.finish(checkpoint, 'cancelled', 'Cancelled before it finished');
    }
    checkpoint.reported = true;
    this.deps.store.save(checkpoint, this.now());
    this.log(`${checkpoint.execution.id} → ${state}: ${message}`);
    if (state === 'ready_for_testing') await this.removeWorktrees(checkpoint);
    return state;
  }

  /**
   * Handed over: everything is pushed, so the checkouts are only disk. A
   * failed or interrupted execution keeps its own, for the attempt after it.
   * Best effort — a checkout that will not go is a full disk later, not a
   * reason to call finished work anything else.
   */
  private async removeWorktrees(checkpoint: ExecutionCheckpoint): Promise<void> {
    const { execution } = checkpoint;
    for (const repo of execution.repositories) {
      try {
        await this.deps.git.removeWorktree(execution.tenant_id, execution.id, repo.id);
      } catch (error) {
        this.log(`${repo.id}: could not remove its checkout: ${(error as Error).message}`);
      }
    }
  }
}

export { STAGES };
export type { Execution };

/**
 * What a repository the run did not change is reported with: the check that
 * was made (its head is the base commit), not its suite, which was not run.
 */
export function unchangedCheck(repositoryId: string, baseCommit: string): VerificationResult {
  return {
    stepId: 'unchanged',
    kind: 'other',
    name: 'unchanged by this run',
    command: `git rev-parse HEAD # ${baseCommit.slice(0, 12)}, the base commit`,
    repositoryId,
    outcome: 'passed',
    exitCode: 0,
    durationMs: 0,
    summary: 'Nothing in this run changed this repository, so its checks were not run',
  };
}
