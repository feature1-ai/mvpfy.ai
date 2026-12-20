import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { partInstalls, discoverChecks } from './discovery';
import { ScriptedRunner } from './exec';
import { plainRedactor } from './redact';
import { Verifier } from './verify';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-discover-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function files(entries: Record<string, string>) {
  for (const [name, content] of Object.entries(entries)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
}
const summary = () =>
  discoverChecks(root).map((c) => `${c.name}${c.optional ? ' (optional)' : ''}`);

describe('finding checks nobody named', () => {
  it('keeps a JavaScript root as it was', () => {
    files({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }),
      'package-lock.json': '{}',
    });
    const [test, lint] = discoverChecks(root);
    expect(test).toMatchObject({
      id: 'discovered-test',
      name: 'npm test',
      command: 'npm test --silent',
    });
    expect(lint).toMatchObject({
      id: 'discovered-lint',
      name: 'npm run lint',
      command: 'npm run lint --silent',
      optional: true,
    });
  });

  it('never runs a script that rewrites the files it checks', () => {
    // eslint --fix after the agent's last commit left the work "uncommitted"
    // and the build could not publish.
    files({
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', lint: 'eslint . --ext .vue,.js --fix' },
      }),
      'package-lock.json': '{}',
    });
    expect(summary()).toEqual(['npm test']);
    files({
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', lint: 'prettier --write .' },
      }),
      'package-lock.json': '{}',
    });
    expect(summary()).toEqual(['npm test']);
  });

  it('installs a part from its lock, so the install cannot rewrite it', () => {
    // `npm install` rewrote a tracked frontend/package-lock.json after the
    // agent's last commit, and the build failed to publish as "left uncommitted".
    files({
      'frontend/package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
      'frontend/package-lock.json': '{}',
      'backend/package.json': JSON.stringify({ scripts: { test: 'jest' } }),
    });
    const byName = Object.fromEntries(discoverChecks(root).map((c) => [c.name, c.command]));
    expect(byName['npm test in frontend']).toContain('npm ci --include=dev --no-audit --no-fund');
    expect(byName['npm test in frontend']).not.toContain('npm install');
    // devDependencies too: the image's NODE_ENV=production left jest out.
    expect(byName['npm test in backend']).toContain('--include=dev');
    // A part's install that fails exits 125, which verify reads as "could not run".
    expect(byName['npm test in frontend']).toMatch(
      /npm ci --include=dev --no-audit --no-fund \|\| exit 125\) && npm test/
    );
    expect(byName['npm test in backend']).toContain(
      'npm install --include=dev --no-audit --no-fund'
    );
  });

  it('checks any top-level folder that is a package, not only the usual names', () => {
    // mcp-server beside backend and frontend was never checked.
    files({
      'backend/package.json': JSON.stringify({ scripts: { test: 'jest' } }),
      'mcp-server/package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
      'mcp-server/package-lock.json': '{}',
      'docs/readme.md': 'not a package',
    });
    expect(summary()).toEqual(['npm test in backend', 'npm test in mcp-server']);
    expect(partInstalls(root)).toEqual([
      { part: 'backend', command: 'npm install --include=dev --no-audit --no-fund' },
      { part: 'mcp-server', command: 'npm ci --include=dev --no-audit --no-fund' },
    ]);
    files({ 'mcp-server/node_modules/.keep': '' });
    expect(partInstalls(root).map((p) => p.part)).toEqual(['backend']);
  });

  it('still runs a lint that only reads', () => {
    files({
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run', lint: 'eslint . && prettier --check "src/**/*.ts"' },
      }),
      'package-lock.json': '{}',
    });
    expect(summary()).toEqual(['npm test', 'npm run lint (optional)']);
  });

  it('runs a test:layout script as a required check, in its own part', () => {
    files({
      'frontend/package.json': JSON.stringify({
        scripts: { test: 'vitest run', 'test:layout': 'node scripts/layout-sweep.mjs --start' },
      }),
      'frontend/package-lock.json': '{}',
    });
    const layout = discoverChecks(root).find((c) => c.name === 'npm run test:layout in frontend');
    expect(layout).toMatchObject({ id: 'discovered-layout-frontend', kind: 'test' });
    expect(layout?.optional).toBeUndefined();
    expect(layout?.command).toMatch(/^cd 'frontend' && .*npm run test:layout --silent$/);
  });

  it('runs a monorepo from its root when the root has a test script, and not again per package', () => {
    files({
      'package.json': JSON.stringify({ workspaces: ['apps/*'], scripts: { test: 'turbo test' } }),
      'pnpm-lock.yaml': '',
      'apps/web/package.json': JSON.stringify({ scripts: { test: 'vitest' } }),
    });
    expect(summary()).toEqual(['pnpm test']);
  });

  it('runs every package through the workspace tool when the root has no test script', () => {
    files({
      'package.json': JSON.stringify({ private: true }),
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'pnpm-lock.yaml': '',
      'apps/web/package.json': JSON.stringify({ scripts: { test: 'vitest' } }),
    });
    expect(discoverChecks(root)[0]?.command).toBe('corepack pnpm -r --if-present run test');
  });

  it('finds the parts of a repository kept in folders, each in its own language', () => {
    files({
      'web/package.json': JSON.stringify({ scripts: { test: 'jest' } }),
      'api/pyproject.toml': '[project]\nrequires-python = ">=3.11"\n[tool.pytest.ini_options]\n',
      'api/requirements.txt': 'fastapi\n',
      'services/billing/go.mod': 'module billing\n\ngo 1.22\n',
    });
    expect(summary()).toEqual([
      'pytest in api',
      'go test in services/billing',
      'go vet in services/billing (optional)',
      'npm test in web',
    ]);
    const pytest = discoverChecks(root).find((c) => c.name === 'pytest in api')!;
    expect(pytest.needsEngine).toBe(true);
    expect(pytest.command).toContain('python:3.11-slim');
    expect(pytest.command).toContain(`-w '${path.join(root, 'api')}'`);
    expect(pytest.command).toContain('pip install -q -r requirements.txt');
    expect(
      discoverChecks(root).find((c) => c.name === 'go test in services/billing')?.command
    ).toContain('golang:1.22');
  });

  it.each([
    [{ 'Cargo.toml': '[package]\nname="x"\n' }, 'cargo test', 'rust:1'],
    [{ 'pom.xml': '<project/>' }, 'mvn test', 'maven:3-eclipse-temurin-21'],
    [{ 'build.gradle.kts': '', gradlew: '' }, 'gradle test', './gradlew test'],
    [
      {
        Gemfile: "source 'https://rubygems.org'\n",
        '.ruby-version': '3.2.2\n',
        'spec/x_spec.rb': '',
      },
      'rspec',
      'ruby:3.2',
    ],
  ])('finds %j', (layout, name, inCommand) => {
    files(layout as Record<string, string>);
    const [check] = discoverChecks(root);
    expect(check?.name).toBe(name);
    expect(check?.command).toContain(inCommand);
  });

  it('runs a Flutter app in mobile/ in the Flutter image: tests, then analyze, ownership handed back', () => {
    files({
      'backend/package.json': JSON.stringify({ scripts: { test: 'jest' } }),
      'mobile/pubspec.yaml':
        'name: app\nenvironment:\n  sdk: ^3.5.0\ndependencies:\n  flutter:\n    sdk: flutter\n',
      'mobile/.flutter-version': '3.38.1\n',
      'mobile/test/widget_test.dart': '',
    });
    expect(summary()).toEqual([
      'npm test in backend',
      'flutter test in mobile',
      'flutter analyze in mobile',
    ]);
    const [test, analyze] = discoverChecks(root).filter((c) => c.part === 'mobile');
    expect(test?.command).toContain('ghcr.io/cirruslabs/flutter:3.38.1');
    expect(test?.command).toContain(`-w '${path.join(root, 'mobile')}'`);
    expect(test?.command).toContain('flutter pub get >/dev/null && flutter test');
    expect(test?.command).toContain('exit $code');
    expect(test?.needsEngine).toBe(true);
    expect(analyze?.kind).toBe('lint');
    expect(analyze?.optional).toBeUndefined();
  });

  it('runs plain Dart with the dart image, and no test run without a test folder', () => {
    files({ 'pubspec.yaml': 'name: lib\nenvironment:\n  sdk: ^3.5.0\n' });
    expect(summary()).toEqual(['dart analyze']);
    expect(discoverChecks(root)[0]?.command).toContain('dart:stable');
  });

  it('does not invent a test run for a Python project with no tests', () => {
    files({ 'requirements.txt': 'flask\n', 'app.py': '' });
    expect(discoverChecks(root)).toEqual([]);
  });

  it("says a language's check could not run where there is no Docker engine, rather than skipping it", async () => {
    files({ 'go.mod': 'module x\n\ngo 1.22\n' });
    const withoutEngine = new Verifier(new ScriptedRunner(), plainRedactor, { PATH: '/bin' });
    const [result] = await withoutEngine.verifyRepository('r1', { worktrees: { r1: root } });
    expect(result).toMatchObject({ name: 'go test', outcome: 'unavailable' });
    expect(result?.reason).toMatch(/Docker engine/);

    const runner = new ScriptedRunner().when(/go test/, { code: 0 });
    const withEngine = new Verifier(runner, plainRedactor, {
      PATH: '/bin',
      DOCKER_HOST: 'tcp://engine:2375',
    });
    const [ran] = await withEngine.verifyRepository('r1', { worktrees: { r1: root } });
    expect(ran?.outcome).toBe('passed');
    expect(runner.calls[0]?.env?.DOCKER_HOST).toBe('tcp://engine:2375');
  });
});

describe('installing before the checks', () => {
  it('installs when node_modules is only an empty mount point', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-install-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { test: 'vitest' } })
      );
      fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');
      fs.mkdirSync(path.join(dir, 'node_modules'));
      const runner = new ScriptedRunner().when(/npm ci/, { code: 0 }).when(/npm test/, { code: 0 });
      await new Verifier(runner, plainRedactor, { PATH: '/bin' }).verifyRepository('r1', {
        worktrees: { r1: dir },
      });
      expect(runner.calls.some((c) => /npm ci/.test(c.command))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
