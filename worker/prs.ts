import * as fs from 'node:fs';
import * as path from 'node:path';
import { sameCauseSection } from './sameCause';
/**
 * A pull request as the worker records it.
 *
 * Richer than what Feature1 takes — it accepts a URL and resolves the rest
 * itself — because the worker has to recognise its own pull request on a
 * later attempt, and a URL alone does not say which repository or branch it
 * belongs to.
 */
export interface PullRequestRecord {
  url: string;
  number: number;
  repositoryOwner: string;
  repositoryName: string;
  headBranch: string;
  baseBranch: string;
  /** False when this attempt found an existing pull request and reused it. */
  createdByThisAttempt: boolean;
  /** OPEN, CLOSED or MERGED, as GitHub says; absent when not read. */
  state?: string;
}
import { CommandRunner } from './exec';
import { posixQuote, parseGitHubRepo } from './git';
import { Redactor } from './redact';
import { CommandAuth, noAuth } from './credentials';

/**
 * Opening exactly one pull request per repository per execution, however
 * many times the worker is interrupted and resumed.
 *
 * The desktop app learns a pull request's URL by reading it out of an agent's
 * log. That is fine with somebody watching and useless here: a push can
 * succeed while the response is lost, a worker can be killed between opening
 * a pull request and recording it, and in both cases the log is gone. So the
 * question "is there already a pull request for this work?" is asked of
 * GitHub, by repository and head branch — the two things that are still true
 * after a crash — and never of a log.
 *
 * Everything in this file therefore has to be safe to call twice.
 */

export interface PullRequestTarget {
  worktree: string;
  owner: string;
  name: string;
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
}

/**
 * The part of a pull request's description the worker owns.
 *
 * Everything between these two markers is rewritten on every build of the
 * item; everything outside them is the reviewers' and is never touched. A
 * rerun therefore updates its own summary in place while notes people added
 * above or below it survive.
 */
export const MANAGED_START = '<!-- mvpfy:managed:start -->';
export const MANAGED_END = '<!-- mvpfy:managed:end -->';

export function managedSection(body: string): string {
  return `${MANAGED_START}\n${body.trim()}\n${MANAGED_END}`;
}

/**
 * The description with the worker's section replaced by `managed`.
 *
 * - Marked: only the text between the markers changes.
 * - Unmarked, written by an older worker (its heading, "Built by a mvpfy
 *   worker" and the execution line): that block is the worker's; it is
 *   replaced and anything around it kept.
 * - Anything else: the new section goes on top and the description is kept
 *   below it, word for word.
 */
export function mergeManagedBody(current: string, managed: string): string {
  const section = managedSection(managed);
  const start = current.indexOf(MANAGED_START);
  const end = current.indexOf(MANAGED_END);
  if (start >= 0 && end > start && current.indexOf(MANAGED_START, start + 1) < 0) {
    return current.slice(0, start) + section + current.slice(end + MANAGED_END.length);
  }
  const built = current.indexOf('Built by a mvpfy worker');
  const exec = current.search(/<sub>execution `[^`]*`[^\n]*<\/sub>/);
  if (built >= 0 && exec > built) {
    const headingAt = current.lastIndexOf('## ', built);
    const from = headingAt >= 0 ? headingAt : built;
    const lineEnd = current.indexOf('\n', exec);
    const to = lineEnd >= 0 ? lineEnd : current.length;
    return current.slice(0, from) + section + current.slice(to);
  }
  const kept = current.trim();
  return kept ? `${section}\n\n${kept}\n` : section;
}

export class PullRequestError extends Error {
  constructor(
    message: string,
    readonly detail: string
  ) {
    super(message);
    this.name = 'PullRequestError';
  }
}

export class PullRequests {
  constructor(
    private readonly runner: CommandRunner,
    private readonly redactor: Redactor,
    private readonly env: NodeJS.ProcessEnv = process.env,
    /** Authorises each command as it runs, so a token can change mid-life. */
    private readonly auth: CommandAuth = noAuth
  ) {}

  private async gh(cwd: string, args: string, timeoutMs = 120_000) {
    return this.runner.run(`gh ${args}`, {
      cwd,
      env: this.auth.apply({ ...this.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }),
      timeoutMs,
    });
  }

  /**
   * The pull request already open for this branch, if there is one.
   *
   * Asked by head branch rather than by URL. `--state all` on purpose: a
   * closed pull request for this branch still means the worker must not open
   * a second, and the caller is told rather than left to find out — ensure()
   * refuses one that is not open (see `state`).
   */
  /** Say something on a pull request, as the signed-in GitHub account. */
  async comment(
    target: Pick<PullRequestTarget, 'worktree' | 'owner' | 'name'>,
    number: number,
    body: string
  ): Promise<boolean> {
    const res = await this.gh(
      target.worktree,
      `pr comment ${number} --repo ${posixQuote(`${target.owner}/${target.name}`)} ` +
        `--body ${posixQuote(body.slice(0, 60_000))}`
    );
    return res.code === 0;
  }

  /**
   * The open pull request an earlier build opened for this item, if any: a
   * runner branch (`mvpfy/…`) whose title starts with the item's code, the
   * way the engine titles them. The newest when there is more than one.
   */
  async openForItem(
    cwd: string,
    owner: string,
    name: string,
    code: string
  ): Promise<{ url: string; number: number; headBranch: string } | null> {
    const wanted = code.trim();
    if (!/^[A-Za-z0-9]+(-[A-Za-z0-9]+)*-\d+$/.test(wanted)) return null;
    const res = await this.gh(
      cwd,
      `pr list --repo ${posixQuote(`${owner}/${name}`)} --state open ` +
        `--search ${posixQuote(`${wanted} in:title`)} --limit 20 --json number,url,title,headRefName`
    );
    if (res.code !== 0) return null;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = JSON.parse(res.stdout.trim() || '[]');
    } catch {
      return null;
    }
    const mine = rows
      .filter((r) => {
        const title = String(r.title ?? '');
        return (
          (title === wanted || title.startsWith(`${wanted} `)) &&
          String(r.headRefName ?? '').startsWith('mvpfy/') &&
          /^https:\/\/github\.com\//.test(String(r.url ?? ''))
        );
      })
      .sort((a, b) => Number(b.number) - Number(a.number));
    const row = mine[0];
    if (!row || !Number.isFinite(Number(row.number))) return null;
    return { url: String(row.url), number: Number(row.number), headBranch: String(row.headRefName) };
  }

  /** Close a pull request with a comment saying why. */
  async close(cwd: string, owner: string, name: string, number: number, comment: string): Promise<boolean> {
    const res = await this.gh(
      cwd,
      `pr close ${number} --repo ${posixQuote(`${owner}/${name}`)} --comment ${posixQuote(comment.slice(0, 60_000))}`
    );
    return res.code === 0;
  }

  async findExisting(target: PullRequestTarget): Promise<PullRequestRecord | null> {
    const res = await this.gh(
      target.worktree,
      `pr list --repo ${posixQuote(`${target.owner}/${target.name}`)} ` +
        `--head ${posixQuote(target.headBranch)} --state all --limit 5 ` +
        `--json number,url,headRefName,baseRefName,state`
    );
    if (res.code !== 0) return null;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = JSON.parse(res.stdout.trim() || '[]');
    } catch {
      return null;
    }
    // Matched on the branch again here, not just trusted from the query: a
    // wrong pull request attached to an artifact is worse than none.
    const mine = rows.filter((r) => String(r.headRefName ?? '') === target.headBranch);
    // An open one first, when the branch has had several.
    const row = mine.find((r) => String(r.state ?? 'OPEN').toUpperCase() === 'OPEN') ?? mine[0];
    if (!row) return null;
    const number = Number(row.number);
    const url = String(row.url ?? '');
    if (!Number.isFinite(number) || !/^https:\/\/github\.com\//.test(url)) return null;
    return {
      url,
      number,
      repositoryOwner: target.owner,
      repositoryName: target.name,
      headBranch: target.headBranch,
      baseBranch: String(row.baseRefName ?? target.baseBranch),
      createdByThisAttempt: false,
      state: String(row.state ?? 'OPEN').toUpperCase(),
    };
  }

  /**
   * One pull request for this branch, created only if there is not one.
   *
   * The create is still attempted when the lookup found nothing, and a
   * failure is re-checked rather than believed: between looking and creating,
   * another attempt of the same execution may have opened one, and GitHub
   * refusing with "already exists" is then the correct outcome rather than an
   * error worth reporting.
   */
  async ensure(target: PullRequestTarget): Promise<PullRequestRecord> {
    const existing = await this.findExisting(target);
    // A closed or merged one still means no second is opened — but it is not
    // this attempt's result either. It used to be returned as though it were,
    // and reported to Feature1 as the pull request for work it never held.
    if (existing && existing.state && existing.state !== 'OPEN') {
      throw new PullRequestError(
        `The pull request for ${target.headBranch} is already ${existing.state.toLowerCase()} ` +
          `(${existing.url}). Reopen it, or delete the branch so a new one can be opened.`,
        ''
      );
    }
    if (existing) return existing;

    const bodyFile = path.join(target.worktree, '.mvpfy-pr-body.md');
    // The body is written through the redactor: it is the most public thing
    // the worker produces, and an agent that pasted a token into its summary
    // must not have it published.
    fs.writeFileSync(bodyFile, this.redactor.redact(managedSection(target.body)), 'utf8');
    try {
      const res = await this.gh(
        target.worktree,
        `pr create --repo ${posixQuote(`${target.owner}/${target.name}`)} ` +
          `--base ${posixQuote(target.baseBranch)} --head ${posixQuote(target.headBranch)} ` +
          `--title ${posixQuote(target.title.replace(/\s+/g, ' ').trim())} ` +
          `--body-file ${posixQuote(bodyFile)}`
      );
      if (res.code === 0) {
        // Read it back rather than parsing the create output: what matters is
        // what GitHub now holds, and that is the same question as before.
        const made = await this.findExisting(target);
        if (made) return { ...made, createdByThisAttempt: true };
      }
      // Creating failed, or succeeded in a way we could not read. Either way
      // the only safe next move is to look again.
      const afterward = await this.findExisting(target);
      if (afterward) return afterward;
      throw new PullRequestError(
        `Could not open a pull request for ${target.owner}/${target.name}`,
        this.redactor.line(res.stderr || res.stdout)
      );
    } finally {
      fs.rmSync(bodyFile, { force: true });
    }
  }

  /**
   * Rewrite the worker's section of an open pull request's description for a
   * new build, keeping every word outside it.
   *
   * The description is read again just before writing; if somebody changed it
   * in between, the merge is redone on their version, so their edit is never
   * overwritten. Returns false when it could not be read or written: the
   * caller says the refresh is incomplete, and nothing else is opened.
   */
  async refreshBody(
    target: Pick<PullRequestTarget, 'worktree' | 'owner' | 'name'>,
    number: number,
    managed: string
  ): Promise<boolean> {
    const repo = posixQuote(`${target.owner}/${target.name}`);
    const read = async (): Promise<string | null> => {
      const res = await this.gh(target.worktree, `pr view ${number} --repo ${repo} --json body`);
      if (res.code !== 0) return null;
      try {
        const parsed = JSON.parse(res.stdout.trim() || '{}');
        return typeof parsed.body === 'string' ? parsed.body : '';
      } catch {
        return null;
      }
    };
    const safe = this.redactor.redact(managed);
    let current = await read();
    if (current === null) return false;
    let next = mergeManagedBody(current, safe);
    const again = await read();
    if (again === null) return false;
    if (again !== current) {
      current = again;
      next = mergeManagedBody(current, safe);
    }
    if (next === current) return true;
    const bodyFile = path.join(target.worktree, '.mvpfy-pr-body.md');
    fs.writeFileSync(bodyFile, next, 'utf8');
    try {
      const res = await this.gh(target.worktree, `pr edit ${number} --repo ${repo} --body-file ${posixQuote(bodyFile)}`);
      return res.code === 0;
    } finally {
      fs.rmSync(bodyFile, { force: true });
    }
  }

  /** The repository GitHub knows, from the checkout's own origin. */
  static repoFrom(originUrl: string): { owner: string; name: string } | null {
    return parseGitHubRepo(originUrl);
  }
}

/**
 * The body of a worker's pull request.
 *
 * Says what it built and what it checked, names the execution so a reviewer
 * can find it in Feature1, and contains no credential and no log. The
 * verification table is the point: a reviewer should be able to see at a
 * glance what ran and what did not, rather than taking "the agent finished"
 * as evidence.
 */
export function pullRequestBody(input: {
  artifactCode?: string;
  artifactTitle: string;
  executionId: string;
  requirementsRevision: string;
  acceptanceCriteria: Array<{ id: string; text: string }>;
  verification: Array<{ name: string; outcome: string; reason?: string }>;
  /** Other places with the same cause, reported by the agent and not fixed here. */
  sameCause?: string[];
  /** The agent's own notes for reviewers (prNotes.ts): tables, counts, lists. */
  notes?: string;
}): string {
  const criteria = input.acceptanceCriteria.length
    ? input.acceptanceCriteria.map((ac) => `- ${ac.text}`).join('\n')
    : '_None recorded on the assignment._';
  const checks = input.verification.length
    ? input.verification
        .map((v) => `| ${v.name} | ${v.outcome} | ${v.reason ? v.reason : ''} |`)
        .join('\n')
    : '| — | nothing was verified | |';
  const heading = input.artifactCode
    ? `${input.artifactCode} — ${input.artifactTitle}`
    : input.artifactTitle;
  return [
    `## ${heading}`,
    '',
    'Built by a mvpfy worker. Nothing here has been merged or marked done.',
    '',
    '### Acceptance criteria',
    criteria,
    '',
    '### Verification',
    '',
    '| Check | Outcome | Note |',
    '| --- | --- | --- |',
    checks,
    '',
    ...(input.sameCause?.length
      ? [...sameCauseSection(input.sameCause, '### Same cause, not fixed here'), '']
      : []),
    ...(input.notes?.trim() ? ['### Notes from the build', '', input.notes.trim(), ''] : []),
    `<sub>execution \`${input.executionId}\` · requirements \`${input.requirementsRevision}\`</sub>`,
    '',
  ].join('\n');
}
