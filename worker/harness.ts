import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Execution, ExecutionRepository } from '../shared/runner/contract';
import { AgentOutcome, AgentRunner } from './agentRun';
import { ExecutionCredentialSession } from './credentials';
import { ExecutionEngine } from './engine';
import type { EvalCasesSource } from './evals';
import { FakeFeature1 } from './fakeFeature1';
import { Git, GitError } from './git';
import { Layout } from './layout';
import { PullRequests, PullRequestTarget } from './prs';
import { PullRequestRecord } from './prs';
import { Redactor } from './redact';
import { ExecutionStore, freshCheckpoint } from './store';
import { Verifier } from './verify';
import { ScriptedRunner } from './exec';

/**
 * A worker with nothing real behind it.
 *
 * No agent is started, no remote is contacted, no pull request is opened
 * and no credit is spent. The one thing that is not a toy is the server:
 * `FakeFeature1` re-implements the rules Feature1 actually enforces, so a
 * test passing here means the worker satisfied the real validation rather
 * than a convenient version of it.
 */

const SHA = (seed: string): string => seed.repeat(40).slice(0, 40);

export class FakeGit {
  /** repositoryId → what the agent left uncommitted in it. */
  changes = new Map<string, string[]>();
  /** Untracked files withheld for looking like credentials. */
  secrets = new Map<string, string[]>();
  /** repositoryId → HEAD, when the branch has moved off the base commit. */
  heads = new Map<string, string>();
  /** Repositories where committing will not work. */
  failCommit = new Set<string>();
  /** Repositories that still have uncommitted work after the commit step. */
  leavesDirt = new Set<string>();
  unclonable = new Set<string>();
  pushes: Array<{ dir: string; branch: string; base: string }> = [];
  failPush = new Set<string>();
  private commitCounter = 0;
  /** The base branch tip; a test moves it to model the base moving on. */
  base = SHA('a');
  /** repositoryId → the commit its branch was cut from. */
  cutFrom = new Map<string, string>();
  /** The start point each prepareWorktree was handed, in order. */
  startPoints: Array<string | undefined> = [];

  constructor(private readonly layout: Layout) {}

  async baseCommit(_tenantId: string, repo: ExecutionRepository): Promise<string> {
    if (this.unclonable.has(repo.id)) throw new Error(`could not read from remote ${repo.name}`);
    return this.base;
  }

  async prepareWorktree(
    tenantId: string,
    executionId: string,
    repo: ExecutionRepository,
    startPoint?: string
  ): Promise<string> {
    if (this.unclonable.has(repo.id)) throw new Error(`could not read from remote ${repo.name}`);
    this.startPoints.push(startPoint);
    this.cutFrom.set(repo.id, startPoint ?? this.base);
    const dir = this.layout.worktreeDir(tenantId, executionId, repo.id);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Checkouts removed after a hand-over, as `executionId/repositoryId`. */
  removed: string[] = [];

  async removeWorktree(_tenantId: string, executionId: string, repositoryId: string) {
    this.removed.push(`${executionId}/${repositoryId}`);
  }

  private idOf(dir: string): string {
    return path.basename(dir);
  }

  async changedPaths(dir: string): Promise<string[]> {
    return this.changes.get(this.idOf(dir)) ?? [];
  }

  async commit(dir: string, _message: string, paths: string[]): Promise<string | null> {
    const id = this.idOf(dir);
    if (this.failCommit.has(id)) {
      throw new GitError('git add failed', {
        command: 'git add -- src/a.ts',
        code: 128,
        message: "fatal: Unable to create '/w/.git/index.lock': File exists.",
      });
    }
    if (paths.length === 0) return null;
    if (!this.leavesDirt.has(id)) this.changes.set(id, []);
    const sha = SHA(String(++this.commitCounter % 10));
    this.heads.set(id, sha);
    return sha;
  }

  /** The branch tip: the base until something commits, whoever commits it. */
  async headCommit(dir: string): Promise<string> {
    return this.heads.get(this.idOf(dir)) ?? this.base;
  }

  async uncommitted(dir: string): Promise<{ paths: string[]; withheld: string[] }> {
    const id = this.idOf(dir);
    return { paths: this.changes.get(id) ?? [], withheld: this.secrets.get(id) ?? [] };
  }

  async hasUncommittedChanges(dir: string): Promise<boolean> {
    return (this.changes.get(this.idOf(dir)) ?? []).length > 0;
  }

  /** The agent committed its own work, leaving a clean tree behind. */
  agentCommitted(repositoryId: string): void {
    this.changes.set(repositoryId, []);
    this.heads.set(repositoryId, SHA('9'));
  }

  async commitsSince(dir: string): Promise<Array<{ sha: string; subject: string }>> {
    return [{ sha: SHA('b'), subject: `work in ${this.idOf(dir)}` }];
  }

  async push(dir: string, branch: string, base: string): Promise<void> {
    if (this.failPush.has(this.idOf(dir))) throw new Error('remote rejected the push');
    this.pushes.push({ dir, branch, base });
  }

  /** Branches whose non-forced push is refused, as when somebody pushed to them meanwhile. */
  failPushHead = new Set<string>();
  headPushes: Array<{ dir: string; branch: string }> = [];

  async pushHead(dir: string, branch: string, _base: string): Promise<void> {
    if (this.failPushHead.has(branch)) throw new Error('rejected: non-fast-forward');
    this.headPushes.push({ dir, branch });
  }

  async originUrl(dir: string): Promise<string> {
    return `https://github.com/acme/${this.idOf(dir).slice(0, 8)}.git`;
  }

  /** Where the base branch is by the time the build hands over; unset when it has not moved. */
  latestBase?: string;
  /** Repositories whose catch-up merge stops on conflicts, and in which files. */
  conflictsIn = new Map<string, string[]>();
  /** Repositories where the conflicts are still there after the agent. */
  unresolvedIn = new Set<string>();
  /** What the catch-up merge brought in, as changedBetween reports it. */
  mergedFiles: string[] = [];
  catchUps: string[] = [];
  aborted: string[] = [];
  /** Called when a catch-up merge lands, for a test to change what the checks then say. */
  onMerge?: () => void;
  resets: Array<{ id: string; ref: string }> = [];

  async resetTo(dir: string, ref: string): Promise<void> {
    const id = this.idOf(dir);
    this.resets.push({ id, ref });
    if (ref === this.base) this.heads.delete(id);
    else this.heads.set(id, ref);
  }

  async catchUp(_tenantId: string, _repo: ExecutionRepository, dir: string) {
    const id = this.idOf(dir);
    this.catchUps.push(id);
    if (!this.latestBase) {
      return { base: this.cutFrom.get(id) ?? this.base, outcome: 'up_to_date' as const, conflicts: [] };
    }
    const base = this.latestBase;
    const conflicts = this.conflictsIn.get(id);
    if (conflicts) return { base, outcome: 'conflicts' as const, conflicts };
    this.heads.set(id, SHA('d'));
    this.onMerge?.();
    return { base, outcome: 'merged' as const, conflicts: [] };
  }

  async concludeMerge(dir: string, conflicts: string[]) {
    const id = this.idOf(dir);
    if (this.unresolvedIn.has(id)) {
      this.aborted.push(id);
      return { ok: false as const, unresolved: conflicts };
    }
    this.heads.set(id, SHA('d'));
    return { ok: true as const, head: SHA('d') };
  }

  async changedBetween(): Promise<string[]> {
    return this.mergedFiles;
  }

  /** Remote branches and the commit each is on, as a test sets them. */
  remoteBranches = new Map<string, string>();

  async remoteBranchCommit(_tenantId: string, _repo: ExecutionRepository, branch: string) {
    return this.remoteBranches.get(branch) ?? null;
  }
}

export class FakePullRequests {
  open = new Map<string, PullRequestRecord>();
  creates: string[] = [];
  failCreateFor = new Set<string>();
  /** Earlier builds' open pull requests, by `owner/name#CODE`. */
  earlier = new Map<string, { url: string; number: number; headBranch: string }>();
  closed: Array<{ number: number; comment: string }> = [];
  /** The body each new pull request was opened with, in order. */
  bodies: string[] = [];
  private number = 100;

  async openForItem(_cwd: string, owner: string, name: string, code: string) {
    return this.earlier.get(`${owner}/${name}#${code}`) ?? null;
  }

  /** Description refreshes and comments on pull requests that were already open. */
  refreshes: Array<{ number: number; managed: string }> = [];
  comments: Array<{ number: number; body: string }> = [];
  failRefresh = false;

  async refreshBody(_target: unknown, number: number, managed: string) {
    if (this.failRefresh) return false;
    this.refreshes.push({ number, managed });
    return true;
  }

  async comment(_target: unknown, number: number, body: string) {
    this.comments.push({ number, body });
    return true;
  }

  async close(_cwd: string, _owner: string, _name: string, number: number, comment: string) {
    this.closed.push({ number, comment });
    return true;
  }

  private key(t: { owner: string; name: string; headBranch: string }): string {
    return `${t.owner}/${t.name}#${t.headBranch}`;
  }

  async findExisting(target: PullRequestTarget): Promise<PullRequestRecord | null> {
    return this.open.get(this.key(target)) ?? null;
  }

  async ensure(target: PullRequestTarget): Promise<PullRequestRecord> {
    const key = this.key(target);
    const existing = this.open.get(key);
    if (existing) return existing;
    if (this.failCreateFor.has(target.name)) {
      throw new Error(`Could not open a pull request for ${target.owner}/${target.name}`);
    }
    this.creates.push(key);
    this.bodies.push(target.body);
    const record: PullRequestRecord = {
      url: `https://github.com/${target.owner}/${target.name}/pull/${++this.number}`,
      number: this.number,
      repositoryOwner: target.owner,
      repositoryName: target.name,
      headBranch: target.headBranch,
      baseBranch: target.baseBranch,
      createdByThisAttempt: true,
    };
    this.open.set(key, { ...record, createdByThisAttempt: false });
    return record;
  }
}

export class FakeAgent implements AgentRunner {
  runs: Array<{ prompt: string; cwd: string; mcp?: { url: string; token: string } }> = [];
  outcomes: Array<Partial<AgentOutcome>> = [{}];
  onRun?: (index: number) => void;

  async run(input: {
    prompt: string;
    cwd: string;
    mcp?: { url: string; token: string };
    signal?: AbortSignal;
  }): Promise<AgentOutcome> {
    const index = this.runs.length;
    this.runs.push({
      prompt: input.prompt,
      cwd: input.cwd,
      ...(input.mcp ? { mcp: input.mcp } : {}),
    });
    this.onRun?.(index);
    const chosen = this.outcomes[Math.min(index, this.outcomes.length - 1)] ?? {};
    return {
      code: 0,
      cancelled: Boolean(input.signal?.aborted),
      timedOut: false,
      questions: [],
      tail: '',
      ...chosen,
    };
  }
}

export interface Harness {
  root: string;
  layout: Layout;
  store: ExecutionStore;
  redactor: Redactor;
  transport: FakeFeature1;
  git: FakeGit;
  prs: FakePullRequests;
  /** What the engine wrote to its run log. */
  logs: string[];
  agent: FakeAgent;
  runner: ScriptedRunner;
  credentials: ExecutionCredentialSession;
  engine: ExecutionEngine;
  checkpoint: (execution: Execution) => ReturnType<typeof freshCheckpoint>;
  prBelongsElsewhereOnFirstPr: () => void;
  /** Cancel the run the first time the worker sends a matching body. */
  cancelWhen: (pattern: RegExp, executionId: string) => void;
  claim: (execution: Execution) => Promise<Execution>;
  now: () => number;
  setNow: (iso: string) => void;
  cleanup: () => void;
}

export function makeHarness(
  opts: {
    nowIso?: string;
    unitAttempts?: number;
    leaseMs?: number;
    planned?: boolean;
    /** Build file by file (MVPFY_BUILD_MODE=files). */
    byFile?: boolean;
    fileConcurrency?: number;
    evalCases?: EvalCasesSource;
  } = {}
): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-harness-'));
  let clock = Date.parse(opts.nowIso ?? '2026-10-22T11:00:00.000Z');
  const now = () => clock;

  const layout = new Layout(root);
  const store = new ExecutionStore(layout);
  const transport = new FakeFeature1({
    now,
    ...(opts.leaseMs === undefined ? {} : { leaseMs: opts.leaseMs }),
  });
  const git = new FakeGit(layout);
  const prs = new FakePullRequests();
  const logs: string[] = [];
  const agent = new FakeAgent();
  const redactor = new Redactor();
  // Every discovered or named check passes unless a test says otherwise:
  // Feature1 refuses a result that is not green, so a passing check is the
  // ordinary case the fixtures have to produce.
  const runner = new ScriptedRunner();
  const credentials = new ExecutionCredentialSession();

  const engine = new ExecutionEngine({
    transport,
    store,
    layout,
    git: git as unknown as Git,
    verifier: new Verifier(runner, redactor),
    pullRequests: prs as unknown as PullRequests,
    agent,
    redactor,
    agentKind: 'claude',
    ...(opts.unitAttempts === undefined ? {} : { unitAttempts: opts.unitAttempts }),
    ...(opts.planned ? { planned: true } : {}),
    ...(opts.byFile ? { buildMode: 'files' as const } : {}),
    ...(opts.fileConcurrency ? { fileConcurrency: opts.fileConcurrency } : {}),
    ...(opts.evalCases ? { evalCases: opts.evalCases } : {}),
    credentials,
    now: () => new Date(clock),
    sleep: async () => {},
    log: (line: string) => {
      logs.push(line);
    },
  });

  return {
    root,
    layout,
    store,
    transport,
    git,
    prs,
    logs,
    agent,
    runner,
    redactor,
    credentials,
    engine,
    now,
    setNow: (iso: string) => {
      clock = Date.parse(iso);
    },
    checkpoint: (execution) => freshCheckpoint(execution, new Date(clock)),
    /** Offer the execution and take it, as the worker would. */
    claim: async (execution) => {
      transport.offer(execution);
      const claimed = await transport.claim();
      if (!claimed) throw new Error('the fake offered nothing');
      return claimed;
    },
    /**
     * Cancel as a particular message goes out, so the cancellation lands
     * mid-publish rather than conveniently between steps.
     */
    cancelWhen: (pattern: RegExp, executionId: string) => {
      const original = transport.progress.bind(transport);
      transport.progress = async (id, lease, body) => {
        if (pattern.test(JSON.stringify(body))) transport.cancel(executionId);
        return original(id, lease, body);
      };
    },
    /** Make the server refuse the first pull request, as a wrong repo would. */
    prBelongsElsewhereOnFirstPr: () => {
      const original = prs.ensure.bind(prs);
      prs.ensure = async (target: PullRequestTarget) => {
        const record = await original(target);
        transport.prBelongsElsewhere.add(record.url);
        return record;
      };
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * Say the agent changed something, and give each repository a check that
 * passes — without one, Feature1 refuses the result, which is correct and
 * not what most of these tests are about.
 */
export function agentChanges(harness: Harness, ...repositoryIds: string[]): void {
  for (const repositoryId of repositoryIds) {
    harness.git.changes.set(repositoryId, [`src/${repositoryId}.ts`]);
  }
}

/** Add a lint script, so discovery finds a second check beside the test. */
export function withLintScript(
  harness: Harness,
  execution: Execution,
  ...repositoryIds: string[]
): void {
  for (const repositoryId of repositoryIds) {
    const dir = harness.layout.worktreeDir(execution.tenant_id, execution.id, repositoryId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } })
    );
  }
}

/** A checkout with a package.json, so verification discovers a command. */
export function withDiscoverableTests(
  harness: Harness,
  execution: Execution,
  ...repositoryIds: string[]
): void {
  for (const repositoryId of repositoryIds) {
    const dir = harness.layout.worktreeDir(execution.tenant_id, execution.id, repositoryId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } })
    );
  }
}
