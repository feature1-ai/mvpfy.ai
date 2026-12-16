import { posixQuote } from '../shared/shellQuote';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ExecutionRepository } from '../shared/runner/contract';
import { validRef } from '../shared/runner/validate';

/** A commit as the worker records it for the pull request body. */
export interface CommitRecord {
  sha: string;
  subject: string;
}
import { CommandRunner } from './exec';
import { Layout, executionBranch } from './layout';
import { CommandAuth, noAuth } from './credentials';

/**
 * Git, as an unattended worker has to do it.
 *
 * Quoting is POSIX here and unconditionally so, unlike the desktop's, which
 * switches on the host platform. The worker runs every command through
 * `/bin/sh`, so host-sensitive quoting would be wrong rather than portable.
 */
export { posixQuote };

/**
 * Where a fetch puts what it brings back, and the reason this is not the
 * mirror refspec.
 *
 * `+refs/heads/*:refs/heads/*` is the obvious thing to write for a bare
 * clone, and with `--prune` it deletes every local branch the remote does
 * not have — which is precisely the execution branches. Proven against real
 * git: a second execution, or a resume, found its branch silently gone and
 * its commits with it.
 *
 * Fetching into the remote-tracking namespace instead means prune can only
 * ever remove a remote-tracking ref. An execution branch lives in
 * refs/heads/ and nothing touches it but this worker.
 */
const TRACKING_REFSPEC = '+refs/heads/*:refs/remotes/origin/*';

const RECORD = '\u001e';
const FIELD = '\u001f';

export interface GitFailure {
  command: string;
  code: number | null;
  message: string;
}

/**
 * One runner at a time in a clone.
 *
 * A workspace's runners share one clone of each repository, every build in
 * a worktree of its own. Worktrees side by side are fine; two runners
 * fetching into the clone, or adding and pruning worktrees, at the same
 * moment are not: git's ref and index locks make one of them fail. So each
 * of those holds this, a directory beside the clone, made atomically on the
 * shared volume. Asked for again by the task holding it, it is already held.
 *
 * A runner that died holding it leaves it behind; one not touched for
 * STALE_MS is taken over. A holder touches it while it works, so a long
 * first clone is never mistaken for a dead one.
 */
const HELD = new AsyncLocalStorage<Set<string>>();
const STALE_MS = 10 * 60_000;
const TOUCH_MS = 60_000;

export async function withCloneLock<T>(
  clone: string,
  work: () => Promise<T>,
  options: { waitMs?: number; pollMs?: number } = {}
): Promise<T> {
  const lock = `${clone}.lock`;
  // Held by this very task further up (a fetch inside adding a worktree).
  const mine = HELD.getStore();
  if (mine?.has(lock)) return work();
  const deadline = Date.now() + (options.waitMs ?? 45 * 60_000);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > STALE_MS) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Another runner has held ${path.basename(clone)} too long`, {
          cause: error,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 500));
    }
  }
  const touch = setInterval(() => {
    const now = new Date();
    try {
      fs.utimesSync(lock, now, now);
    } catch {
      // Gone: nothing to keep fresh.
    }
  }, TOUCH_MS);
  touch.unref?.();
  try {
    return await HELD.run(new Set([...(mine ?? []), lock]), work);
  } finally {
    clearInterval(touch);
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly failure: GitFailure
  ) {
    super(message);
    this.name = 'GitError';
  }
}

/**
 * Git's output with the reason first. A push GitHub refuses prints its
 * "Create a pull request … visiting" lines before the line that says why,
 * so a message cut to length kept the advert and lost the reason.
 */
export function gitReason(output: string): string {
  const lines = output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .filter(
      (l) =>
        !/^remote:\s*$/.test(l) &&
        !/^remote:\s*Create a pull request for/i.test(l) &&
        !/^remote:\s*https?:\/\/\S+\/pull\/new\//.test(l)
    );
  const reason = (l: string) => /^(fatal|error):|^!|\[(remote )?rejected\]|^remote:\s*error/i.test(l);
  return [...lines.filter(reason), ...lines.filter((l) => !reason(l))].join(' | ');
}

/**
 * What went wrong, in words a person can act on: the command, its exit code
 * and the end of what git printed. "git add failed" alone left a failed
 * build with nothing to go on. Not redacted here; the caller redacts.
 */
export function gitFailureText(error: unknown, limit = 600): string {
  if (!(error instanceof GitError)) return error instanceof Error ? error.message : String(error);
  const { command, code } = error.failure;
  const message = gitReason(error.failure.message);
  const said = message.length > limit ? `${message.slice(0, limit)}…` : message;
  const cmd = command.length > 160 ? `${command.slice(0, 160)}…` : command;
  return `${error.message} (${cmd}, exit ${code ?? 'none'})${said ? `: ${said}` : ''}`;
}

export class Git {
  /**
   * How to empty a checkout the worker cannot: one where a product's own
   * container, running as root in the tenant's engine, wrote into the
   * bind-mounted source (an uploads folder, say). Set where the engine is
   * known (removeThroughEngine); without it such a checkout stays an error.
   */
  removeStubborn?: (dir: string) => Promise<void>;

  constructor(
    private readonly runner: CommandRunner,
    private readonly layout: Layout,
    private readonly env: NodeJS.ProcessEnv = process.env,
    /** Authorises each command as it runs, so a token can change mid-life. */
    private readonly auth: CommandAuth = noAuth
  ) {}

  /** Remove a directory of ours, through the engine when the worker may not. */
  async removeDir(dir: string): Promise<void> {
    if (!this.layout.contains(dir)) throw new Error(`Refusing to remove ${dir}`);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'EACCES' && code !== 'EPERM') || !this.removeStubborn) throw error;
      await this.removeStubborn(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private async git(cwd: string, args: string, timeoutMs = 10 * 60_000): Promise<string> {
    const command = `git ${args}`;
    const res = await this.runner.run(command, {
      cwd,
      // Git must never stop to ask. An unattended worker that is prompted for
      // a password hangs until its lease expires, which looks like a crash.
      env: this.auth.apply({ ...this.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/true' }),
      timeoutMs,
    });
    if (res.code !== 0) {
      throw new GitError(`git ${args.split(' ')[0]} failed`, {
        command,
        code: res.code,
        message: (res.stderr || res.stdout).trim(),
      });
    }
    return res.stdout;
  }

  /**
   * The execution's own clone, created once per tenant and repository.
   *
   * A bare mirror rather than a working copy: every execution's checkout is a
   * worktree of it, so they share one object store and the second execution
   * in a repository costs no download. It is never a developer's working
   * copy — those belong to a person who may be using them.
   */
  async ensureClone(tenantId: string, repo: ExecutionRepository): Promise<string> {
    const dir = this.layout.cloneDir(tenantId, repo.id);
    return withCloneLock(dir, () => this.cloneOrFetch(dir, repo));
  }

  private async cloneOrFetch(dir: string, repo: ExecutionRepository): Promise<string> {
    if (fs.existsSync(path.join(dir, 'HEAD'))) {
      await this.git(dir, `fetch --prune origin ${posixQuote(TRACKING_REFSPEC)}`);
      return dir;
    }
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    await this.git(
      path.dirname(dir),
      `clone --bare -- ${posixQuote(repo.url)} ${posixQuote(dir)}`,
      30 * 60_000
    );
    // A bare clone has no origin fetch refspec by default, and the obvious
    // one to write is the mirror refspec. It is a trap: see TRACKING_REFSPEC.
    await this.git(dir, `config remote.origin.fetch ${posixQuote(TRACKING_REFSPEC)}`);
    await this.git(dir, `fetch --prune origin ${posixQuote(TRACKING_REFSPEC)}`);
    return dir;
  }

  /**
   * The commit the base branch is actually on, right now.
   *
   * Feature1 sends a base branch and not a commit, so the worker resolves
   * it and reports the sha it used — which is the only way the record says
   * what the work was actually built on rather than what it was aimed at.
   */
  async baseCommit(tenantId: string, repo: ExecutionRepository): Promise<string> {
    const clone = await this.ensureClone(tenantId, repo);
    const ref = `refs/remotes/origin/${repo.base_branch}`;
    return (await this.git(clone, `rev-parse ${posixQuote(ref)}`)).trim();
  }

  /**
   * The checkout this execution works in.
   *
   * Resumable by design: an execution that is being revised, or that is being
   * picked up after a restart, finds its branch already there and continues
   * on it rather than starting a second one.
   */
  async prepareWorktree(
    tenantId: string,
    executionId: string,
    repo: ExecutionRepository,
    /** The base commit the execution recorded; a new branch starts here. */
    startPoint?: string
  ): Promise<string> {
    const branch = executionBranch(executionId);
    if (!validRef(branch)) throw new Error(`Refusing an unusable branch name: ${branch}`);
    const clone = await this.ensureClone(tenantId, repo);
    const tree = this.layout.worktreeDir(tenantId, executionId, repo.id);
    if (fs.existsSync(path.join(tree, '.git'))) {
      await this.git(tree, `checkout ${posixQuote(branch)}`);
      return tree;
    }
    return withCloneLock(clone, () => this.addWorktree(clone, tree, branch, repo, startPoint));
  }

  private async addWorktree(
    clone: string,
    tree: string,
    branch: string,
    repo: ExecutionRepository,
    startPoint?: string
  ): Promise<string> {
    fs.mkdirSync(path.dirname(tree), { recursive: true });
    // A worktree whose directory went missing (a cleaned volume, a crash
    // mid-delete) stays registered, and `worktree add` then refuses the path
    // for good. Pruning first forgets registrations with nothing behind them.
    await this.git(clone, 'worktree prune');
    const exists = await this.hasBranch(clone, branch);
    await this.git(
      clone,
      exists
        ? `worktree add ${posixQuote(tree)} ${posixQuote(branch)}`
        : // From the base commit the execution resolved once and reports —
          // not the branch tip now, which may have moved since — falling
          // back to that tip when no commit was recorded.
          `worktree add -b ${posixQuote(branch)} ${posixQuote(tree)} ` +
            posixQuote(
              startPoint && /^[0-9a-f]{7,40}$/i.test(startPoint)
                ? startPoint
                : `refs/remotes/origin/${repo.base_branch}`
            )
    );
    return tree;
  }

  /**
   * Remove an execution's checkout once its work is handed over.
   *
   * Only the working tree goes: the branch stays in the clone (and on the
   * remote), so a revision recreates the checkout from it. Without this every
   * execution left a full checkout behind and the volume only ever grew.
   */
  async removeWorktree(tenantId: string, executionId: string, repositoryId: string): Promise<void> {
    const clone = this.layout.cloneDir(tenantId, repositoryId);
    const tree = this.layout.worktreeDir(tenantId, executionId, repositoryId);
    // --force discards whatever is in the tree, so it must be one of ours.
    if (!this.layout.contains(tree)) throw new Error(`Refusing to remove ${tree}`);
    if (!fs.existsSync(path.join(clone, 'HEAD'))) return;
    await withCloneLock(clone, async () => {
      if (fs.existsSync(tree)) {
        await this.git(clone, `worktree remove --force ${posixQuote(tree)}`);
      }
      await this.git(clone, 'worktree prune');
    });
  }

  /**
   * A checkout of what a branch on the remote holds now, detached, at a
   * directory of the caller's choosing. For looking at work, never for
   * making it: there is no local branch to commit to or push.
   *
   * Made afresh each time, so it is always the branch's latest commit.
   */
  async detachedCheckout(
    tenantId: string,
    repo: ExecutionRepository,
    branch: string,
    dir: string
  ): Promise<string> {
    if (!validRef(branch)) throw new Error(`Refusing an unusable branch name: ${branch}`);
    if (!this.layout.contains(dir)) throw new Error(`Refusing to check out to ${dir}`);
    const clone = await this.ensureClone(tenantId, repo);
    await withCloneLock(clone, async () => {
      if (fs.existsSync(dir)) {
        await this.git(clone, `worktree remove --force ${posixQuote(dir)}`).catch(() => undefined);
        await this.removeDir(dir);
      }
      await this.git(clone, 'worktree prune');
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      const ref = `refs/remotes/origin/${branch}`;
      await this.git(clone, `worktree add --detach ${posixQuote(dir)} ${posixQuote(ref)}`);
    });
    return (await this.git(dir, 'rev-parse HEAD')).trim();
  }

  /**
   * Move a checkout that already exists to what a branch on the remote holds
   * now, in place: the running product has its source bind-mounted from
   * here, so the directory itself must stay. Says the commit it was on and
   * the one it is on now. Anything uncommitted in it is discarded — it is a
   * test link's copy, never a person's.
   */
  async switchDetached(
    tenantId: string,
    repo: ExecutionRepository,
    branch: string,
    dir: string
  ): Promise<{ from: string; to: string }> {
    if (!validRef(branch)) throw new Error(`Refusing an unusable branch name: ${branch}`);
    if (!this.layout.contains(dir)) throw new Error(`Refusing to switch ${dir}`);
    await this.ensureClone(tenantId, repo);
    const from = (await this.git(dir, 'rev-parse HEAD')).trim();
    const ref = `refs/remotes/origin/${branch}`;
    await this.git(dir, `checkout --force --detach ${posixQuote(ref)}`);
    const to = (await this.git(dir, 'rev-parse HEAD')).trim();
    return { from, to };
  }

  /** The files that differ between two commits, as paths in the repository. */
  async changedBetween(dir: string, from: string, to: string): Promise<string[]> {
    if (from === to) return [];
    if (![from, to].every((c) => /^[0-9a-f]{7,40}$/i.test(c))) return [];
    const out = await this.git(dir, `diff --name-only ${from} ${to}`);
    return out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /**
   * A checkout of one commit, detached, for running the checks on the base
   * of a build. Made afresh each time; removed with removeDir.
   */
  async commitCheckout(
    tenantId: string,
    repo: ExecutionRepository,
    commit: string,
    dir: string
  ): Promise<void> {
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) throw new Error(`Not a commit: ${commit}`);
    if (!this.layout.contains(dir)) throw new Error(`Refusing to check out to ${dir}`);
    const clone = await this.ensureClone(tenantId, repo);
    await withCloneLock(clone, async () => {
      if (fs.existsSync(dir)) {
        await this.git(clone, `worktree remove --force ${posixQuote(dir)}`).catch(() => undefined);
        await this.removeDir(dir);
      }
      await this.git(clone, 'worktree prune');
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await this.git(clone, `worktree add --detach ${posixQuote(dir)} ${posixQuote(commit)}`);
    });
  }

  /** Move a checkout made by commitCheckout to another commit, keeping what it ignores (its installs). */
  async moveDetached(dir: string, commit: string): Promise<void> {
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) throw new Error(`Not a commit: ${commit}`);
    if (!this.layout.contains(dir)) throw new Error(`Refusing to move ${dir}`);
    await this.git(dir, `checkout --force --detach ${posixQuote(commit)}`);
  }

  /** Take a checkout made by commitCheckout away again. */
  async removeCheckout(tenantId: string, repositoryId: string, dir: string): Promise<void> {
    const clone = this.layout.cloneDir(tenantId, repositoryId);
    await withCloneLock(clone, async () => {
      await this.git(clone, `worktree remove --force ${posixQuote(dir)}`).catch(() => undefined);
      await this.removeDir(dir);
      await this.git(clone, 'worktree prune').catch(() => undefined);
    });
  }

  /** Whether the remote has this branch, as of a fetch made now. */
  async remoteBranchExists(
    tenantId: string,
    repo: ExecutionRepository,
    branch: string
  ): Promise<boolean> {
    if (!validRef(branch)) return false;
    const clone = await this.ensureClone(tenantId, repo);
    try {
      await this.git(
        clone,
        `rev-parse --verify --quiet ${posixQuote(`refs/remotes/origin/${branch}`)}`
      );
      return true;
    } catch {
      return false;
    }
  }

  /** The commit a branch on the remote is on, as last fetched; null when there is no such branch. */
  async remoteBranchCommit(
    tenantId: string,
    repo: ExecutionRepository,
    branch: string
  ): Promise<string | null> {
    if (!validRef(branch)) return null;
    const clone = await this.ensureClone(tenantId, repo);
    try {
      const sha = (
        await this.git(clone, `rev-parse --verify --quiet ${posixQuote(`refs/remotes/origin/${branch}`)}`)
      ).trim();
      return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }

  /**
   * Bring the base branch as it is now into this build's branch, before it
   * is handed over.
   *
   * A build starts from the base of when it began, and other merges move the
   * base on while it runs: with two builds at once, the second pull request
   * to arrive was often unmergeable on arrival. Merging here — not rebasing,
   * which would rewrite commits a reviewer may already have read on a
   * continued branch — means the pull request is mergeable when it opens,
   * and the checks that run next run on what would actually land.
   *
   * A conflict leaves the merge in progress, with the files named, for the
   * agent to resolve and concludeMerge to finish. A merge an earlier attempt
   * left half-done is abandoned first and made again.
   */
  async catchUp(
    tenantId: string,
    repo: ExecutionRepository,
    dir: string
  ): Promise<{ base: string; outcome: 'up_to_date' | 'merged' | 'conflicts'; conflicts: string[] }> {
    if (await this.merging(dir)) await this.git(dir, 'merge --abort');
    const base = await this.baseCommit(tenantId, repo);
    if (!/^[0-9a-f]{40}$/i.test(base)) throw new Error(`Not a commit: ${base}`);
    if (await this.contains(dir, base)) return { base, outcome: 'up_to_date', conflicts: [] };
    try {
      await this.git(
        dir,
        `-c user.name=${posixQuote('mvpfy worker')} -c user.email=${posixQuote('worker@mvpfy.local')} ` +
          `merge --no-ff --no-edit -m ${posixQuote(`Merge the latest ${repo.base_branch} in`)} ${base}`
      );
      return { base, outcome: 'merged', conflicts: [] };
    } catch (error) {
      const conflicts = await this.conflicted(dir);
      if (conflicts.length === 0) {
        if (await this.merging(dir)) await this.git(dir, 'merge --abort').catch(() => undefined);
        throw error;
      }
      return { base, outcome: 'conflicts', conflicts };
    }
  }

  /**
   * Finish a merge catchUp left in conflict, once the agent has resolved it.
   * Refused — and the merge abandoned, the branch back as it was built —
   * while any of the files still holds a conflict marker: a pull request
   * with `<<<<<<<` in it is worse than one that needs a rebase.
   */
  async concludeMerge(
    dir: string,
    conflicts: string[],
    base: string
  ): Promise<{ ok: true; head: string } | { ok: false; unresolved: string[] }> {
    if (!(await this.merging(dir))) {
      // The agent finished the merge itself, against the instruction. Fine
      // when it holds the base; otherwise it was abandoned.
      return (await this.contains(dir, base))
        ? { ok: true, head: await this.headCommit(dir) }
        : { ok: false, unresolved: conflicts };
    }
    const unresolved = conflicts.filter((file) => {
      const at = path.join(dir, file);
      if (!fs.existsSync(at)) return false; // Resolved by deleting it.
      try {
        return /^(<{7}|>{7})( |$)/m.test(fs.readFileSync(at, 'utf8'));
      } catch {
        return true;
      }
    });
    if (unresolved.length > 0) {
      await this.git(dir, 'merge --abort').catch(() => undefined);
      return { ok: false, unresolved };
    }
    const { paths } = await this.uncommitted(dir);
    // A file the base deleted arrives as a deletion already in the index
    // (`D `): in neither index nor tree, so `git add -- path` of it fails
    // with "pathspec did not match any files" and the whole build is lost.
    // It is committed as staged; only paths still in the index or on disk
    // are added (the same rule as commit()).
    if (paths.length > 0) {
      const inIndex = new Set(
        (await this.git(dir, `ls-files -z -- ${paths.map(posixQuote).join(' ')}`)).split('\0').filter(Boolean)
      );
      const addable = paths.filter((p) => inIndex.has(p) || fs.existsSync(path.join(dir, p)));
      if (addable.length > 0) await this.git(dir, `add -A -- ${addable.map(posixQuote).join(' ')}`);
    }
    const left = await this.conflicted(dir);
    if (left.length > 0) {
      await this.git(dir, 'merge --abort').catch(() => undefined);
      return { ok: false, unresolved: left };
    }
    await this.git(
      dir,
      `-c user.name=${posixQuote('mvpfy worker')} -c user.email=${posixQuote('worker@mvpfy.local')} ` +
        'commit --no-verify --no-edit'
    );
    return { ok: true, head: await this.headCommit(dir) };
  }

  private async merging(dir: string): Promise<boolean> {
    return this.git(dir, 'rev-parse -q --verify MERGE_HEAD').then(
      () => true,
      () => false
    );
  }

  private async contains(dir: string, commit: string): Promise<boolean> {
    return this.git(dir, `merge-base --is-ancestor ${commit} HEAD`).then(
      () => true,
      () => false
    );
  }

  private async conflicted(dir: string): Promise<string[]> {
    const out = await this.git(dir, 'diff --name-only --diff-filter=U -z').catch(() => '');
    return out.split('\0').filter(Boolean);
  }

  async hasBranch(dir: string, branch: string): Promise<boolean> {
    try {
      await this.git(dir, `rev-parse --verify ${posixQuote(`refs/heads/${branch}`)}`);
      return true;
    } catch {
      return false;
    }
  }

  async headCommit(dir: string): Promise<string> {
    return (await this.git(dir, 'rev-parse HEAD')).trim();
  }

  /** True when the checkout holds changes nobody has committed. */
  /**
   * Work that never reached the branch. A withheld credential is not work.
   */
  async hasUncommittedChanges(dir: string): Promise<boolean> {
    return (await this.uncommitted(dir)).paths.length > 0;
  }

  /** Commits on this branch that are not in the base commit. */
  async commitsSince(dir: string, baseCommit: string): Promise<CommitRecord[]> {
    const out = await this.git(
      dir,
      `log --no-merges --format=${posixQuote(`%H${FIELD}%s${RECORD}`)} ` +
        `${posixQuote(`${baseCommit}..HEAD`)}`
    );
    return out
      .split(RECORD)
      .map((row) => row.trim())
      .filter(Boolean)
      .map((row) => {
        const [sha, subject] = row.split(FIELD);
        return { sha: (sha ?? '').trim(), subject: (subject ?? '').trim() };
      })
      .filter((c) => /^[0-9a-f]{7,40}$/i.test(c.sha));
  }

  /**
   * Commit whatever the agent left behind, by path.
   *
   * `git add -A` would sweep in anything the agent dropped in the checkout,
   * which on a bad day is a .env it wrote while debugging. The caller passes
   * the paths it means.
   */
  async commit(dir: string, message: string, paths: string[]): Promise<string | null> {
    if (paths.length === 0) return null;
    // A deletion already in the index (`D `, e.g. brought in by merging main)
    // is in neither index nor tree, and `git add -- path` of it fails with
    // "pathspec did not match any files". It is committed as staged, so only
    // paths still in the index or on disk are added.
    const quoted = paths.map(posixQuote).join(' ');
    const inIndex = new Set((await this.git(dir, `ls-files -z -- ${quoted}`)).split('\0').filter(Boolean));
    const addable = paths.filter((p) => inIndex.has(p) || fs.existsSync(path.join(dir, p)));
    if (addable.length) await this.git(dir, `add -- ${addable.map(posixQuote).join(' ')}`);
    const staged = await this.git(dir, 'diff --cached --name-only');
    if (!staged.trim()) return null;
    await this.git(
      dir,
      `-c user.name=${posixQuote('mvpfy worker')} ` +
        `-c user.email=${posixQuote('worker@mvpfy.local')} ` +
        `commit --no-verify -m ${posixQuote(message)}`
    );
    return this.headCommit(dir);
  }

  /**
   * Everything the agent changed or added, as paths git will take — less any
   * new file that looks like a credential (see parseStatus).
   */
  /**
   * Everything the agent left behind, split into what may be committed and
   * what is being withheld because it looks like a credential.
   *
   * One reader, because there used to be two and they disagreed. This one
   * withheld an untracked `.env`; `hasUncommittedChanges` asked git again
   * without the filter and still saw it, so the publish step decided work
   * had been left behind and failed the whole execution — on exactly the
   * case the withholding exists for. A secret that is skipped must not also
   * look like unfinished work.
   */
  async uncommitted(dir: string): Promise<{ paths: string[]; withheld: string[] }> {
    const out = await this.git(dir, 'status --porcelain=v1 -z --untracked-files=all');
    return parseStatus(out);
  }

  async changedPaths(dir: string): Promise<string[]> {
    return (await this.uncommitted(dir)).paths;
  }

  /**
   * Push the execution branch.
   *
   * The one hard rule in this file: the worker's output is a branch and a
   * pull request, and a push that would land on the base branch is refused
   * rather than attempted. `--force-with-lease` is deliberate too — a
   * reassigned execution must not overwrite what the newer attempt pushed,
   * and a lease failure here is the signal that one did.
   */
  async push(dir: string, branch: string, baseBranch: string): Promise<void> {
    if (branch === baseBranch) {
      throw new Error(`Refusing to push to the base branch ${baseBranch}`);
    }
    if (!validRef(branch)) throw new Error(`Refusing to push an unusable ref: ${branch}`);
    try {
      await this.git(
        dir,
        `push --force-with-lease -u origin ${posixQuote(`${branch}:refs/heads/${branch}`)}`
      );
    } catch (err) {
      // The connection can drop after the remote has taken the push ("RPC
      // failed; curl 92" with the remote's "Create a pull request" lines in
      // the same output). The branch is there, so failing would discard
      // finished work: ask the remote what it holds and carry on when it is
      // this commit.
      if (!(await this.remoteHasHead(dir, branch))) throw err;
    }
  }

  /** Whether origin's `branch` is exactly the commit checked out in `dir`. */
  private async remoteHasHead(dir: string, branch: string): Promise<boolean> {
    try {
      const head = (await this.git(dir, 'rev-parse HEAD')).trim();
      const listed = await this.git(dir, `ls-remote origin ${posixQuote(`refs/heads/${branch}`)}`, 60_000);
      const sha = listed.trim().split(/\s+/)[0] ?? '';
      return /^[0-9a-f]{40}$/i.test(head) && sha.toLowerCase() === head.toLowerCase();
    } catch {
      return false;
    }
  }

  /**
   * Push what a detached checkout holds onto a branch of the remote: a test
   * link's checkout after a change made in its chat. Never forced — when
   * the branch has moved on, the push fails and nothing is overwritten —
   * and never onto the base branch.
   */
  async pushHead(dir: string, branch: string, baseBranch: string): Promise<void> {
    if (branch === baseBranch) throw new Error(`Refusing to push to the base branch ${baseBranch}`);
    if (!validRef(branch)) throw new Error(`Refusing to push an unusable ref: ${branch}`);
    await this.git(dir, `push origin ${posixQuote(`HEAD:refs/heads/${branch}`)}`);
  }

  /** Undo one commit with a new one, leaving history as it was. */
  async revert(dir: string, sha: string): Promise<string> {
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`Not a commit: ${sha}`);
    await this.git(
      dir,
      `-c user.name=${posixQuote('mvpfy worker')} -c user.email=${posixQuote('worker@mvpfy.local')} ` +
        `revert --no-edit ${sha}`
    );
    return this.headCommit(dir);
  }

  /**
   * Move a test link's checkout back to a commit, dropping what came after.
   * Only ever for a change made in its chat that was never pushed.
   */
  async resetTo(dir: string, ref: string): Promise<void> {
    if (!/^[0-9a-f]{7,40}\^?$/i.test(ref)) throw new Error(`Not a commit: ${ref}`);
    await this.git(dir, `reset --hard ${ref}`);
  }

  /** Whether this checkout has this commit. */
  async hasCommit(dir: string, sha: string): Promise<boolean> {
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) return false;
    return this.git(dir, `cat-file -e ${sha}^{commit}`).then(
      () => true,
      () => false
    );
  }

  /** Keep a path out of every commit made in this checkout, whatever its .gitignore says. */
  async exclude(dir: string, pattern: string): Promise<void> {
    const file = (await this.git(dir, 'rev-parse --git-path info/exclude')).trim();
    const at = path.isAbsolute(file) ? file : path.join(dir, file);
    const kept = fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : '';
    if (kept.split('\n').includes(pattern)) return;
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.appendFileSync(at, `${kept && !kept.endsWith('\n') ? '\n' : ''}${pattern}\n`);
  }

  /** The remote as git has it, for telling GitHub which repository this is. */
  async originUrl(dir: string): Promise<string> {
    return (await this.git(dir, 'remote get-url origin')).trim();
  }
}

/**
 * A file name that holds a secret, not code: `.env` and its variants, keys and
 * certificates, package-manager and cloud credentials. Templates meant to be
 * committed (`.env.example`) are not.
 */
export function looksLikeSecret(file: string): boolean {
  const parts = file.split('/');
  const name = (parts[parts.length - 1] ?? '').toLowerCase();
  if (parts.slice(0, -1).some((dir) => dir === '.ssh' || dir === '.aws' || dir === '.gnupg')) {
    return true;
  }
  if (/^\.env(\..+)?$/.test(name)) return !/\.(example|sample|template|dist)$/.test(name);
  if (/\.(pem|key|p12|pfx|jks|keystore|kdbx)$/.test(name)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(name)) return !name.endsWith('.pub');
  return ['.npmrc', '.netrc', '.pypirc', '.git-credentials', 'credentials.json'].includes(name);
}

/**
 * `git status --porcelain=v1 -z` read as the paths to commit.
 *
 * Each entry is `XY path`, except a rename or copy, which is `XY new` followed
 * by the original path as an entry of its own — taking that one as `XY path`
 * too cut three characters off it, and `git add` then failed the repository.
 * Only the new side is taken; the rename is already staged, removal and all.
 *
 * Untracked files are new work and are committed, with one exception: a new
 * file that looks like a credential (looksLikeSecret) is withheld. The agent
 * runs with permission checks off and sometimes writes a `.env` while
 * debugging; one the repository does not ignore would otherwise be pushed in
 * the pull request. Tracked files are the repository's own choice and pass.
 */
export function parseStatus(out: string): { paths: string[]; withheld: string[] } {
  const entries = out.split('\0');
  const paths: string[] = [];
  const withheld: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (code === '??' && looksLikeSecret(file)) {
      withheld.push(file);
      continue;
    }
    paths.push(file);
    // The original's own entry: consumed, not staged. Porcelain only reports
    // R or C once the rename is in the index, so the removal is already
    // staged — and `git add` of a path in neither index nor tree fails.
    if (code.includes('R') || code.includes('C')) i++;
  }
  return { paths, withheld };
}

/**
 * owner and name out of a clone URL, in the forms GitHub hands out.
 *
 * Read rather than assumed because a pull request has to be reported against
 * the repository GitHub knows, and two repositories in one assignment may
 * share a basename.
 */
export function parseGitHubRepo(url: string): { owner: string; name: string } | null {
  const text = url.trim().replace(/\.git$/, '');
  const scp = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?<owner>[^/]+)\/(?<name>[^/]+)$/.exec(text);
  if (scp?.groups) return { owner: scp.groups.owner, name: scp.groups.name };
  try {
    const parsed = new URL(text);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    return { owner: parts[parts.length - 2], name: parts[parts.length - 1] };
  } catch {
    return null;
  }
}

/**
 * Empty a directory through the tenant's Docker engine, which sees the work
 * volume at the same path and may remove what a product's root-run
 * container left in it. Run where the engine is reachable: the sandbox.
 */
export function removeThroughEngine(
  runner: CommandRunner,
  env: NodeJS.ProcessEnv
): (dir: string) => Promise<void> {
  return async (dir) => {
    if (!path.isAbsolute(dir) || dir.includes('..') || /[\s'"$`\\]/.test(dir)) {
      throw new Error(`Refusing to remove ${dir}`);
    }
    const res = await runner.run(
      `docker run --rm -v ${posixQuote(`${dir}:/w`)} ${CLEANER_IMAGE} find /w -mindepth 1 -delete`,
      // From beside it: the sandbox runs commands only under the work volume.
      { cwd: path.dirname(dir), env, timeoutMs: 5 * 60_000 }
    );
    if (res.code !== 0) {
      throw new Error(
        `Could not clear ${path.basename(dir)} through the engine: ${res.stderr.trim()}`
      );
    }
  };
}

/** A small image with find, pinned like the engine's own. */
export const CLEANER_IMAGE = 'alpine:3.20.3';
