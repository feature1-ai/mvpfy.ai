import { EvalCasesFetch, rawForReport, readEvalCases, readEvalsOutput, scoreLine } from './evals';
import type { ToolResult } from './feature1Mcp';
import { workKindOf } from './feature1Reader';
import { sameCauseSection } from './sameCause';

/**
 * What a pulled build tells Feature1 about the stories it builds
 * (FEA-US-618).
 *
 * A pulled build runs against an in-memory Feature1 (index.ts), so without
 * this the real story never moved: it read "not started" for the whole build,
 * no pull request was attached to it, and a build that stopped said nothing
 * where the PM looks. These are the same MCP calls a developer makes, through
 * the connection the pull used.
 *
 * Deliberately not here: marking a story Ready for testing. Feature1 moves a
 * story to In review once its criteria are done, a pull request is attached
 * and a reviewer is set; the reviewer's approval is what sends it to testing.
 * A runner that marked it ready itself would skip the review.
 */
export interface LifecycleMcp {
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

/** A story Feature1 would not start, left out of a feature build. */
export interface SkippedStory {
  code: string;
  reason: string;
}

export type StartOutcome =
  { ok: true; started: string[]; skipped: SkippedStory[] } | { ok: false; reason: string };

/** What was verified for a repository, for the evidence comment. */
export interface RepositoryEvidence {
  name: string;
  headCommit: string;
  tests: string[];
  pullRequests: string[];
  outcome: 'pr_created' | 'no_changes';
}

/** An eval command's output on the finished build (store.ts RepositoryCheckpoint.evals). */
export interface EvalsRun {
  /** The repository, named in the log line when the build has more than one run. */
  repository: string;
  output: string;
  commit: string;
  pullRequestUrl?: string | null;
  /** The agent-spec version of Feature1's cases the run used, if it used them. */
  specVersion?: number | null;
}

/** Stories and bugs: the work items whose criteria Feature1 tracks one by one. */
export function trackedCodes(codes: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const code of codes) {
    if (!code) continue;
    const kind = workKindOf(code);
    if ((kind === 'story' || kind === 'bug') && !out.includes(code)) out.push(code);
  }
  return out;
}

export class Feature1Lifecycle {
  constructor(
    private readonly mcp: LifecycleMcp,
    private readonly log: (line: string) => void = () => {}
  ) {}

  /**
   * Start every criterion of every story, before any change is made.
   *
   * Feature1 checks readiness here, as it does for a person (a design that is
   * not Ready, criteria not approved). A story it refuses is left out of the
   * build with Feature1's own words as the reason, and the rest go ahead: one
   * unready story used to stop a whole feature, so a feature with three ready
   * stories and nine drafts built nothing. Only when no story can be started
   * does the build stop.
   */
  async start(codes: string[]): Promise<StartOutcome> {
    const started: string[] = [];
    const skipped: SkippedStory[] = [];
    for (const code of codes) {
      try {
        await this.mcp.call('mark_all_acs_in_progress', { session_id: code });
        this.log(`${code}: criteria marked in progress in Feature1`);
        started.push(code);
      } catch (error) {
        const why = (error as Error).message.replace(/^Bulk AC lifecycle update failed:\s*/i, '');
        skipped.push({ code, reason: why });
        if (codes.length > 1) this.log(`${code}: skipped, not ready in Feature1: ${why}`);
      }
    }
    if (started.length === 0) {
      const reason = skipped
        .map((s) => `${s.code} could not be started in Feature1: ${s.reason}`)
        .join('\n');
      return { ok: false, reason };
    }
    return { ok: true, started, skipped };
  }

  /** Attach each pull request to each story, as soon as it exists. */
  async attach(codes: string[], pullRequests: string[]): Promise<void> {
    for (const code of codes) {
      for (const url of pullRequests) {
        try {
          await this.mcp.call('attach_pr', { session_id: code, pr_url: url });
          this.log(`${code}: attached ${url}`);
        } catch (error) {
          this.log(`${code}: could not attach ${url}: ${(error as Error).message}`);
        }
      }
    }
  }

  /**
   * Report each eval run to every story in the build (report_eval_run), so
   * the score is on the feature whether or not the coding agent reported it.
   * Feature1 refuses a story whose feature has no agent spec; that is one
   * line in the log and nothing more. Never throws: a score is information,
   * never a reason to fail a build.
   */
  async reportEvals(codes: string[], runs: EvalsRun[]): Promise<void> {
    for (const run of runs) {
      const label = runs.length > 1 ? `evals in ${run.repository}` : 'evals';
      const score = readEvalsOutput(run.output);
      if (!score.ok) {
        this.log(`${label}: not reported, ${score.reason}`);
        continue;
      }
      const reported: string[] = [];
      for (const code of codes) {
        const args = {
          session_id: code,
          raw: rawForReport(run.output),
          commit_sha: run.commit,
          ...(run.pullRequestUrl ? { pull_request_url: run.pullRequestUrl } : {}),
        };
        try {
          if (run.specVersion == null) await this.mcp.call('report_eval_run', args);
          else {
            // An older Feature1 may refuse spec_version: once more without it.
            await this.mcp
              .call('report_eval_run', { ...args, spec_version: run.specVersion })
              .catch(() => this.mcp.call('report_eval_run', args));
          }
          reported.push(code);
        } catch (error) {
          this.log(`${label}: not reported to ${code}: ${oneLine((error as Error).message)}`);
        }
      }
      this.log(
        `${label}: ${scoreLine(score)}` +
          (reported.length ? ` · reported to ${reported.join(', ')}` : ' · not reported')
      );
    }
  }

  /**
   * The latest Ready eval cases of the build's feature (get_eval_cases). The
   * stories of one build share a feature, so the first story Feature1
   * answers for is enough. Never throws: an older Feature1 without the tool,
   * or a feature with no agent spec, is a reason, and the repository's own
   * cases are run instead.
   */
  async latestEvalCases(codes: string[]): Promise<EvalCasesFetch> {
    const reasons: string[] = [];
    for (const code of codes) {
      try {
        const answer = await this.mcp.call('get_eval_cases', { session_id: code });
        const read = readEvalCases(answer.text);
        if (read.ok) return read;
        reasons.push(`${code}: ${read.reason}`);
      } catch (error) {
        reasons.push(`${code}: ${oneLine((error as Error).message)}`);
      }
    }
    if (!reasons.length) return { ok: false, reason: 'no story to ask for' };
    // One story's refusal is usually every story's: say it once.
    const distinct = [...new Set(reasons.map((r) => r.replace(/^[^:]+: /, '')))];
    return { ok: false, reason: distinct.length === 1 ? (distinct[0] ?? '') : reasons.join('; ') };
  }

  /**
   * A finished build: criteria done, with what was verified and at which
   * commit as the evidence on the story.
   */
  async finish(
    codes: string[],
    runLabel: string,
    evidence: RepositoryEvidence[],
    sameCause: string[] = []
  ): Promise<void> {
    const body = evidenceComment(runLabel, evidence, sameCause);
    for (const code of codes) {
      try {
        await this.mcp.call('mark_all_acs_implementation_done', { session_id: code });
        this.log(`${code}: criteria marked done in Feature1`);
      } catch (error) {
        this.log(`${code}: could not mark the criteria done: ${(error as Error).message}`);
      }
      await this.comment(code, body);
    }
  }

  /**
   * After a fix for requested changes is on the item's pull request, with its
   * checks passing: back to the reviewer (request_review). True when it went
   * back; false when the item was not waiting on requested changes, which
   * Feature1 refuses and is no failure here.
   */
  async reviewAgain(code: string): Promise<boolean> {
    try {
      await this.mcp.call('request_review', { session_id: code });
      this.log(`${code}: sent back to its reviewer`);
      return true;
    } catch (error) {
      const message = (error as Error).message;
      if (/requested changes|NOT_CHANGES_REQUESTED/i.test(message)) return false;
      throw error;
    }
  }

  /** A build that stopped: what stopped it, and what lets it go on. */
  async stopped(codes: string[], runLabel: string, cause: string, next: string): Promise<void> {
    const body = `mvpfy runner · ${runLabel} stopped.\n\nWhy: ${cause}\n\nNext: ${next}`;
    for (const code of codes) await this.comment(code, body);
  }

  /** A comment on a story or bug, against its current revision. */
  private async comment(code: string, body: string): Promise<void> {
    try {
      const context = await this.mcp.call('get_story_change_context', { session_id: code });
      const revision = context.structured?.revision;
      if (typeof revision !== 'string' || !revision) {
        this.log(`${code}: no revision to comment against`);
        return;
      }
      await this.mcp.call('add_user_story_comment', {
        session_id: code,
        expected_revision: revision,
        reason: body.slice(0, 5_000),
      });
    } catch (error) {
      this.log(`${code}: could not comment: ${(error as Error).message}`);
    }
  }
}

/** The evidence comment: per repository, the commit verified and what ran. */
export function evidenceComment(
  runLabel: string,
  evidence: RepositoryEvidence[],
  sameCause: string[] = []
): string {
  const lines = [`mvpfy runner · ${runLabel} built and checked this.`];
  for (const repo of evidence) {
    lines.push('');
    if (repo.outcome === 'no_changes') {
      lines.push(`${repo.name}: unchanged (${repo.headCommit.slice(0, 12)}).`);
      continue;
    }
    lines.push(`${repo.name} at ${repo.headCommit.slice(0, 12)}:`);
    for (const test of repo.tests) lines.push(`- passed: ${test}`);
    for (const url of repo.pullRequests) lines.push(`- pull request: ${url}`);
  }
  if (sameCause.length)
    lines.push('', ...sameCauseSection(sameCause, 'Same cause, not fixed here:'));
  lines.push('', 'It is ready for its reviewer; the review decides when it goes to testing.');
  return lines.join('\n');
}

/**
 * A criterion's short name for a log line: its title when it has one, else
 * the start of its text, on one line.
 */
export function criterionTitle(criterion: unknown): string {
  if (typeof criterion === 'string') return oneLine(criterion);
  if (!criterion || typeof criterion !== 'object') return '';
  const c = criterion as Record<string, unknown>;
  for (const key of ['title', 'description', 'text', 'acceptanceCriteria', 'criterion', 'name']) {
    const value = c[key];
    if (typeof value === 'string' && value.trim()) return oneLine(value);
  }
  return '';
}

function oneLine(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > 140 ? `${flat.slice(0, 139)}…` : flat;
}
