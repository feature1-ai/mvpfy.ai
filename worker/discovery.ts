import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Finding a repository's checks when nobody named them.
 *
 * It used to be a JavaScript repository's root `package.json` and nothing
 * else: a Python, Go or Java repository had no check to run, and a
 * repository with no check cannot be handed over at all. Nor could a
 * monorepo whose tests live in its packages rather than at its root.
 *
 * So the repository is read the way its own developers would read it: the
 * root first, then the folders a monorepo keeps its parts in, and in each
 * the files every ecosystem announces itself with. What each found part
 * gets is the command its ecosystem runs tests with.
 *
 * Only Node is installed where checks run. Every other ecosystem's checks
 * run in that ecosystem's official image, on the workspace's own Docker
 * engine, with the checkout mounted at the path it has everywhere. Without
 * an engine those checks are reported as unable to run, saying why, rather
 * than skipped in silence.
 */

export interface FoundCheck {
  /** Stable across runs, so a result can be matched to the step that made it. */
  id: string;
  kind: 'test' | 'lint';
  /** What a person reads: the command, and where it ran when not at the root. */
  name: string;
  command: string;
  optional?: boolean;
  /** Needs the workspace's Docker engine to run. */
  needsEngine?: boolean;
  /**
   * The same check limited to what changed since a commit, with `{since}` where
   * the commit goes: a monorepo's tool runs only the packages changed since then
   * and those that depend on them. Absent when the tool cannot narrow it.
   */
  scoped?: string;
  /** The folder a part's check runs in; it has nothing to say when nothing under it changed. */
  part?: string;
  /**
   * An AI agent's eval command (evals.ts): an `evals` script, or an
   * executable `evals/run`. Always optional — a score below the bar is
   * reported to Feature1, never a failed build — and run once, on the
   * finished build, not with every story's checks.
   */
  evals?: boolean;
}

const read = (file: string): string => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Run a command in an image, in this folder, as it is everywhere: same path, same files. */
function inImage(
  image: string,
  folder: string,
  command: string,
  cache: Record<string, string> = {}
): string {
  const caches = Object.entries(cache)
    .map(([inside, name]) => `-v /var/lib/mvpfy/cache/${name}:${inside}`)
    .join(' ');
  return (
    `docker run --rm -v ${quote(folder)}:${quote(folder)} -w ${quote(folder)} ${caches} ` +
    `${image} sh -c ${quote(command)}`
  ).replace(/\s+/g, ' ');
}

/** A version a project pins, when it pins one in the usual place. */
function pinned(folder: string, file: string, pattern: RegExp): string | null {
  const match = read(path.join(folder, file)).match(pattern);
  return match?.[1] ?? null;
}

function packageScripts(folder: string): Record<string, string> | null {
  const text = read(path.join(folder, 'package.json'));
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { scripts?: Record<string, string> };
    return parsed.scripts ?? {};
  } catch {
    return null;
  }
}

/** The JavaScript runner for a folder, by its lockfile, the nearest one up to the repository root. */
function jsRunner(folder: string, root: string): 'npm' | 'pnpm' | 'yarn' {
  for (let dir = folder; dir.startsWith(root); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
    if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
    if (fs.existsSync(path.join(dir, 'package-lock.json'))) return 'npm';
    if (dir === root) break;
  }
  return 'npm';
}

function hasPythonTests(folder: string): boolean {
  if (
    fs.existsSync(path.join(folder, 'pytest.ini')) ||
    fs.existsSync(path.join(folder, 'conftest.py'))
  )
    return true;
  if (/\[tool\.pytest/.test(read(path.join(folder, 'pyproject.toml')))) return true;
  if (/\[tool:pytest\]/.test(read(path.join(folder, 'setup.cfg')))) return true;
  for (const dir of ['tests', 'test']) {
    try {
      if (fs.readdirSync(path.join(folder, dir)).some((f) => /^test_.*\.py$|_test\.py$/.test(f)))
        return true;
    } catch {
      // No such folder.
    }
  }
  return false;
}

/** An executable file, not a folder and not a file nobody may run. */
function executable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The checks for one part of the repository, and its eval command when it
 * has one: an `evals` script is found with the part's other scripts; an
 * executable `evals/run` in any part, whatever its language.
 */
function checksIn(
  folder: string,
  root: string,
  label: string,
  monorepoRoot: boolean
): FoundCheck[] {
  const found = ecosystemChecksIn(folder, root, label, monorepoRoot);
  if (!found.some((c) => c.evals) && executable(path.join(folder, 'evals', 'run'))) {
    found.push({
      id: `discovered-evals${label ? `-${label.replace(/[^a-z0-9]+/gi, '-')}` : ''}`,
      kind: 'test',
      name: `evals/run${label ? ` in ${label}` : ''}`,
      command: `${label ? `cd ${quote(label)} && ` : ''}./evals/run`,
      optional: true,
      evals: true,
    });
  }
  return found;
}

/** The checks for one part of the repository, found by what is in its folder. */
function ecosystemChecksIn(
  folder: string,
  root: string,
  label: string,
  monorepoRoot: boolean
): FoundCheck[] {
  const at = (file: string) => fs.existsSync(path.join(folder, file));
  const where = label ? ` in ${label}` : '';
  const id = (kind: string) =>
    `discovered-${kind}${label ? `-${label.replace(/[^a-z0-9]+/gi, '-')}` : ''}`;
  const cd = label ? `cd ${quote(label)} && ` : '';
  const found: FoundCheck[] = [];

  const scripts = packageScripts(folder);
  if (scripts) {
    const runner = jsRunner(folder, root);
    const run = (script: string) =>
      runner === 'npm'
        ? script === 'test'
          ? 'npm test --silent'
          : `npm run ${script} --silent`
        : `corepack ${runner} run ${script}`;
    // A package's own dependencies, when it keeps them apart from the root's.
    const install = label
      ? `([ -d node_modules ] || [ -d ../node_modules ] || [ -d ../../node_modules ] || ${
          runner === 'npm'
            ? // From the lock when there is one: `npm install` rewrites a
              // tracked package-lock.json after the agent's last commit, and
              // the build then fails to publish as "left uncommitted".
              at('package-lock.json')
              ? 'npm ci --include=dev --no-audit --no-fund'
              : 'npm install --include=dev --no-audit --no-fund'
            : `corepack ${runner} install`
          // An install that fails is not a failing test: exit 125 says so
          // (verify.ts), so the agent is not sent to "fix" the machine.
        } || exit ${INSTALL_FAILED}) && `
      : '';
    if (scripts.test && !/no test specified/.test(scripts.test) && !rewritesFiles(scripts.test)) {
      found.push({
        id: id('test'),
        kind: 'test',
        name: `${runner} test${where}`,
        command: `${cd}${install}${run('test')}`,
      });
    } else if (monorepoRoot) {
      // A root that only fans out: run every package's tests through its tool.
      const fanOut = at('turbo.json')
        ? 'npx --no-install turbo run test'
        : runner === 'pnpm'
          ? 'corepack pnpm -r --if-present run test'
          : runner === 'yarn'
            ? 'corepack yarn workspaces foreach -A run test'
            : 'npm test --workspaces --if-present --silent';
      // The changed packages and their dependents only: what a story's work
      // can have broken. The whole suite still runs once, at the end.
      const scoped = at('turbo.json')
        ? `npx --no-install turbo run test --filter='...[{since}]'`
        : runner === 'pnpm'
          ? `corepack pnpm -r --filter '...[{since}]' --if-present run test`
          : null;
      found.push({
        id: id('test'),
        kind: 'test',
        name: `every package's tests${where}`,
        command: `${cd}${fanOut}`,
        ...(scoped ? { scoped: `${cd}${scoped}` } : {}),
      });
    }
    // A lint that fixes what it finds edits the checkout after the agent's
    // last commit, and the work then fails to publish as "left uncommitted".
    // A check reads the code; it does not change it.
    if (scripts.lint && !rewritesFiles(scripts.lint)) {
      found.push({
        id: id('lint'),
        kind: 'lint',
        name: `${runner} run lint${where}`,
        command: `${cd}${install}${run('lint')}`,
        optional: true,
      });
    }
    // A page check in a real browser (Chromium is at $CHROMIUM_PATH in the
    // worker image). Named apart from `test` because it is slower and needs
    // the browser; a team opts in by adding the script. Not optional: a page
    // that breaks its layout fails the build like a failing test. A script
    // that cannot find a browser should exit 127, which reads as "could not
    // run" rather than as a pass.
    const layout = scripts['test:layout'];
    if (layout && !rewritesFiles(layout)) {
      found.push({
        id: id('layout'),
        kind: 'test',
        name: `${runner} run test:layout${where}`,
        command: `${cd}${install}${run('test:layout')}`,
      });
    }
    if (scripts.evals && !rewritesFiles(scripts.evals)) {
      found.push({
        id: id('evals'),
        kind: 'test',
        name: `${runner} run evals${where}`,
        command: `${cd}${install}${run('evals')}`,
        optional: true,
        evals: true,
      });
    }
    return found;
  }

  if (at('pubspec.yaml')) {
    // Flutter, or plain Dart, runs in its own image as Go and Rust do. The
    // image runs as root, so what it writes (.dart_tool, build, generated
    // code) is handed back to whoever owns the folder, or the worker could not
    // clean the checkout afterwards. The check's own exit code is kept.
    const flutter = /^\s*sdk:\s*flutter\s*$/m.test(read(path.join(folder, 'pubspec.yaml')));
    const tool = flutter ? 'flutter' : 'dart';
    const version = pinned(folder, '.flutter-version', /^(\d+\.\d+\.\d+)/m) ?? 'stable';
    const image = flutter ? `ghcr.io/cirruslabs/flutter:${version}` : `dart:stable`;
    const run = (step: string) =>
      inImage(
        image,
        folder,
        `export PUB_CACHE=/var/pub-cache; ${tool} pub get >/dev/null && ${step}; ` +
          'code=$?; chown -R "$(stat -c %u:%g .)" . 2>/dev/null; exit $code',
        { '/var/pub-cache': 'pub' }
      );
    if (at('test')) {
      found.push({
        id: id('test'),
        kind: 'test',
        name: `${tool} test${where}`,
        command: run(`${tool} test`),
        needsEngine: true,
      });
    }
    found.push({
      id: id('lint'),
      kind: 'lint',
      name: `${tool} analyze${where}`,
      command: run(`${tool} analyze`),
      needsEngine: true,
    });
    return found;
  }
  if (at('go.mod')) {
    const version = pinned(folder, 'go.mod', /^go (\d+\.\d+)/m) ?? '1';
    const image = `golang:${version}`;
    found.push({
      id: id('test'),
      kind: 'test',
      name: `go test${where}`,
      command: inImage(image, folder, 'go test ./...', { '/go/pkg/mod': 'go' }),
      needsEngine: true,
    });
    found.push({
      id: id('lint'),
      kind: 'lint',
      name: `go vet${where}`,
      command: inImage(image, folder, 'go vet ./...', { '/go/pkg/mod': 'go' }),
      optional: true,
      needsEngine: true,
    });
    return found;
  }
  if (at('Cargo.toml')) {
    const version =
      pinned(folder, 'rust-toolchain.toml', /channel\s*=\s*"(\d+\.\d+(?:\.\d+)?)"/) ?? '1';
    found.push({
      id: id('test'),
      kind: 'test',
      name: `cargo test${where}`,
      command: inImage(`rust:${version}`, folder, 'cargo test --quiet', {
        '/usr/local/cargo/registry': 'cargo',
      }),
      needsEngine: true,
    });
    return found;
  }
  if (at('pyproject.toml') || at('setup.py') || at('requirements.txt') || at('setup.cfg')) {
    if (!hasPythonTests(folder)) return found;
    const version =
      pinned(folder, '.python-version', /^(\d+\.\d+)/m) ??
      pinned(folder, 'pyproject.toml', /requires-python\s*=\s*"[^"\d]*(\d+\.\d+)/) ??
      '3.12';
    const install = [
      ...[
        'requirements.txt',
        'requirements-dev.txt',
        'requirements-test.txt',
        'dev-requirements.txt',
      ]
        .filter((f) => at(f))
        .map((f) => `pip install -q -r ${f}`),
      ...(at('pyproject.toml') || at('setup.py')
        ? ["(pip install -q -e '.[test]' || pip install -q -e '.[dev]' || pip install -q -e .)"]
        : []),
      'pip install -q pytest',
    ].join(' && ');
    found.push({
      id: id('test'),
      kind: 'test',
      name: `pytest${where}`,
      command: inImage(`python:${version}-slim`, folder, `${install} && python -m pytest -q`, {
        '/root/.cache/pip': 'pip',
      }),
      needsEngine: true,
    });
    return found;
  }
  if (at('pom.xml')) {
    found.push({
      id: id('test'),
      kind: 'test',
      name: `mvn test${where}`,
      command: inImage('maven:3-eclipse-temurin-21', folder, 'mvn -q -B test', {
        '/root/.m2': 'maven',
      }),
      needsEngine: true,
    });
    return found;
  }
  if (at('build.gradle') || at('build.gradle.kts')) {
    const gradle = at('gradlew') ? './gradlew' : 'gradle';
    found.push({
      id: id('test'),
      kind: 'test',
      name: `gradle test${where}`,
      command: inImage('gradle:8-jdk21', folder, `${gradle} test --no-daemon -q`, {
        '/home/gradle/.gradle': 'gradle',
      }),
      needsEngine: true,
    });
    return found;
  }
  if (at('Gemfile')) {
    const version = pinned(folder, '.ruby-version', /^(\d+\.\d+)/m) ?? '3.3';
    const tests = at('spec') ? 'bundle exec rspec' : 'bundle exec rake test';
    found.push({
      id: id('test'),
      kind: 'test',
      name: `${tests.replace('bundle exec ', '')}${where}`,
      command: inImage(`ruby:${version}`, folder, `bundle install --quiet && ${tests}`, {
        '/usr/local/bundle': 'bundle',
      }),
      needsEngine: true,
    });
    return found;
  }
  return found;
}

/*
 * Installs include devDependencies whatever NODE_ENV says: the image runs
 * with NODE_ENV=production, which made `npm ci` leave out jest, and every
 * backend check came back "not found".
 */

/** A check's exit code when its part's dependencies would not install. */
export const INSTALL_FAILED = 125;

/** A script that writes to the files it checks: `eslint --fix`, `prettier --write`. */
export function rewritesFiles(script: string): boolean {
  return /(^|\s)(--fix|--write|-w)(?=\s|=|$)/.test(script);
}

/** Where a monorepo keeps its parts, and the usual names of a part kept at the top. */
const PART_PARENTS = ['apps', 'packages', 'services', 'libs'];
const PART_NAMES = [
  'backend',
  'frontend',
  'api',
  'server',
  'web',
  'client',
  'app',
  'mobile',
  'worker',
];
const SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'vendor',
  '.venv',
  'venv',
  'target',
]);

function partsOf(root: string): string[] {
  const parts: string[] = [];
  const dirs = (dir: string) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !SKIP.has(d.name) && !d.name.startsWith('.'))
        .map((d) => d.name);
    } catch {
      return [];
    }
  };
  for (const parent of PART_PARENTS) {
    for (const name of dirs(path.join(root, parent))) parts.push(`${parent}/${name}`);
  }
  // A known part name, or any top-level folder that is a package of its own:
  // mcp-server beside backend and frontend was never checked, and its tests
  // hung for want of its dependencies.
  for (const name of dirs(root)) {
    if (PART_NAMES.includes(name) || fs.existsSync(path.join(root, name, 'package.json'))) {
      parts.push(name);
    }
  }
  return parts.sort();
}

function isMonorepoRoot(root: string): boolean {
  const pkg = read(path.join(root, 'package.json'));
  return (
    /"workspaces"\s*:/.test(pkg) ||
    ['pnpm-workspace.yaml', 'turbo.json', 'nx.json', 'lerna.json'].some((f) =>
      fs.existsSync(path.join(root, f))
    )
  );
}

/**
 * Every check this repository has, at its root and in its parts.
 *
 * A JavaScript monorepo with a root test script is run from the root alone,
 * as its developers run it; one without is run through its workspace tool.
 * Parts in another ecosystem — a Python API beside a web app — are found as
 * well, whatever the root is.
 */
export function discoverChecks(root: string): FoundCheck[] {
  const monorepo = isMonorepoRoot(root);
  const atRoot = checksIn(root, root, '', monorepo);
  const rootCoversJs = monorepo && atRoot.some((c) => c.kind === 'test' && !c.evals);
  const parts = partsOf(root).flatMap((part) => {
    const folder = path.join(root, part);
    const found = checksIn(folder, root, part, false).map((c) => ({ ...c, part }));
    // The root already runs every JavaScript package; do not run them twice.
    // Its test script does not run a part's evals, though, unless it has its own.
    return rootCoversJs && fs.existsSync(path.join(folder, 'package.json'))
      ? found.filter((c) => c.evals && !atRoot.some((r) => r.evals))
      : found;
  });
  return [...atRoot, ...parts];
}

/**
 * The installs that give each JavaScript part of a repository its own
 * dependencies, for the parts that keep them apart from the root's and have
 * none yet. Run when the checkout is prepared, so the agent's own test runs
 * find them too; the checks would otherwise install them only afterwards.
 */
export function partInstalls(root: string): Array<{ part: string; command: string }> {
  const out: Array<{ part: string; command: string }> = [];
  for (const part of partsOf(root)) {
    const folder = path.join(root, part);
    if (!fs.existsSync(path.join(folder, 'package.json'))) continue;
    if (fs.existsSync(path.join(folder, 'node_modules'))) continue;
    const runner = jsRunner(folder, root);
    const command =
      runner === 'npm'
        ? fs.existsSync(path.join(folder, 'package-lock.json'))
          ? 'npm ci --include=dev --no-audit --no-fund'
          : 'npm install --include=dev --no-audit --no-fund'
        : `corepack ${runner} install`;
    out.push({ part, command });
  }
  return out;
}
