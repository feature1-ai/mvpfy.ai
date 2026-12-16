import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Git, looksLikeSecret, parseStatus, removeThroughEngine, withCloneLock } from './git';
import { ScriptedRunner, ShellRunner } from './exec';
import { ExecutionRepository } from '../shared/runner/contract';
import { Layout } from './layout';

const z = (...entries: string[]) => entries.join('\0') + '\0';

describe('parseStatus', () => {
  it('takes modified, deleted and new files by path', () => {
    expect(parseStatus(z(' M src/app.ts', ' D old.ts', '?? src/new.ts')).paths).toEqual([
      'src/app.ts',
      'old.ts',
      'src/new.ts',
    ]);
  });

  it('takes the new side of a staged rename and never the mangled original', () => {
    // -z puts the original after the new path as its own entry; reading it as
    // `XY path` turned "src/old.ts" into "/old.ts" and git add failed.
    expect(parseStatus(z('R  src/new.ts', 'src/old.ts', ' M README.md')).paths).toEqual([
      'src/new.ts',
      'README.md',
    ]);
  });

  it('takes only the new side of a copy, and keeps reading after it', () => {
    expect(parseStatus(z('C  b.ts', 'a.ts', '?? c.ts')).paths).toEqual(['b.ts', 'c.ts']);
  });

  it('keeps paths with spaces exactly', () => {
    expect(parseStatus(z('?? docs/read me.md')).paths).toEqual(['docs/read me.md']);
  });

  it('withholds a new file that looks like a credential', () => {
    const { paths, withheld } = parseStatus(z('?? .env', '?? api/.env.local', '?? src/a.ts'));
    expect(paths).toEqual(['src/a.ts']);
    expect(withheld).toEqual(['.env', 'api/.env.local']);
  });

  it('leaves a tracked file that happens to look like one to the repository', () => {
    expect(parseStatus(z(' M .env')).paths).toEqual(['.env']);
  });

  it('reads empty output as nothing to commit', () => {
    expect(parseStatus('')).toEqual({ paths: [], withheld: [] });
  });
});

describe('looksLikeSecret', () => {
  it('catches the usual credential files', () => {
    for (const file of [
      '.env',
      '.env.local',
      '.env.production',
      'server.pem',
      'certs/tls.key',
      'id_rsa',
      'id_ed25519',
      '.npmrc',
      '.netrc',
      'credentials.json',
      'home/.ssh/config',
      '.aws/credentials',
    ]) {
      expect(looksLikeSecret(file), file).toBe(true);
    }
  });

  it('lets code and templates meant to be committed through', () => {
    for (const file of [
      '.env.example',
      '.env.sample',
      '.env.template',
      'src/env.ts',
      'environment.md',
      'id_rsa.pub',
      'keyboard.tsx',
      'src/keys.ts',
    ]) {
      expect(looksLikeSecret(file), file).toBe(false);
    }
  });
});

describe('one runner at a time in a shared clone', () => {
  it('lets one in at a time, lets the holder in again, and takes over a dead one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-lock-'));
    try {
      const clone = path.join(dir, 'clone');
      const order: string[] = [];
      const slow = (name: string) => async () => {
        order.push(`${name} in`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push(`${name} out`);
      };
      await Promise.all([
        withCloneLock(clone, slow('a'), { pollMs: 5 }),
        withCloneLock(clone, slow('b'), { pollMs: 5 }),
      ]);
      // Never both inside at once.
      expect(order).toEqual(['a in', 'a out', 'b in', 'b out']);

      // Fetching inside adding a worktree: the same holder, so no wait.
      expect(await withCloneLock(clone, () => withCloneLock(clone, async () => 'nested'))).toBe(
        'nested'
      );
      expect(fs.existsSync(`${clone}.lock`)).toBe(false);

      // Left by a runner that died: untouched for long enough, it is taken over.
      fs.mkdirSync(`${clone}.lock`);
      const old = new Date(Date.now() - 11 * 60_000);
      fs.utimesSync(`${clone}.lock`, old, old);
      expect(await withCloneLock(clone, async () => 'taken', { pollMs: 5 })).toBe('taken');

      // Held by a live one: waited for, then given up on.
      fs.mkdirSync(`${clone}.lock`);
      await expect(
        withCloneLock(clone, async () => 'never', { waitMs: 30, pollMs: 5 })
      ).rejects.toThrow(/held clone too long/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a checkout a product's root-run container wrote into", () => {
  it('is emptied through the engine when the worker may not remove it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-stubborn-'));
    const locked = path.join(root, 'previews', 'pabcdefghijkl', 'backend', 'uploads');
    try {
      fs.mkdirSync(path.join(locked, 'images'), { recursive: true });
      // As if made by root: the worker cannot take anything out of it.
      fs.chmodSync(locked, 0o500);
      const git = new Git(new ScriptedRunner(), new Layout(root));
      const cleared: string[] = [];
      git.removeStubborn = async (dir) => {
        cleared.push(dir);
        fs.chmodSync(locked, 0o700);
      };
      await git.removeDir(path.join(root, 'previews', 'pabcdefghijkl'));
      expect(cleared).toEqual([path.join(root, 'previews', 'pabcdefghijkl')]);
      expect(fs.existsSync(path.join(root, 'previews', 'pabcdefghijkl'))).toBe(false);
      await expect(git.removeDir('/etc')).rejects.toThrow(/Refusing/);
    } finally {
      if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('asks the engine to empty it, at the same path', async () => {
    const runner = new ScriptedRunner().when(/docker run/, { code: 0 });
    await removeThroughEngine(runner, { DOCKER_HOST: 'tcp://mvpfy-engine-acme:2375' })(
      '/var/lib/mvpfy/previews/pabcdefghijkl'
    );
    expect(runner.calls[0]?.command).toBe(
      "docker run --rm -v '/var/lib/mvpfy/previews/pabcdefghijkl:/w' alpine:3.20.3 find /w -mindepth 1 -delete"
    );
    expect(runner.calls[0]?.env?.DOCKER_HOST).toBe('tcp://mvpfy-engine-acme:2375');
    expect(runner.calls[0]?.cwd).toBe('/var/lib/mvpfy/previews');
    await expect(removeThroughEngine(runner, {})("/w/x'; rm -rf /")).rejects.toThrow(/Refusing/);
  });
});

describe('catching a build up with its base branch (real git)', () => {
  const sh = (cwd: string, cmd: string) =>
    require('node:child_process').execSync(cmd, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });

  async function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catchup-'));
    const origin = path.join(root, 'origin');
    fs.mkdirSync(origin);
    sh(origin, 'git init -q -b main && printf "one\\ntwo\\nthree\\n" > a.txt && git add . && git commit -qm init');
    const layout = new Layout(path.join(root, 'work'));
    const git = new Git(new ShellRunner(), layout);
    const repo = { id: '33333333-3333-4333-8333-333333333333', name: 'api', url: origin, base_branch: 'main' } as unknown as ExecutionRepository;
    const base = await git.baseCommit('11111111-1111-4111-8111-111111111111', repo);
    const tree = await git.prepareWorktree('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', repo, base);
    return { origin, git, repo, tree };
  }

  it('merges a moved base in cleanly', async () => {
    const { origin, git, repo, tree } = await setup();
    fs.writeFileSync(path.join(tree, 'b.txt'), 'mine\n');
    await git.commit(tree, 'mine', ['b.txt']);
    sh(origin, 'echo theirs > c.txt && git add . && git commit -qm theirs');
    const r = await git.catchUp('11111111-1111-4111-8111-111111111111', repo, tree);
    expect(r.outcome).toBe('merged');
    expect(fs.readFileSync(path.join(tree, 'c.txt'), 'utf8')).toBe('theirs\n');
    expect((await git.catchUp('11111111-1111-4111-8111-111111111111', repo, tree)).outcome).toBe('up_to_date');
  });

  it('commits a deletion already staged (as merging main leaves it) without git add failing', async () => {
    const { git, tree } = await setup();
    fs.writeFileSync(path.join(tree, 'gone.txt'), 'x\n');
    await git.commit(tree, 'add gone', ['gone.txt']);
    sh(tree, 'git rm -q gone.txt');
    fs.writeFileSync(path.join(tree, 'b.txt'), 'mine\n');
    const { paths } = parseStatus(sh(tree, 'git status --porcelain=v1 -z'));
    expect(paths).toEqual(expect.arrayContaining(['gone.txt', 'b.txt']));
    expect(await git.commit(tree, 'mine', paths)).toBeTruthy();
    expect(fs.existsSync(path.join(tree, 'gone.txt'))).toBe(false);
    expect(sh(tree, 'git ls-files gone.txt b.txt').trim()).toBe('b.txt');
    expect(await git.hasUncommittedChanges(tree)).toBe(false);

    fs.writeFileSync(path.join(tree, 'only.txt'), 'y\n');
    await git.commit(tree, 'add only', ['only.txt']);
    sh(tree, 'git rm -q only.txt');
    expect(await git.commit(tree, 'drop only', ['only.txt'])).toBeTruthy();
    expect(sh(tree, 'git ls-files only.txt').trim()).toBe('');
  });

  it('stops on a conflict, then finishes once it is resolved', async () => {
    const { origin, git, repo, tree } = await setup();
    fs.writeFileSync(path.join(tree, 'a.txt'), 'one\nMINE\nthree\n');
    await git.commit(tree, 'mine', ['a.txt']);
    sh(origin, 'printf "one\\nTHEIRS\\nthree\\n" > a.txt && git commit -qam theirs');
    const r = await git.catchUp('11111111-1111-4111-8111-111111111111', repo, tree);
    expect(r).toMatchObject({ outcome: 'conflicts', conflicts: ['a.txt'] });
    expect(await git.concludeMerge(tree, r.conflicts, r.base)).toEqual({ ok: false, unresolved: ['a.txt'] });
    expect(fs.readFileSync(path.join(tree, 'a.txt'), 'utf8')).toBe('one\nMINE\nthree\n');

    const again = await git.catchUp('11111111-1111-4111-8111-111111111111', repo, tree);
    fs.writeFileSync(path.join(tree, 'a.txt'), 'one\nMINE and THEIRS\nthree\n');
    const done = await git.concludeMerge(tree, again.conflicts, again.base);
    expect(done.ok).toBe(true);
    expect(await git.hasUncommittedChanges(tree)).toBe(false);
    expect((await git.catchUp('11111111-1111-4111-8111-111111111111', repo, tree)).outcome).toBe('up_to_date');
  });

  it('finishes a conflicted merge when the base also deleted a file', async () => {
    const { origin, git, repo, tree } = await setup();
    sh(origin, 'echo x > gone2.txt && git add gone2.txt && git commit -qm "add gone2"');
    await git.catchUp('11111111-1111-4111-8111-111111111111', repo, tree);
    fs.writeFileSync(path.join(tree, 'a.txt'), 'one\nMINE\nthree\n');
    await git.commit(tree, 'mine', ['a.txt']);
    sh(origin, 'printf "one\\nTHEIRS\\nthree\\n" > a.txt && git rm -q gone2.txt && git commit -qam theirs');
    const r = await git.catchUp('11111111-1111-4111-8111-111111111111', repo, tree);
    expect(r).toMatchObject({ outcome: 'conflicts', conflicts: ['a.txt'] });
    fs.writeFileSync(path.join(tree, 'a.txt'), 'one\nMINE and THEIRS\nthree\n');
    const done = await git.concludeMerge(tree, r.conflicts, r.base);
    expect(done.ok).toBe(true);
    expect(sh(tree, 'git ls-files gone2.txt').trim()).toBe('');
    expect(await git.hasUncommittedChanges(tree)).toBe(false);
  });
});

describe('a push whose connection dropped after the remote took it', () => {
  const sha = 'a'.repeat(40);
  const dropped = {
    code: 1,
    stderr:
      'error: RPC failed; curl 92 Stream error in the HTTP/2 framing layer\nremote: Create a pull request for \'mvpfy/x\' on GitHub',
  };

  it('carries on when the remote branch is the commit that was pushed', async () => {
    const runner = new ScriptedRunner()
      .when(/^git push /, dropped)
      .when(/^git rev-parse HEAD/, { code: 0, stdout: `${sha}\n` })
      .when(/^git ls-remote origin/, { code: 0, stdout: `${sha}\trefs/heads/mvpfy/x\n` });
    const git = new Git(runner, new Layout('/tmp/mvpfy-push-test'));
    await expect(git.push('/tmp/mvpfy-push-test/co', 'mvpfy/x', 'main')).resolves.toBeUndefined();
  });

  it('still fails when the remote does not hold that commit', async () => {
    for (const listed of ['', `${'b'.repeat(40)}\trefs/heads/mvpfy/x\n`]) {
      const runner = new ScriptedRunner()
        .when(/^git push /, dropped)
        .when(/^git rev-parse HEAD/, { code: 0, stdout: `${sha}\n` })
        .when(/^git ls-remote origin/, { code: 0, stdout: listed });
      const git = new Git(runner, new Layout('/tmp/mvpfy-push-test'));
      await expect(git.push('/tmp/mvpfy-push-test/co', 'mvpfy/x', 'main')).rejects.toThrow(/push failed/);
    }
  });
});

describe('saying why git refused', () => {
  it("puts a rejected push's reason before GitHub's pull request advert", async () => {
    const { gitReason } = await import('./git');
    const out = [
      'remote: ',
      "remote: Create a pull request for 'mvpfy/x' on GitHub by visiting:",
      'remote:      https://github.com/o/r/pull/new/mvpfy/x',
      'remote: ',
      'To https://github.com/o/r',
      ' ! [remote rejected] mvpfy/x -> mvpfy/x (refusing to allow an OAuth App to create or update workflow)',
      "error: failed to push some refs to 'https://github.com/o/r'",
    ].join('\n');
    const reason = gitReason(out);
    expect(reason.startsWith('! [remote rejected] mvpfy/x -> mvpfy/x (refusing')).toBe(true);
    expect(reason).not.toMatch(/Create a pull request|pull\/new/);
    expect(reason).toMatch(/To https:\/\/github.com\/o\/r$/);
  });
});
