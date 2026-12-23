import * as fs from 'node:fs';
import * as path from 'node:path';
import { CliAgentRunner } from './agentRun';
import { agentEnv, checkEnv } from './childEnv';
import { EngineHost, engineHostFrom, withEngine } from './engineHost';
import { applyRecipe, keepRecipe, prepareCheckout } from './prepare';
import { readGuidance } from './guidance';
import { applyLinkSettings, readLinkSettings } from './linkSettings';
import {
  EnvironmentData,
  EnvironmentDataError,
  databaseUrl,
  onThisMachine,
  readDataPassword,
  readEnvironmentData,
  reachableHost,
  writeDataOverride,
} from './environmentData';
import { DoctorCheck, doctorLines, fileCheck, recipeFile, runDoctor } from './doctor';
import { agentStep } from './setup';
import {
  PREVIEW_NAME,
  LinkAddresses,
  PreviewError,
  PreviewRecord,
  clearEngine,
  previewComment,
  recipeDigest,
  restartPreview,
  startPreview,
  stopPreview,
  switchPreview,
} from './preview';
import { validPullRequestUrl } from '../shared/runner/validate';
import { uuidFor } from './project';
import { UUID } from '../shared/runner/validate';
import {
  checkOutWorkspace,
  repositoryFolders,
  switchWorkspace,
  workspaceDir,
} from './workspaceCheckout';
import { planOf, readReview, reviewLine, reviewPrompt } from './review';
import { ChatRepository, ChatRequest, ChatSession, chatLine, chatTurn, chatUndo } from './chat';
import {
  WorkerConfig,
  commandFrom,
  configFromEnv,
  configWithoutRunner,
  secretsDirFrom,
  secretsIn,
  workerNameFrom,
  workerRootFrom,
} from './config';
import { ExecutionCredentialSession, ghLoginToken, operatorGithubToken } from './credentials';
import { ExecutionEngine } from './engine';
import { CommandRunner, ShellRunner } from './exec';
import { FakeFeature1 } from './fakeFeature1';
import { Git, posixQuote, removeThroughEngine } from './git';
import { HttpFeature1Transport } from './httpTransport';
import { Layout, executionBranch } from './layout';
import { PullRequests } from './prs';
import { Redactor } from './redact';
import { RemoteRunner, sandboxClientFrom } from './remoteRunner';
import { SandboxServer, sandboxServerConfigFrom } from './sandbox';
import { ExecutionStore } from './store';
import { Feature1ConnectionStore, readerFor, whoIs } from './feature1Connection';
import { Feature1Lifecycle, RepositoryEvidence, criterionTitle, trackedCodes } from './lifecycle';
import type { EvalCasesSource } from './evals';
import { Feature1Mcp, loadMcpAccess } from './feature1Mcp';
import {
  githubWith,
  onlyProject,
  projectFromFeature1,
  projectsIn,
  repositoriesIn,
} from './projectResolve';
import { Feature1Login } from './feature1Login';
import { FROM_FEATURE1_FILE, Project, ProjectStore, describeProject, projectFrom } from './project';
import { PULLED_LEASE_MS, executionFor } from './pull';
import { RunnerCredentialStore, timeLeft } from './runnerCredential';
import { feature1Step, githubStep, runSetup } from './setup';
import { ShellSetupCommands, TerminalIo } from './setupIo';
import { ensureSignInFolders } from './signInFolders';
import { Feature1Transport } from './transport';
import { VerificationResult, Verifier } from './verify';
import { Worker } from './worker';
import { Confinement, bubblewrapModeFrom, confined, existing } from './bubblewrap';
import {
  CodeFile,
  DATABASE_COLUMNS_SQL,
  DATABASE_FKS_SQL,
  MAP_FILE,
  ProductMap,
  churn,
  databaseTables,
  foldersOf,
  isMappedCode,
  mergeTables,
  readMap,
  readStructure,
  semgrepFindings,
} from './productMap';
import { askPrompt, checkedAnswer } from './mapAsk';

/**
 * The headless entry point.
 *
 * `node dist-worker/worker/index.js`. No Electron, no window, no renderer —
 * the imports above are the proof, and the test beside this file is what
 * keeps it true.
 */

function log(message: string): void {
  // One line with a timestamp, to stdout. A container's logs are the only
  // place anybody will look.
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

/**
 * Where code the worker did not write runs, and with what.
 *
 * The agent, and the repositories' own checks, run in the sandbox when there
 * is one. Git, gh and Feature1 stay here, with the credentials the sandbox
 * never sees. Both get the tenant's own Docker engine when it has one, so the
 * agent can build and start the product it is working on.
 */
async function untrustedSide(
  runner: CommandRunner,
  redactor: Redactor
): Promise<{
  untrusted: CommandRunner;
  agentEnvironment: NodeJS.ProcessEnv;
  checkEnvironment: NodeJS.ProcessEnv;
  engine: EngineHost | null;
}> {
  const sandbox = sandboxClientFrom(process.env);
  let untrusted: CommandRunner = runner;
  if (sandbox) {
    redactor.remember(sandbox.token);
    const remote = new RemoteRunner(sandbox, redactor);
    await remote.ready();
    untrusted = remote;
    log(`running the agent and the checks in the sandbox at ${sandbox.url}`);
  }
  const engine = engineHostFrom(process.env);
  if (engine) log(`the sandbox has the tenant's Docker engine at ${engine.dockerHost}`);
  return {
    untrusted,
    agentEnvironment: withEngine(agentEnv(), engine),
    checkEnvironment: withEngine(checkEnv(), engine),
    engine,
  };
}

/**
 * Everything between "here is work" and "here is a pull request", put
 * together once. What differs between claiming work and pulling a feature is
 * only where the work comes from, which is the transport handed in.
 */
async function assemble(
  config: WorkerConfig,
  transport: Feature1Transport,
  redactor: Redactor,
  evalCases?: EvalCasesSource
): Promise<{ worker: Worker; store: ExecutionStore }> {
  const layout = new Layout(config.root);
  const store = new ExecutionStore(layout);
  const runner = new ShellRunner(redactor);

  // What the claim issues wins; the operator's GH_TOKEN is what a self-hosted
  // worker falls back to when Feature1 issues nothing.
  const probe = new ShellSetupCommands();
  const github = operatorGithubToken() ?? (await ghLoginToken((command) => probe.probe(command)));
  if (github) redactor.remember(github);
  else if (!config.fake) {
    log('no GitHub sign-in found: private repositories will not clone until `setup` is run');
  }
  const credentials = new ExecutionCredentialSession(github);

  const { untrusted, agentEnvironment, checkEnvironment } = await untrustedSide(runner, redactor);

  const engine = new ExecutionEngine({
    transport,
    store,
    layout,
    git: new Git(runner, layout, process.env, credentials.git),
    verifier: new Verifier(untrusted, redactor, checkEnvironment),
    pullRequests: new PullRequests(runner, redactor, process.env, credentials.gh),
    agent: new CliAgentRunner(untrusted, agentEnvironment),
    redactor,
    agentKind: config.agent,
    unitAttempts: config.unitAttempts,
    credentials,
    planned: true,
    ...(config.buildMode === 'files'
      ? { buildMode: 'files' as const, fileConcurrency: config.fileConcurrency }
      : {}),
    ...(evalCases ? { evalCases } : {}),
    ...(config.agentModel ? { agentModel: config.agentModel } : {}),
    log,
  });

  const worker = new Worker({
    transport,
    store,
    redactor,
    engine,
    log,
    options: {
      name: config.name,
      claimIntervalMs: config.claimIntervalMs,
      heartbeatIntervalMs: config.heartbeatIntervalMs,
    },
  });

  return { worker, store };
}

export async function main(): Promise<void> {
  if (process.platform === 'win32') {
    // Every command is built for and run through /bin/sh.
    throw new Error('The mvpfy worker runs on Linux or macOS, not Windows');
  }
  ensureSignInFolders();
  const saved = new RunnerCredentialStore(secretsDirFrom()).load();
  const config = configFromEnv(process.env, saved);
  const redactor = new Redactor().remember(...secretsIn(config));
  if (saved && !process.env.MVPFY_RUNNER_TOKEN?.trim()) {
    redactor.remember(saved.token);
    log(`using the runner credential from setup; it lasts another ${timeLeft(saved)}`);
  }
  const transport: Feature1Transport = config.fake
    ? new FakeFeature1()
    : new HttpFeature1Transport({
        baseUrl: config.feature1BaseUrl,
        runnerToken: config.runnerToken,
      });

  if (config.fake) {
    log('running against the in-process fake Feature1 — no real server is involved');
  }

  const { worker } = await assemble(config, transport, redactor);

  const waiting = worker.recoverable();
  if (waiting.length > 0) {
    // Not resumed directly: a lease lasts three minutes and a restart takes
    // longer, so Feature1 owns the decision and hands the run back on a
    // claim. What matters is that the checkpoint — including any pull
    // request already opened — is still here when it does.
    log(
      `${waiting.length} execution(s) left unfinished by a previous run; their checkpoints are ` +
        `kept, and Feature1 will offer them again once their leases expire`
    );
  }

  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (shuttingDown) {
        log(`${signal} again — cancelling what is running`);
        void worker.shutdown({ force: true }).then(() => process.exit(1));
        return;
      }
      shuttingDown = true;
      log(`${signal} — draining; anything in flight will finish and report`);
      void worker.shutdown().then(() => process.exit(0));
    });
  }

  log(`${config.name} is claiming work every ${Math.round(config.claimIntervalMs / 1000)}s`);
  await worker.loop();
}

/**
 * `setup`: the sign-ins this runner needs, done once and kept on its volume.
 * Resolves with the process's exit code.
 */
export async function setup(): Promise<number> {
  if (process.platform === 'win32') {
    throw new Error('The mvpfy worker runs on Linux or macOS, not Windows');
  }
  const agent = (process.env.MVPFY_AGENT ?? 'claude').trim();
  if (agent !== 'claude' && agent !== 'codex') {
    throw new Error(`MVPFY_AGENT must be claude or codex, not ${JSON.stringify(agent)}`);
  }
  ensureSignInFolders();
  const io = new TerminalIo();
  const commands = new ShellSetupCommands();
  const result = await runSetup(
    [
      githubStep(commands),
      agentStep(agent, commands),
      feature1Step({
        io,
        login: new Feature1Login(),
        store: new RunnerCredentialStore(secretsDirFrom()),
        connections: new Feature1ConnectionStore(secretsDirFrom()),
        name: workerNameFrom(),
        mcp: {
          access: () => loadMcpAccess(secretsDirFrom()),
          whoami: (mcpUrl, token) => new Feature1Mcp(mcpUrl, token).whoami(),
        },
      }),
    ],
    io
  );
  return result.ok ? 0 : 1;
}

/**
 * `project`: say which repositories this runner builds, or show what it was told.
 */
export function project(repositories: string[]): number {
  const store = new ProjectStore(workerRootFrom());
  // Back to each item's own project in Feature1.
  if (repositories.length === 1 && repositories[0] === FROM_FEATURE1) {
    fs.rmSync(store.file, { force: true });
  } else if (repositories.length > 0) {
    store.save(projectFrom(repositories));
  }
  const current = store.load();
  if (!current) {
    const last = new ProjectStore(workerRootFrom(), FROM_FEATURE1_FILE).load();
    process.stdout.write(
      'This runner builds each item in the repositories of its project in Feature1.\n' +
        (last ? `The last build was in:\n${describeProject(last)}\n` : '') +
        'To set them instead: project <repository address>[#branch] …\n'
    );
    return 0;
  }
  process.stdout.write(`This runner builds:\n${describeProject(current)}\n`);
  return 0;
}

/**
 * `implement <feature>`: pull one feature from Feature1 and build it, the way
 * the desktop app does for the person at it. Resolves with the exit code:
 * zero when every repository has a pull request or needed no change.
 *
 * The work comes from this process instead of from Feature1's queue, and that
 * is the only difference. It is offered to an in-process copy of Feature1's
 * own rules (fakeFeature1.ts), so the engine is held to the same checks —
 * passing results for every repository before anything is called ready — as
 * when the real server is the one asking.
 */
/** Written by `implement` when a build is ready, on the worker's volume. */
export const LAST_BUILD_FILE = 'last-build.json';

/** `project from-feature1`: forget the repositories set here. */
export const FROM_FEATURE1 = 'from-feature1';

/**
 * The repositories of the work's project in Feature1, checked on GitHub, and
 * kept for the test links and chats that follow (projectResolve.ts).
 */
async function repositoriesFromFeature1(
  connection: NonNullable<ReturnType<Feature1ConnectionStore['load']>>,
  feature: { projectId: string | null; code: string | null; title: string },
  redactor: Redactor
): Promise<Project> {
  if (connection.via !== 'mcp') {
    throw new Error(
      'This runner has not been told what it builds. Run `project <repository address>` first.'
    );
  }
  const probe = new ShellSetupCommands();
  const token = operatorGithubToken() ?? (await ghLoginToken((command) => probe.probe(command)));
  if (token) redactor.remember(token);
  const mcp = new Feature1Mcp(connection.feature1BaseUrl, connection.token);
  const project = await projectFromFeature1(feature.projectId, feature.code ?? feature.title, {
    list: async (projectId) =>
      repositoriesIn((await mcp.call('get_repository_context', { project_id: projectId })).text),
    ...githubWith(token),
    log,
  });
  new ProjectStore(workerRootFrom(), FROM_FEATURE1_FILE).save(project);
  return project;
}

export async function implement(reference: string): Promise<number> {
  if (process.platform === 'win32') {
    throw new Error('The mvpfy worker runs on Linux or macOS, not Windows');
  }
  ensureSignInFolders();
  const connection = new Feature1ConnectionStore(secretsDirFrom()).load();
  if (!connection) {
    throw new Error('This runner is not signed in to Feature1. Run `setup` first.');
  }
  // Set by a person, it wins; otherwise the work's own project in Feature1 says.
  const chosen = new ProjectStore(workerRootFrom()).load();
  const config = configWithoutRunner(process.env);
  const redactor = new Redactor().remember(...secretsIn(config), connection.token);

  log(`pulling ${reference} from ${connection.feature1BaseUrl}`);
  const feature = await readerFor(connection).pullWork(
    connection.feature1BaseUrl,
    connection.token,
    reference
  );
  const target = chosen ?? (await repositoriesFromFeature1(connection, feature, redactor));
  let execution = executionFor(feature, target, {
    tenantId: connection.tenant.id,
    userId: connection.user.id,
  });
  const done = feature.finished.length;
  log(
    `"${feature.title}"${feature.code ? ` (${feature.code})` : ''}: ` +
      `${feature.stories.length} to build${done ? `, ${done} already finished` : ''}`
  );
  if (feature.notReady?.length) {
    log(
      `${feature.notReady.length} left out, criteria not approved yet: ` +
        feature.notReady.map((s) => `${s.code ?? s.title} (${s.status.replace(/_/g, ' ')})`).join(', ')
    );
  }
  for (const story of feature.stories) {
    log(`  • ${story.code ? `${story.code} ` : ''}${story.title}`);
    // Its criteria, so whoever watches the build sees what "done" means here.
    for (const criterion of story.acceptanceCriteria) {
      const title = criterionTitle(criterion);
      if (title) log(`    ◦ ${title}`);
    }
  }
  log(`in${chosen ? '' : ", from Feature1's project"}:\n${describeProject(target)}`);

  // The real stories move with the build (FEA-US-618): started now, before
  // any change, which is also where Feature1 checks the design is ready.
  const runLabel = `build ${execution.id.slice(0, 8)}`;
  const tracked =
    connection.via === 'mcp' ? trackedCodes(feature.stories.map((story) => story.code)) : [];
  // The connection is loaded again for every call: the host renews its
  // access beside it, and a build that outlived the token it started with
  // (a laptop closed overnight) could not report anything at the end.
  const freshMcp = () => {
    const now = new Feature1ConnectionStore(secretsDirFrom()).load() ?? connection;
    return new Feature1Mcp(now.feature1BaseUrl, now.token);
  };
  const lifecycle = tracked.length
    ? new Feature1Lifecycle({ call: (name, args) => freshMcp().call(name, args) }, log)
    : null;
  let building = tracked;
  if (lifecycle) {
    const started = await lifecycle.start(tracked);
    if (started.ok && started.skipped.length) {
      // Built without them: their code is left alone and Feature1 is not
      // told anything about them, so they read as they did before the run.
      const left = new Set(started.skipped.map((s) => s.code));
      feature.stories = feature.stories.filter((story) => !story.code || !left.has(story.code));
      building = started.started;
      // Same id, so the run label and branch already logged still match.
      const sameId = execution.id;
      execution = executionFor(
        feature,
        target,
        { tenantId: connection.tenant.id, userId: connection.user.id },
        { newId: () => sameId }
      );
      log(
        `${started.skipped.length} not ready, left out of this build: ` +
          started.skipped.map((s) => s.code).join(', ')
      );
    }
    if (!started.ok) {
      log(started.reason);
      await lifecycle.stopped(
        tracked,
        runLabel,
        started.reason,
        'Resolve what Feature1 says above (for a design, make it Ready on the story), then run it again.'
      );
      log('not finished: the run ended blocked');
      return 1;
    }
  }

  // The lease fences one worker off from another that Feature1 has handed
  // the same work. Pulled work is handed to nobody else, so here a lease only
  // ever runs out by accident — a laptop asleep for longer than three
  // minutes woke to a lapsed one and threw the agent's work away. So it is
  // given one longer than any build, on the real clock: the engine compares
  // the lease's end against the time itself before it publishes, which is
  // why a frozen clock was not enough.
  const feature1 = new FakeFeature1({ leaseMs: PULLED_LEASE_MS });
  feature1.offer(execution);
  // Feature1's latest eval cases, run instead of the repository's copy.
  const evalCases = lifecycle
    ? { latestEvalCases: () => lifecycle.latestEvalCases(building) }
    : undefined;
  const { worker, store } = await assemble(config, feature1, redactor, evalCases);

  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (stopping) process.exit(1);
      stopping = true;
      log(`${signal} — cancelling; again to stop at once`);
      worker.cancel();
    });
  }

  await worker.tick();

  const state = feature1.stateOf(execution.id);
  const message = [...feature1.progressCalls].reverse().find((call) => call.body.message)
    ?.body.message;
  const pullRequests = Object.values(feature1.resultsOf(execution.id)).flatMap((r) => r.pr_urls);
  if (message) log(message);
  for (const url of pullRequests) log(`pull request: ${url}`);
  if (lifecycle) {
    if (pullRequests.length > 0) await lifecycle.attach(building, pullRequests);
    // The agent's evals, run on the finished build (evals.ts), scored on each story.
    const evalRuns = (store.load(execution.tenant_id, execution.id)?.repositories ?? []).flatMap(
      (row) =>
        (row.evals ?? []).map((run) => ({
          repository:
            execution.repositories.find((r) => r.id === row.repositoryId)?.name ?? row.repositoryId,
          output: run.output,
          commit: run.commit,
          pullRequestUrl: row.pullRequestUrl,
          specVersion: run.specVersion ?? null,
        }))
    );
    if (evalRuns.length > 0) await lifecycle.reportEvals(building, evalRuns);
    if (state === 'ready_for_testing') {
      const evidence: RepositoryEvidence[] = Object.entries(feature1.resultsOf(execution.id)).map(
        ([repositoryId, result]) => ({
          name: execution.repositories.find((r) => r.id === repositoryId)?.name ?? repositoryId,
          headCommit: result.head_commit,
          tests: result.tests.map((t) => t.command),
          pullRequests: result.pr_urls,
          outcome: result.outcome,
        })
      );
      const sameCause = store.load(execution.tenant_id, execution.id)?.sameCause ?? [];
      await lifecycle.finish(building, runLabel, evidence, sameCause);
    } else {
      await lifecycle.stopped(
        building,
        runLabel,
        message ?? `the run ended ${state ?? 'before it started'}`,
        pullRequests.length > 0
          ? 'The pull request above is open but the build did not finish; read the run log in mvpfy cloud, fix the cause and run it again.'
          : 'Read the run log in mvpfy cloud, fix the cause and run it again.'
      );
    }
  }
  if (state === 'ready_for_testing') {
    // What mvpfy-cloud starts a test link from: the branch this build pushed.
    fs.writeFileSync(
      path.join(workerRootFrom(), LAST_BUILD_FILE),
      JSON.stringify(
        {
          feature: feature.code ?? feature.id,
          branch: executionBranch(execution.id),
          pullRequests,
          finishedAt: new Date().toISOString(),
        },
        null,
        2
      )
    );
    if (pullRequests.length > 0) await writeReview(execution, config, redactor);
    log(
      pullRequests.length > 0
        ? 'done: built, checked and ready to review'
        : 'done: checked, and no repository needed a change'
    );
    return 0;
  }
  log(`not finished: the run ended ${state ?? 'before it started'}`);
  // Pulled work is never picked up again — the next pull is a new execution —
  // so a build that did not finish leaves nothing behind: its checkouts, with
  // their installed dependencies, were hundreds of megabytes each and filled
  // a disk. The branch stays in the clone; the checkpoint stays for reading.
  const repos = path.join(
    new Layout(config.root).executionDir(execution.tenant_id, execution.id),
    'repos'
  );
  fs.rmSync(repos, { recursive: true, force: true });
  log("removed this build's checkouts");
  return 1;
}

/**
 * What changed and what to try, for whoever reviews the build (review.ts).
 *
 * The build's branch is checked out afresh — the build's own checkouts are
 * gone by now — and the agent reads it against Feature1's plan, in the
 * sandbox, read-only. The result is printed as one REVIEW line for
 * mvpfy-cloud and kept beside the build. Best effort: whatever happens here,
 * the build is ready.
 */
async function writeReview(
  execution: ReturnType<typeof executionFor>,
  config: ReturnType<typeof configWithoutRunner>,
  redactor: Redactor
): Promise<void> {
  const root = workerRootFrom();
  const layout = new Layout(root);
  const reviewId = uuidFor(`review:${execution.id}`);
  const dir = layout.executionDir(execution.tenant_id, reviewId);
  try {
    log('writing what changed and what to try on the test link');
    const runner = new ShellRunner(redactor);
    const probe = new ShellSetupCommands();
    const github = operatorGithubToken() ?? (await ghLoginToken((c) => probe.probe(c)));
    if (github) redactor.remember(github);
    const credentials = new ExecutionCredentialSession(github);
    const git = new Git(runner, layout, process.env, credentials.git);
    const { untrusted, agentEnvironment } = await untrustedSide(runner, redactor);
    const repos = execution.repositories;
    const branch = executionBranch(execution.id);
    const changed = new Set<string>();
    credentials.begin({ repositories: repos } as never);
    let checkout: string;
    try {
      checkout = (
        await checkOutWorkspace(
          git,
          execution.tenant_id,
          repos,
          path.join(dir, 'repos'),
          async (repo) => {
            if (await git.remoteBranchExists(execution.tenant_id, repo, branch)) {
              changed.add(repo.id);
              return branch;
            }
            return repo.base_branch;
          }
        )
      ).dir;
    } finally {
      credentials.end();
    }
    const folders = repositoryFolders(repos);
    const outFile = path.join(dir, 'review.json');
    fs.rmSync(outFile, { force: true });
    const outcome = await new CliAgentRunner(untrusted, agentEnvironment).run({
      kind: config.agent,
      ...(config.agentModel ? { model: config.agentModel } : {}),
      step: 'review',
      prompt: reviewPrompt(
        planOf(execution.snapshot),
        repos.map((r) => ({
          folder: repos.length === 1 ? '.' : (folders.get(r.id) ?? r.id),
          base: r.base_branch,
          changed: changed.has(r.id),
        })),
        outFile
      ),
      cwd: checkout,
      agentDir: layout.agentDir(execution.tenant_id, reviewId),
      questionsFile: path.join(dir, 'questions.md'),
      timeoutMs: 30 * 60_000,
    });
    const review = readReview(outFile);
    if (!review) {
      log(
        `the review was not written (the agent ${outcome.timedOut ? 'ran out of time' : `exited ${outcome.code}`}); the build is ready all the same`
      );
      return;
    }
    fs.mkdirSync(path.join(root, 'reviews'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'reviews', `${execution.id}.json`),
      JSON.stringify(review, null, 2)
    );
    process.stdout.write(`${reviewLine(review)}\n`);
    log(`review: ${review.changes.length} change(s), ${review.tests.length} thing(s) to try`);
  } catch (error) {
    log(`the review could not be written: ${(error as Error).message}`);
  } finally {
    fs.rmSync(path.join(dir, 'repos'), { recursive: true, force: true });
  }
}

const CONVERSATION_ID = /^c[a-z0-9]{12}$/;

/** A test link's checkout, repository by repository, for a conversation beside it. */
async function chatContext(name: string, conversation: string) {
  if (!PREVIEW_NAME.test(name)) throw new PreviewError(`Not a preview name: ${name}`);
  if (!CONVERSATION_ID.test(conversation))
    throw new Error(`Not a conversation id: ${conversation}`);
  ensureSignInFolders();
  const { repos, tenantId, root } = projectContext();
  let record: { branch?: string };
  try {
    record = JSON.parse(fs.readFileSync(path.join(root, 'previews', `${name}.json`), 'utf8'));
  } catch {
    throw new PreviewError(`There is no test link ${name} on this runner`);
  }
  const config = configWithoutRunner(process.env);
  const redactor = new Redactor().remember(...secretsIn(config));
  // Connected to the workspace's database, its password may surface in what the agent reads.
  try {
    const data = readEnvironmentData(root);
    if (data) rememberDataPassword(redactor, data);
  } catch {
    // Nothing to keep out of the logs.
  }
  const runner = new ShellRunner(redactor);
  const layout = new Layout(root);
  const probe = new ShellSetupCommands();
  const github = operatorGithubToken() ?? (await ghLoginToken((c) => probe.probe(c)));
  if (github) redactor.remember(github);
  const credentials = new ExecutionCredentialSession(github);
  credentials.begin({ repositories: repos } as never);
  const git = new Git(runner, layout, process.env, credentials.git);
  const workspace = workspaceDir(path.join(root, 'previews', name), repos);
  const folders = repositoryFolders(repos);
  const branch = record.branch ?? '';
  const chatRepos: ChatRepository[] = [];
  for (const repo of repos) {
    const dir =
      repos.length === 1 ? workspace : path.join(workspace, folders.get(repo.id) ?? repo.id);
    const onBranch =
      !!branch && (repos.length === 1 || (await git.remoteBranchExists(tenantId, repo, branch)));
    chatRepos.push({
      id: repo.id,
      name: repo.name,
      dir,
      branch: onBranch ? branch : null,
      base: repo.base_branch,
    });
  }
  const dir = path.join(root, 'conversations', name);
  fs.mkdirSync(dir, { recursive: true });
  const sessionFile = path.join(dir, `${conversation}.session.json`);
  return {
    root,
    tenantId,
    repos,
    config,
    redactor,
    runner,
    git,
    credentials,
    workspace,
    chatRepos,
    dir,
    session: {
      load: (): ChatSession | null => {
        try {
          return JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as ChatSession;
        } catch {
          return null;
        }
      },
      save: (value: ChatSession | null) =>
        value
          ? fs.writeFileSync(sessionFile, JSON.stringify(value))
          : fs.rmSync(sessionFile, { force: true }),
    },
  };
}

function chatTemplate(): string {
  return fs.readFileSync(
    path.join(__dirname, '..', '..', 'src', 'prompts', 'app-chat-hosted.txt'),
    'utf8'
  );
}

/**
 * `chat <preview> <conversation>`: answer the message mvpfy-cloud left beside
 * the conversation, changing the link's checkout when it asks for a change
 * (worker/chat.ts). Prints one CHAT line.
 */
export async function chat(name: string, conversation: string): Promise<number> {
  const ctx = await chatContext(name, conversation);
  const requestFile = path.join(ctx.dir, `${conversation}.request.json`);
  let request: ChatRequest;
  try {
    request = JSON.parse(fs.readFileSync(requestFile, 'utf8')) as ChatRequest;
  } catch {
    throw new Error('There is no message waiting for this conversation');
  }
  if (typeof request.message !== 'string' || !request.message.trim())
    throw new Error('The message is empty');
  const { untrusted, agentEnvironment, checkEnvironment } = await untrustedSide(
    ctx.runner,
    ctx.redactor
  );
  const connection = new Feature1ConnectionStore(secretsDirFrom()).load();
  if (connection) ctx.redactor.remember(connection.token);
  const verifier = new Verifier(untrusted, ctx.redactor, checkEnvironment);
  /** The checks on one commit, in a checkout kept for this conversation's checks. */
  const checkAt = async (repositoryId: string, commit: string) => {
    const authorised = ctx.repos.find((r) => r.id === repositoryId);
    if (!authorised) throw new Error(`${repositoryId} is not one of this link's repositories`);
    const dir = path.join(ctx.dir, 'check', repositoryId);
    if (fs.existsSync(path.join(dir, '.git'))) await ctx.git.moveDetached(dir, commit);
    else await ctx.git.commitCheckout(ctx.tenantId, authorised, commit, dir);
    return verifier.verifyRepository(repositoryId, { worktrees: { [repositoryId]: dir } });
  };
  try {
    const outcome = await chatTurn(ctx.workspace, ctx.chatRepos, request, {
      agent: new CliAgentRunner(untrusted, agentEnvironment),
      agentKind: ctx.config.agent,
      ...(ctx.config.agentModel ? { agentModel: ctx.config.agentModel } : {}),
      git: ctx.git,
      // In the sandbox, on the whole checkout, as a build's are: a part of the
      // product's running containers sees only its own folder.
      verifier: {
        // The change as committed, in the conversation's own check checkout:
        // the running product's folders hold its containers' installs, not
        // the checks', and the base is checked in the same place.
        verifyRepository: async (repositoryId, opts) => {
          const head = await ctx.git.headCommit(opts.worktrees[repositoryId] ?? '');
          return checkAt(repositoryId, head);
        },
      },
      baseline: async (repo, commit) => {
        if (!/^[0-9a-f]{40}$/.test(commit)) return null;
        const kept = path.join(ctx.dir, 'base-checks', `${repo.id}-${commit}.json`);
        try {
          return JSON.parse(fs.readFileSync(kept, 'utf8')) as VerificationResult[];
        } catch {
          // Not run on this commit yet.
        }
        const results = await checkAt(repo.id, commit);
        fs.mkdirSync(path.dirname(kept), { recursive: true });
        fs.writeFileSync(kept, JSON.stringify(results));
        return results;
      },
      pullRequests: new PullRequests(ctx.runner, ctx.redactor, process.env, ctx.credentials.gh),
      note: (body) =>
        connection
          ? readerFor(connection)
              .note(connection.feature1BaseUrl, connection.token, request.code, body)
              .catch(() => false)
          : Promise.resolve(false),
      // A story or bug whose reviewer asked for changes goes back to them once
      // the fix is on its pull request (FEA-US-618). The connection is read
      // again at that moment: the host renews it beside the worker.
      ...(connection?.via === 'mcp' && trackedCodes([request.code]).length
        ? {
            reviewAgain: () => {
              const now = new Feature1ConnectionStore(secretsDirFrom()).load() ?? connection;
              const mcp = new Feature1Mcp(now.feature1BaseUrl, now.token);
              return new Feature1Lifecycle(mcp, log).reviewAgain(request.code);
            },
          }
        : {}),
      restart: () =>
        restartPreview(ctx.workspace, name, { runner: untrusted, env: checkEnvironment, log }),
      template: chatTemplate(),
      ...(readGuidance(ctx.root) ? { guidance: readGuidance(ctx.root) } : {}),
      session: ctx.session,
      agentDir: path.join(ctx.dir, 'agent'),
      questionsFile: path.join(ctx.dir, 'questions.md'),
      log,
    });
    if (outcome.branch) {
      // The environment now shows that branch: the next turn adds to it.
      const recordFile = path.join(ctx.root, 'previews', `${name}.json`);
      try {
        const record = JSON.parse(fs.readFileSync(recordFile, 'utf8')) as Record<string, unknown>;
        fs.writeFileSync(
          recordFile,
          JSON.stringify({ ...record, branch: outcome.branch }, null, 2)
        );
      } catch {
        // No record to move along; mvpfy-cloud still hears the branch.
      }
    }
    process.stdout.write(`${chatLine('turn', outcome)}\n`);
    return outcome.error && !outcome.changed ? 1 : 0;
  } finally {
    ctx.credentials.end();
    fs.rmSync(requestFile, { force: true });
  }
}

/** `chat-undo <preview> <conversation> <commit>`: take a change made in the chat away again. */
export async function chatUndoCommand(
  name: string,
  conversation: string,
  commit: string,
  pushed = true
): Promise<number> {
  const ctx = await chatContext(name, conversation);
  try {
    const shas = commit.split(',').filter((s) => /^[0-9a-f]{7,40}$/i.test(s));
    if (shas.length === 0) throw new Error(`Not a commit: ${commit}`);
    const result = await chatUndo(
      ctx.chatRepos,
      shas,
      { git: ctx.git, restart: async () => {}, log },
      { pushed }
    );
    process.stdout.write(`${chatLine('undo', { commit, ...result })}\n`);
    return result.reverted ? 0 : 1;
  } finally {
    ctx.credentials.end();
  }
}

/**
 * `review <execution id>`: write what a finished build changed and what to
 * try, for a build made before reviews were written, or to write it again.
 */
export async function review(executionId: string): Promise<number> {
  if (!UUID.test(executionId)) throw new Error(`Not an execution id: ${executionId}`);
  ensureSignInFolders();
  const connection = new Feature1ConnectionStore(secretsDirFrom()).load();
  if (!connection) throw new Error('This runner is not signed in to Feature1. Run `setup` first.');
  const config = configWithoutRunner(process.env);
  const layout = new Layout(workerRootFrom());
  let checkpoint: { execution?: ReturnType<typeof executionFor> };
  try {
    checkpoint = JSON.parse(
      fs.readFileSync(layout.checkpointFile(uuidFor(connection.tenant.id), executionId), 'utf8')
    );
  } catch {
    throw new Error(`No build ${executionId} on this runner`);
  }
  if (!checkpoint.execution)
    throw new Error(`Build ${executionId} has no record of what it was given`);
  const redactor = new Redactor().remember(...secretsIn(config), connection.token);
  await writeReview(checkpoint.execution, config, redactor);
  return fs.existsSync(path.join(workerRootFrom(), 'reviews', `${executionId}.json`)) ? 0 : 1;
}

/**
 * What `prepare` and `preview` need of a pulled-work runner: who it is signed
 * in as, the one repository it builds, and a place under its root for each.
 */
function projectContext() {
  const connection = new Feature1ConnectionStore(secretsDirFrom()).load();
  if (!connection) throw new Error('This runner is not signed in to Feature1. Run `setup` first.');
  const target =
    new ProjectStore(workerRootFrom()).load() ??
    new ProjectStore(workerRootFrom(), FROM_FEATURE1_FILE).load();
  if (!target) {
    throw new Error(
      'This runner does not know its repositories yet. Build something from Feature1 first, ' +
        'or set them in Settings → Repositories.'
    );
  }
  const repos = target.repositories;
  const [first] = repos;
  if (!first)
    throw new Error('This runner has no repositories. Run `project <repository address>`.');
  const root = workerRootFrom();
  // One recipe per product: a repository's own id when it is the whole
  // product, as before; one id for the set when there are several.
  const key =
    repos.length === 1
      ? first.id
      : uuidFor(
          `workspace:${repos
            .map((r) => r.id)
            .sort()
            .join(',')}`
        );
  return {
    repos,
    tenantId: uuidFor(connection.tenant.id),
    root,
    recipeDir: path.join(root, 'recipes', key),
    key,
  };
}

function setupTemplate(): string {
  // Shipped beside the worker by Dockerfile.worker, and in the repository
  // at the same place relative to the compiled code.
  const file = path.join(__dirname, '..', '..', 'src', 'prompts', 'bootstrap-runtime.txt');
  return fs.readFileSync(file, 'utf8');
}

/**
 * `prepare`: set the product up once, the way the desktop app does, so it can
 * be started for a test link. Resolves with the exit code.
 */
/**
 * Before the first build, nobody has said which repositories, and no build
 * has: the workspace's one project with repositories in Feature1 is set up.
 */
async function knowRepositories(): Promise<void> {
  const root = workerRootFrom();
  if (new ProjectStore(root).load() || new ProjectStore(root, FROM_FEATURE1_FILE).load()) return;
  const connection = new Feature1ConnectionStore(secretsDirFrom()).load();
  if (connection?.via !== 'mcp') return;
  const mcp = new Feature1Mcp(connection.feature1BaseUrl, connection.token);
  const repositoriesOf = async (projectId: string) =>
    repositoriesIn((await mcp.call('get_repository_context', { project_id: projectId })).text);
  const project = await onlyProject(
    projectsIn((await mcp.call('list_projects', {})).text),
    async (id) => (await repositoriesOf(id)).length > 0
  );
  log(`setting up ${project.name}, the workspace's project in Feature1`);
  await repositoriesFromFeature1(
    connection,
    { projectId: project.id, code: null, title: project.name },
    new Redactor()
  );
}

export async function prepare(options: { local?: boolean } = {}): Promise<number> {
  ensureSignInFolders();
  await knowRepositories();
  const { repos, tenantId, root, recipeDir, key } = projectContext();
  const config = configWithoutRunner(process.env);
  const redactor = new Redactor().remember(...secretsIn(config));
  const runner = new ShellRunner(redactor);
  const layout = new Layout(root);
  const probe = new ShellSetupCommands();
  const github = operatorGithubToken() ?? (await ghLoginToken((c) => probe.probe(c)));
  if (github) redactor.remember(github);
  const credentials = new ExecutionCredentialSession(github);
  const git = new Git(runner, layout, process.env, credentials.git);
  const { untrusted, agentEnvironment, checkEnvironment, engine } = await untrustedSide(
    runner,
    redactor
  );
  if (!engine) log('no Docker engine for this tenant: the stack cannot be checked as it is set up');
  if (engine) git.removeStubborn = removeThroughEngine(untrusted, checkEnvironment);

  // A worktree like any execution's, under an id of its own, so it lives
  // where the sandbox and the engine both see it.
  const prepareId = uuidFor(`prepare:${key}`);
  credentials.begin({ repositories: repos } as never);
  const { dir: checkout, commits } = await checkOutWorkspace(
    git,
    tenantId,
    repos,
    path.join(layout.executionDir(tenantId, prepareId), 'repos'),
    (repo) => repo.base_branch
  );
  credentials.end();
  for (const [folder, at] of Object.entries(commits)) {
    log(`setting ${folder} up from ${at.branch} at ${at.commit.slice(0, 12)}`);
  }

  const outcome = await prepareCheckout(
    checkout,
    layout.agentDir(tenantId, prepareId),
    path.join(recipeDir + '.progress.json'),
    {
      agent: new CliAgentRunner(untrusted, agentEnvironment),
      checks: untrusted,
      checkEnv: checkEnvironment,
      agentKind: config.agent,
      ...(config.agentModel ? { agentModel: config.agentModel } : {}),
      template: setupTemplate(),
      localSetup: options.local === true,
      ...(readGuidance(root) ? { guidance: readGuidance(root) } : {}),
      log,
    }
  );
  if (outcome.kind === 'questions') {
    log('setup stopped to ask:');
    for (const question of outcome.questions) log(`  • ${question}`);
    return 1;
  }
  if (outcome.kind === 'failed') {
    log(`setup did not finish at "${outcome.step}": ${outcome.reason}`);
    return 1;
  }
  keepRecipe(checkout, recipeDir);
  // What setup started to check its work is not a test link, and would hold its ports.
  if (engine) {
    await clearEngine({ runner: untrusted, env: checkEnvironment, log }, checkout);
  }
  fs.rmSync(recipeDir + '.progress.json', { force: true });
  fs.rmSync(recipeDir + '.progress.json.recipe', { recursive: true, force: true });
  log(`set up: ${repos.map((r) => r.name).join(', ')} can now be started for a test link`);
  return 0;
}

/** `preview - <name>`: the product on every repository's base branch. */
export const BASE_BRANCHES = '-';

/**
 * `preview <branch> <name>`: start the product from a branch for a test link.
 * Prints one line of JSON — where it answers and the login — for mvpfy-cloud.
 */
export async function preview(
  branch: string,
  name: string,
  addresses?: LinkAddresses
): Promise<number> {
  if (!PREVIEW_NAME.test(name)) throw new PreviewError(`Not a preview name: ${name}`);
  ensureSignInFolders();
  const { repos, tenantId, root, recipeDir } = projectContext();
  const redactor = new Redactor().remember(...secretsIn(configWithoutRunner(process.env)));
  const runner = new ShellRunner(redactor);
  const layout = new Layout(root);
  const probe = new ShellSetupCommands();
  const github = operatorGithubToken() ?? (await ghLoginToken((c) => probe.probe(c)));
  if (github) redactor.remember(github);
  const credentials = new ExecutionCredentialSession(github);
  const git = new Git(runner, layout, process.env, credentials.git);
  const { untrusted, checkEnvironment, engine } = await untrustedSide(runner, redactor);
  if (!engine) throw new PreviewError('This tenant has no Docker engine to start the product in');
  git.removeStubborn = removeThroughEngine(untrusted, checkEnvironment);

  credentials.begin({ repositories: repos } as never);
  // Each repository from the build's branch where the build changed it, and
  // from its base branch where it did not: a feature that touched the API
  // alone is tried against the web app as it is. `-` is every base branch:
  // the product as it is, which is what a new setup starts on.
  const onBase = branch === BASE_BRANCHES;
  let onBranch = 0;
  const branchFor = async (repo: (typeof repos)[number]) => {
    if (onBase) return repo.base_branch;
    if (repos.length === 1 || (await git.remoteBranchExists(tenantId, repo, branch))) {
      onBranch += 1;
      return branch;
    }
    return repo.base_branch;
  };

  // The workspace's one running product (its local setup). Already up from
  // the same recipe: switched in place, and its dev servers reload. Not yet,
  // or set up again since: started afresh, seed and all.
  const base = path.join(root, 'previews', name);
  const recordFile = path.join(root, 'previews', `${name}.json`);
  const digest = recipeDigest(recipeDir);
  let previous: PreviewRecord | null;
  try {
    previous = JSON.parse(fs.readFileSync(recordFile, 'utf8')) as PreviewRecord;
  } catch {
    previous = null;
  }
  const switching =
    previous !== null && previous.recipe === digest && fs.existsSync(workspaceDir(base, repos));
  const checked = switching
    ? await switchWorkspace(git, tenantId, repos, base, branchFor)
    : {
        ...(await checkOutWorkspace(git, tenantId, repos, base, branchFor)),
        dependenciesChanged: [],
      };
  credentials.end();
  const { dir: checkout, commits } = checked;
  if (!onBase && onBranch === 0) throw new PreviewError(`No repository has the branch ${branch}`);
  for (const [folder, at] of Object.entries(commits)) {
    log(`${folder} from ${at.branch} at ${at.commit.slice(0, 12)}`);
  }
  const commit = onBase
    ? (Object.values(commits)[0]?.commit ?? '')
    : (Object.values(commits).find((c) => c.branch === branch)?.commit ?? '');
  applyRecipe(recipeDir, checkout);
  const settings = readLinkSettings(root);
  applyLinkSettings(path.join(checkout, '.mvpfy', '.env'), settings);
  for (const s of settings) log(`with ${s.key}=${s.value} for this link`);
  const startDeps = {
    runner: untrusted,
    env: checkEnvironment,
    engineHostname: engine.hostname,
    log,
  };
  // The workspace's own database, when it chose one over the sample data.
  const data = readEnvironmentData(root);
  const dataOptions = { connected: false, migrations: true };
  if (data) {
    const password = rememberDataPassword(redactor, data);
    const address = onThisMachine(data.host)
      ? await hostMachineAddress(untrusted, checkEnvironment, checkout)
      : null;
    writeDataOverride(checkout, data, password, address);
    log(
      `using the workspace's database ${data.user}@${data.host}:${data.port}/${data.database}` +
        (data.migrations === 'skip' ? '; its migrations are not run' : '')
    );
    dataOptions.connected = true;
    dataOptions.migrations = data.migrations === 'run';
  }
  // No branch to push a chat change to when it shows the base branches.
  const meta = { name, branch: onBase ? '' : branch, commit };
  if (switching && checked.dependenciesChanged.length > 0) {
    log(
      `dependencies changed (${checked.dependenciesChanged.join(', ')}): reinstalling as it starts`
    );
  }
  const record: PreviewRecord = {
    ...(switching
      ? await switchPreview(
          checkout,
          meta,
          startDeps,
          addresses,
          { recreate: checked.dependenciesChanged.length > 0, rebuild: false },
          dataOptions
        )
      : await startPreview(checkout, meta, startDeps, addresses, dataOptions)),
    recipe: digest,
  };
  fs.writeFileSync(recordFile, JSON.stringify(record, null, 2));
  process.stdout.write(`PREVIEW ${JSON.stringify(record)}\n`);
  return 0;
}

/** The password for the workspace's database, kept out of every log in each form it is written. */
function rememberDataPassword(redactor: Redactor, data: EnvironmentData): string {
  const password = readDataPassword(secretsDirFrom());
  redactor.remember(password, encodeURIComponent(password), databaseUrl(data, password));
  return password;
}

/**
 * The address of the machine the runner runs on, which Docker calls
 * host.docker.internal: a database there is reached at it. Asked of the
 * sandbox first, then of the tenant's engine itself.
 */
async function hostMachineAddress(
  runner: CommandRunner,
  env: NodeJS.ProcessEnv,
  cwd: string
): Promise<string> {
  const asks = [
    `node -e "require('dns').lookup('host.docker.internal',4,(e,a)=>{if(e)process.exit(1);console.log(a)})"`,
    'docker run --rm --network host alpine:3 getent hosts host.docker.internal',
  ];
  for (const ask of asks) {
    const result = await runner.run(ask, { cwd, env, timeoutMs: 120_000 });
    const address = result.stdout.trim().split(/\s+/)[0] ?? '';
    if (result.code === 0 && /^[0-9a-f.:]+$/i.test(address)) return address;
  }
  throw new EnvironmentDataError(
    'A database on this machine cannot be reached from the runner here. Give the address the runner reaches it at instead.'
  );
}

/**
 * `data-check`: whether the runner reaches the workspace's database with
 * what it was given. Connects from inside the tenant's engine, where the
 * product's containers run, and says what it found as CHECK lines.
 */
export async function dataCheck(): Promise<number> {
  const root = workerRootFrom();
  const say = (name: string, ok: boolean, detail: string) =>
    process.stdout.write(`CHECK ${JSON.stringify({ name, ok, detail })}\n`);
  let data: EnvironmentData | null;
  try {
    data = readEnvironmentData(root);
  } catch (error) {
    say('Connection details', false, (error as Error).message);
    return 1;
  }
  if (!data) {
    say('Database', true, 'The environment uses its own database, with sample data.');
    return 0;
  }
  const redactor = new Redactor();
  let password: string;
  try {
    password = rememberDataPassword(redactor, data);
  } catch (error) {
    say('Password', false, (error as Error).message);
    return 1;
  }
  const { untrusted, checkEnvironment, engine } = await untrustedSide(
    new ShellRunner(redactor),
    redactor
  );
  if (!engine) {
    say('Docker engine', false, 'This runner has no Docker engine to connect from.');
    return 1;
  }
  const cwd = path.join(root, 'cache');
  fs.mkdirSync(cwd, { recursive: true });
  let address: string | null = null;
  if (onThisMachine(data.host)) {
    try {
      address = await hostMachineAddress(untrusted, checkEnvironment, cwd);
      say('This machine', true, `Reached at ${address}, as host.docker.internal.`);
    } catch (error) {
      say('This machine', false, (error as Error).message);
      return 1;
    }
  }
  const conninfo = [
    `host=${reachableHost(data)}`,
    `port=${data.port}`,
    `user=${data.user}`,
    `dbname=${data.database}`,
    'connect_timeout=10',
    data.ssl ? 'sslmode=require' : 'sslmode=prefer',
  ].join(' ');
  const sql =
    "select current_database(), current_user, current_setting('server_version'), " +
    "(select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')), " +
    '(select rolsuper from pg_roles where rolname = current_user)';
  const result = await untrusted.run(
    [
      'docker run --rm',
      address ? `--add-host host.docker.internal:${address}` : '',
      '-e PGPASSWORD postgres:16-alpine psql',
      posixQuote(conninfo),
      "-tA -F '|' -c",
      posixQuote(sql),
    ]
      .filter(Boolean)
      .join(' '),
    { cwd, env: { ...checkEnvironment, PGPASSWORD: password }, timeoutMs: 5 * 60_000 }
  );
  if (result.code !== 0) {
    const said = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ');
    say('Connection', false, said || 'psql could not connect, and said nothing.');
    return 1;
  }
  const [db, user, version, tables, superuser] = result.stdout.trim().split('|');
  say('Connection', true, `Signed in to ${db} as ${user}, PostgreSQL ${version}.`);
  say(
    'Data',
    true,
    Number(tables) > 0
      ? `${tables} tables. The sample data will not be loaded into it.`
      : 'It is empty. The product creates its tables when it starts.'
  );
  say(
    'Rights',
    superuser !== 't',
    superuser === 't'
      ? `${user} is a superuser. A user that cannot drop the database is safer.`
      : `${user} is not a superuser.`
  );
  return 0;
}

/**
 * `map`: a map of the product for the Design and architecture page, read
 * from a fresh checkout of each repository's base branch and, when the
 * workspace connects one, its database. Written to the work volume as
 * product-map.json, with a MAP line saying what was found.
 */
export async function productMapCommand(part: 'all' | 'classes' = 'all'): Promise<number> {
  ensureSignInFolders();
  const { repos, tenantId, root } = projectContext();
  const redactor = new Redactor().remember(...secretsIn(configWithoutRunner(process.env)));
  const runner = new ShellRunner(redactor);
  const probe = new ShellSetupCommands();
  const github = operatorGithubToken() ?? (await ghLoginToken((c) => probe.probe(c)));
  if (github) redactor.remember(github);
  const credentials = new ExecutionCredentialSession(github);
  const git = new Git(runner, new Layout(root), process.env, credentials.git);
  const { untrusted, checkEnvironment, engine } = await untrustedSide(runner, redactor);
  if (engine) git.removeStubborn = removeThroughEngine(untrusted, checkEnvironment);

  credentials.begin({ repositories: repos } as never);
  const base = path.join(root, 'map');
  let checked: Awaited<ReturnType<typeof checkOutWorkspace>>;
  try {
    checked = await checkOutWorkspace(git, tenantId, repos, base, (repo) => repo.base_branch);
  } finally {
    credentials.end();
  }
  const folders = Object.keys(checked.commits);
  const single = repos.length === 1;
  const checkouts = folders.map((folder) => {
    const dir = single ? checked.dir : path.join(checked.dir, folder);
    return { folder, dir, prefix: single ? '' : folder };
  });

  const listed = new Map<string, string[]>();
  for (const c of checkouts) {
    const out = await runner.run('git ls-files -z', { cwd: c.dir, timeoutMs: 60_000 });
    listed.set(c.dir, out.stdout.split('\0').filter(Boolean));
  }
  const structure = readStructure(
    checkouts.map((c) => ({
      prefix: c.prefix,
      files: {
        list: listed.get(c.dir) ?? [],
        read: (file: string) => {
          try {
            return fs.readFileSync(path.join(c.dir, file), 'utf8');
          } catch {
            return '';
          }
        },
      },
    }))
  );
  log(
    `schema: ${structure.tables.length} tables, ${structure.relations.length} foreign keys, ${structure.joins.length} joins only in the code, ${structure.routes.length} routes`
  );

  // Only the code's structure: the classes, their relations and imports, into the map as it is.
  // Seconds, where the database, history and Semgrep take minutes.
  const existing = part === 'classes' ? readMap(root) : null;
  if (part === 'classes') {
    if (!existing) throw new Error('The product has not been mapped yet. Map it first.');
    const next: ProductMap = {
      ...existing,
      classes: structure.classes,
      classRelations: structure.classRelations,
      imports: structure.imports,
      classesFrom: {
        builtAt: new Date().toISOString(),
        repositories: Object.entries(checked.commits).map(([name, at]) => ({ name, ...at })),
      },
    };
    const temporary = path.join(root, `${MAP_FILE}.${process.pid}.tmp`);
    fs.writeFileSync(temporary, `${JSON.stringify(next)}\n`);
    fs.renameSync(temporary, path.join(root, MAP_FILE));
    log(
      `classes: ${structure.classes.length}, ${structure.classRelations.length} creates/uses, ${Object.keys(structure.imports).length} files importing others`
    );
    process.stdout.write(
      `MAP ${JSON.stringify({
        tables: existing.tables.length,
        relations: existing.relations.length,
        joins: existing.joins.length,
        routes: existing.routes.length,
        files: existing.files.length,
        findings: existing.semgrep.findings.length,
        semgrep: existing.semgrep.ran,
        classes: structure.classes.length,
      })}\n`
    );
    return 0;
  }

  // The live database, when the workspace connects one: the truth about what exists.
  let tables = structure.tables;
  let relations = structure.relations;
  const data = (() => {
    try {
      return readEnvironmentData(root);
    } catch {
      return null;
    }
  })();
  if (data && engine) {
    try {
      const password = rememberDataPassword(redactor, data);
      const cwd = path.join(root, 'cache');
      fs.mkdirSync(cwd, { recursive: true });
      const address = onThisMachine(data.host)
        ? await hostMachineAddress(untrusted, checkEnvironment, cwd)
        : null;
      const conninfo = [
        `host=${reachableHost(data)}`,
        `port=${data.port}`,
        `user=${data.user}`,
        `dbname=${data.database}`,
        'connect_timeout=20',
        data.ssl ? 'sslmode=require' : 'sslmode=prefer',
      ].join(' ');
      const query = async (sql: string) => {
        const result = await untrusted.run(
          [
            'docker run --rm',
            address ? `--add-host host.docker.internal:${address}` : '',
            '-e PGPASSWORD postgres:16-alpine psql',
            posixQuote(conninfo),
            "-tA -F '|' -c",
            posixQuote(sql),
          ]
            .filter(Boolean)
            .join(' '),
          {
            cwd,
            env: { ...checkEnvironment, PGPASSWORD: password },
            timeoutMs: 5 * 60_000,
            // Every column of every table: more than a command's output usually keeps.
            maxOutputBytes: 32 * 1024 * 1024,
          }
        );
        if (result.code !== 0)
          throw new Error((result.stderr || result.stdout).trim().split('\n').slice(-1)[0]);
        return result.stdout;
      };
      // Docker's way to this machine stalls now and then: a connection that times out is tried again.
      const tried = async (sql: string) => {
        for (let attempt = 1; ; attempt += 1) {
          try {
            return await query(sql);
          } catch (error) {
            if (
              attempt >= 3 ||
              !/timeout|could not connect|connection refused/i.test((error as Error).message)
            )
              throw error;
            log(`the database did not answer (try ${attempt} of 3): ${(error as Error).message}`);
          }
        }
      };
      const live = databaseTables(await tried(DATABASE_COLUMNS_SQL), await tried(DATABASE_FKS_SQL));
      const merged = mergeTables([{ tables, relations }, live]);
      tables = merged.tables;
      relations = merged.relations;
      log(`database: ${live.tables.length} tables, ${live.relations.length} foreign keys`);
    } catch (error) {
      log(`the database could not be read: ${(error as Error).message}`);
    }
  }

  // Size and history.
  const files: CodeFile[] = [];
  for (const c of checkouts) {
    const history = await runner.run('git log --since=90.days --name-only --format=', {
      cwd: c.dir,
      timeoutMs: 5 * 60_000,
    });
    const changes = churn(history.stdout);
    for (const rel of listed.get(c.dir) ?? []) {
      if (!isMappedCode(rel)) continue;
      let lines = 0;
      try {
        const text = fs.readFileSync(path.join(c.dir, rel), 'utf8');
        lines = text.split('\n').length;
      } catch {
        continue;
      }
      files.push({
        path: c.prefix ? `${c.prefix}/${rel}` : rel,
        lines,
        changes: changes.get(rel) ?? 0,
      });
    }
  }

  // Semgrep, in the tenant's engine. A scan that cannot run says why.
  let semgrep: ProductMap['semgrep'] = {
    ran: false,
    reason: 'This runner has no Docker engine',
    findings: [],
  };
  if (engine) {
    const findings: ProductMap['semgrep']['findings'] = [];
    let reason: string | undefined;
    for (const c of checkouts) {
      // Each checkout is a worktree whose .git points into a clone Semgrep cannot see: no git.
      // The results go to a file: a big product's run far outgrows what a command's output keeps.
      const outDir = path.join(root, 'cache', 'semgrep');
      fs.mkdirSync(outDir, { recursive: true });
      // Semgrep's container runs as a user of its own. A folder made by someone else is theirs to open.
      try {
        fs.chmodSync(outDir, 0o777);
      } catch {
        // Left as it is; the scan says so if it cannot write there.
      }
      const outFile = path.join(outDir, `${c.folder}.json`);
      fs.rmSync(outFile, { force: true });
      const scan = await untrusted.run(
        `docker run --rm -v ${posixQuote(`${c.dir}:/src:ro`)} -v ${posixQuote(`${outDir}:/out`)} semgrep/semgrep:latest semgrep scan --config p/default --json --output ${posixQuote(`/out/${c.folder}.json`)} --metrics=off --quiet --timeout 20 --no-git-ignore --exclude node_modules --exclude dist --exclude build --exclude vendor --exclude .next /src`,
        { cwd: c.dir, env: checkEnvironment, timeoutMs: 20 * 60_000 }
      );
      try {
        const results = fs.readFileSync(outFile, 'utf8');
        fs.rmSync(outFile, { force: true });
        for (const f of semgrepFindings(results, '/src')) {
          findings.push({
            ...f,
            at: { ...f.at, path: c.prefix ? `${c.prefix}/${f.at.path}` : f.at.path },
          });
        }
      } catch {
        // Semgrep ends every complaint with "Try running the command yourself": say what it was.
        // Its warning about git's safe.directory comes every time, and is not why.
        const said = (scan.stderr || '')
          .split('\n')
          .map((l) => l.trim())
          .filter(
            (l) =>
              l &&
              !/^(-+|Try running the command yourself.*)$/.test(l) &&
              !/safe\.directory|not a git repository|Possible reasons|^- |^\(/.test(l)
          );
        reason =
          said.find((l) => /error|fatal|failed|denied|not found/i.test(l)) ??
          said[0] ??
          'Semgrep said nothing';
      }
    }
    semgrep = reason ? { ran: false, reason, findings } : { ran: true, findings };
    log(semgrep.ran ? `semgrep: ${findings.length} findings` : `semgrep did not run: ${reason}`);
  }

  const map: ProductMap = {
    v: 1,
    builtAt: new Date().toISOString(),
    repositories: Object.entries(checked.commits).map(([name, at]) => ({ name, ...at })),
    ...structure,
    tables,
    relations,
    folders: foldersOf(files),
    files: files.sort((a, b) => b.lines - a.lines),
    semgrep,
  };
  const temporary = path.join(root, `${MAP_FILE}.${process.pid}.tmp`);
  fs.writeFileSync(temporary, `${JSON.stringify(map)}\n`);
  fs.renameSync(temporary, path.join(root, MAP_FILE));
  process.stdout.write(
    `MAP ${JSON.stringify({
      tables: tables.length,
      relations: relations.length,
      joins: map.joins.length,
      routes: map.routes.length,
      files: files.length,
      findings: semgrep.findings.length,
      semgrep: semgrep.ran,
    })}\n`
  );
  return 0;
}

/**
 * `ask <id>`: answer the question mvpfy cloud left in asks/<id>.request.json
 * from the map's checkout, every citation checked, as an ANSWER line.
 */
export async function askCommand(id: string): Promise<number> {
  if (!/^r[0-9a-z]{12}$/.test(id)) throw new Error(`Not a question: ${id}`);
  ensureSignInFolders();
  const { repos, root } = projectContext();
  const config = configWithoutRunner(process.env);
  const redactor = new Redactor().remember(...secretsIn(config));
  const dir = path.join(root, 'asks');
  const request = JSON.parse(fs.readFileSync(path.join(dir, `${id}.request.json`), 'utf8')) as {
    question?: unknown;
  };
  const question = String(request.question ?? '')
    .trim()
    .slice(0, 500);
  if (!question) throw new Error('There is no question to answer');
  const checkout = workspaceDir(path.join(root, 'map'), repos);
  const map = readMap(root);
  if (!map || !fs.existsSync(checkout)) {
    throw new Error('The product has not been mapped yet. Build the map first.');
  }
  const { untrusted, agentEnvironment } = await untrustedSide(new ShellRunner(redactor), redactor);
  const outFile = path.join(dir, `${id}.answer.json`);
  fs.rmSync(outFile, { force: true });
  const folders = repos.length === 1 ? [] : [...repositoryFolders(repos).values()];
  log(
    `answering from ${map.repositories.map((r) => `${r.name}@${r.commit.slice(0, 7)}`).join(', ')}`
  );
  const outcome = await new CliAgentRunner(untrusted, agentEnvironment).run({
    kind: config.agent,
    ...(config.agentModel ? { model: config.agentModel } : {}),
    step: 'answer',
    prompt: askPrompt(question, map, folders, outFile),
    cwd: checkout,
    agentDir: path.join(dir, `${id}.agent`),
    questionsFile: path.join(dir, `${id}.questions.md`),
    timeoutMs: 20 * 60_000,
  });
  let raw: unknown = null;
  try {
    raw = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  } catch {
    raw = null;
  }
  const builtFrom = Object.fromEntries(map.repositories.map((r) => [r.name, r.commit]));
  const answer = checkedAnswer(raw, question, checkout, builtFrom);
  fs.rmSync(path.join(dir, `${id}.agent`), { recursive: true, force: true });
  if (!answer) {
    log(
      `no answer was written (the agent ${outcome.timedOut ? 'ran out of time' : `exited ${outcome.code}`})`
    );
    return 1;
  }
  const checked = answer.steps.filter((s) => s.kind === 'read').length;
  log(`${answer.steps.length} steps, ${checked} read from the code`);
  process.stdout.write(`ANSWER ${JSON.stringify(answer)}\n`);
  return 0;
}

/** `preview-stop <name>`: take a test link's stack away, data and all. */
export async function previewStop(name: string): Promise<number> {
  if (!PREVIEW_NAME.test(name)) throw new PreviewError(`Not a preview name: ${name}`);
  const root = workerRootFrom();
  const { repos } = projectContext();
  const redactor = new Redactor();
  const { untrusted, checkEnvironment, engine } = await untrustedSide(
    new ShellRunner(redactor),
    redactor
  );
  if (!engine) throw new PreviewError('This tenant has no Docker engine');
  const checkout = workspaceDir(path.join(root, 'previews', name), repos);
  await stopPreview(checkout, name, { runner: untrusted, env: checkEnvironment, log });
  // What the product's own containers wrote, as root, into its checkout.
  const git = new Git(new ShellRunner(redactor), new Layout(root));
  git.removeStubborn = removeThroughEngine(untrusted, checkEnvironment);
  await git.removeDir(path.join(root, 'previews', name));
  fs.rmSync(path.join(root, 'previews', `${name}.json`), { force: true });
  log(`stopped ${name}`);
  return 0;
}

/**
 * `comment <pull request> <preview name> <link>`: say on the pull request
 * where it can be tried, with the worker's own GitHub sign-in.
 */
export async function comment(pullRequest: string, name: string, link: string): Promise<number> {
  if (!validPullRequestUrl(pullRequest)) throw new Error(`Not a pull request: ${pullRequest}`);
  if (!PREVIEW_NAME.test(name)) throw new PreviewError(`Not a preview name: ${name}`);
  if (!/^https?:\/\/p[a-z0-9]{12}\.[a-z0-9.-]+(:\d{2,5})?\/?$/.test(link)) {
    throw new Error(`Not a test link: ${link}`);
  }
  const { repos } = projectContext();
  const root = workerRootFrom();
  const record = JSON.parse(
    fs.readFileSync(path.join(root, 'previews', `${name}.json`), 'utf8')
  ) as PreviewRecord;
  const redactor = new Redactor();
  const probe = new ShellSetupCommands();
  const github = operatorGithubToken() ?? (await ghLoginToken((c) => probe.probe(c)));
  if (!github) throw new Error('No GitHub sign-in to comment with. Run `setup`.');
  redactor.remember(github);
  const credentials = new ExecutionCredentialSession(github);
  credentials.begin({ repositories: repos } as never);
  const bodyFile = path.join(root, 'previews', `${name}.comment.md`);
  fs.writeFileSync(bodyFile, previewComment(record, link));
  try {
    const result = await new ShellRunner(redactor).run(
      `gh pr comment ${posixQuote(pullRequest)} --body-file ${posixQuote(bodyFile)}`,
      { cwd: root, env: credentials.gh.apply({ ...process.env, GH_PROMPT_DISABLED: '1' }) }
    );
    if (result.code !== 0) throw new Error(`Could not comment: ${result.stderr.trim()}`);
  } finally {
    credentials.end();
    fs.rmSync(bodyFile, { force: true });
  }
  log(`said on ${pullRequest} where to try it`);
  return 0;
}

/**
 * `doctor`: whether this runner can do its job, one `CHECK` line per answer.
 * Builds nothing. Resolves with the exit code: zero when every check holds.
 */
export async function doctor(): Promise<number> {
  ensureSignInFolders();
  const root = workerRootFrom();
  const config = configWithoutRunner(process.env);
  const commands = new ShellSetupCommands();
  const redactor = new Redactor();
  const connection = new Feature1ConnectionStore(secretsDirFrom()).load();
  const set = new ProjectStore(root).load();
  // Builds, test links and chat fall back to what Feature1 named for the last build.
  const target = set ?? new ProjectStore(root, FROM_FEATURE1_FILE).load();
  const sandbox = sandboxClientFrom(process.env);
  const engine = engineHostFrom(process.env);
  const agentName = config.agent === 'claude' ? 'Claude Code' : 'Codex';

  const checks: DoctorCheck[] = [
    {
      name: 'GitHub',
      run: async () => {
        if ((await commands.probe('gh auth status --hostname github.com')).code !== 0) {
          throw new Error('Not signed in. Run setup.');
        }
        return 'Signed in';
      },
    },
    {
      name: agentName,
      run: async () => {
        // The agent's sign-in is where the agent runs: in the sandbox when
        // there is one, which is the only place it is kept.
        const where = sandbox
          ? {
              probe: async (command: string) => {
                const result = await new RemoteRunner(sandbox, redactor).run(command, {
                  cwd: root,
                  env: agentEnv(),
                  timeoutMs: 15_000,
                });
                return { code: result.code, stdout: result.stdout };
              },
              interactive: async () => null,
            }
          : commands;
        if (!(await agentStep(config.agent, where).done())) {
          throw new Error('Not signed in. Run setup.');
        }
        return sandbox ? 'Signed in, in the sandbox' : 'Signed in';
      },
    },
    {
      name: 'Feature1',
      run: async () => {
        if (!connection) throw new Error('Not signed in. Run setup.');
        redactor.remember(connection.token);
        const who = await whoIs(connection);
        return connection.via === 'mcp'
          ? `Connected to ${who.tenant.slug || who.tenant.id} through its MCP server`
          : `Signed in to ${who.tenant.slug || who.tenant.id}`;
      },
    },
    {
      name: 'Repositories',
      run: async () => {
        if (!target) {
          throw new Error('None yet. Add one in Settings, or build something from Feature1.');
        }
        const named = target.repositories.map((r) => `${r.name} from ${r.base_branch}`).join(', ');
        return set ? named : `${named} (as Feature1 named them for the last build)`;
      },
    },
    {
      name: 'Sandbox',
      run: async () => {
        if (!sandbox) throw new Error('This runner has no sandbox');
        await new RemoteRunner(sandbox, redactor).ready(10_000);
        return 'Answers';
      },
    },
    {
      name: 'Docker engine',
      run: async () => {
        if (!sandbox || !engine) throw new Error('This runner has no Docker engine');
        const answer = await new RemoteRunner(sandbox, redactor).run(
          "docker info --format '{{.ServerVersion}}'",
          {
            cwd: root,
            env: withEngine({ PATH: process.env.PATH ?? '' }, engine),
            timeoutMs: 15_000,
          }
        );
        if (answer.code !== 0) throw new Error(answer.stderr.trim() || 'It did not answer');
        return `Answers · Docker ${answer.stdout.trim()}`;
      },
    },
    ...(target?.repositories[0]
      ? [
          fileCheck(
            'Test links',
            recipeFile(root, target.repositories[0].id),
            'The product is set up to be started',
            'Not set up yet. Set it up from Settings.'
          ),
        ]
      : []),
  ];
  const results = await runDoctor(checks);
  for (const line of doctorLines(results)) process.stdout.write(`${line}\n`);
  return results.every((r) => r.ok) ? 0 : 1;
}

/**
 * Whether the sandbox runs each command inside bubblewrap, proved by running
 * one before anything else: required (the host runs gVisor and says so) and
 * not working is a sandbox that does not start; asked for where it may not
 * work (auto), it says why and runs commands as they are.
 */
async function sandboxConfinement(root: string): Promise<Confinement | null> {
  const mode = bubblewrapModeFrom(process.env);
  if (mode === 'off') return null;
  const confine: Confinement = {
    root,
    home: process.env.HOME && fs.existsSync(process.env.HOME) ? process.env.HOME : null,
    agentDirs: existing([
      '/var/lib/mvpfy-agent',
      process.env.CLAUDE_CONFIG_DIR,
      process.env.CODEX_HOME,
    ]),
  };
  const proof = await new ShellRunner().run(
    confined('touch /usr/.mvpfy-confined 2>/dev/null && exit 3; true', confine, root, false),
    {
      cwd: root,
      timeoutMs: 30_000,
    }
  );
  if (proof.code === 0) {
    log(
      'every command runs inside bubblewrap: the system read-only, the agent’s sign-in only for the agent'
    );
    return confine;
  }
  const why =
    proof.code === 3
      ? 'the system was writable inside it'
      : (proof.stderr || proof.stdout).trim().split('\n').slice(-1)[0] || `exit ${proof.code}`;
  if (mode === 'require') throw new Error(`bubblewrap is required here and does not work: ${why}`);
  log(`bubblewrap is not available (${why}); commands run as they are`);
  return null;
}

/**
 * `sandbox`: run what a worker sends, and hold nothing of the worker's.
 * See sandbox.ts for why this is a separate container.
 */
export async function sandbox(): Promise<void> {
  if (process.platform === 'win32') {
    throw new Error('The mvpfy worker runs on Linux or macOS, not Windows');
  }
  ensureSignInFolders();
  const config = sandboxServerConfigFrom(process.env, workerRootFrom());
  config.confine = await sandboxConfinement(config.root);
  const server = new SandboxServer(config, new ShellRunner(), log);
  const port = await server.listen();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      log(`${signal} — cancelling what is running and stopping`);
      void server.close().then(() => process.exit(0));
    });
  }
  log(`sandbox is taking commands on port ${port}, for work under ${config.root}`);
}

if (require.main === module) {
  const start = (async () => {
    const command = commandFrom(process.argv);
    if (command.name === 'setup') process.exit(await setup());
    if (command.name === 'project') process.exit(project(command.repositories));
    if (command.name === 'implement') process.exit(await implement(command.feature));
    if (command.name === 'prepare') process.exit(await prepare({ local: command.local === true }));
    if (command.name === 'review') process.exit(await review(command.execution));
    if (command.name === 'chat') process.exit(await chat(command.preview, command.conversation));
    if (command.name === 'chat-undo') {
      process.exit(
        await chatUndoCommand(command.preview, command.conversation, command.commit, !command.local)
      );
    }
    if (command.name === 'preview') {
      process.exit(
        await preview(
          command.branch,
          command.preview,
          command.web && command.expo ? { web: command.web, expo: command.expo } : undefined
        )
      );
    }
    if (command.name === 'preview-stop') process.exit(await previewStop(command.preview));
    if (command.name === 'data-check') process.exit(await dataCheck());
    if (command.name === 'map') process.exit(await productMapCommand(command.part ?? 'all'));
    if (command.name === 'ask') process.exit(await askCommand(command.id));
    if (command.name === 'comment') {
      process.exit(await comment(command.pullRequest, command.preview, command.link));
    }
    if (command.name === 'doctor') process.exit(await doctor());
    if (command.name === 'sandbox') return sandbox();
    return main();
  })();
  start.catch((error: Error) => {
    log(`worker stopped: ${error.message}`);
    process.exit(1);
  });
}
