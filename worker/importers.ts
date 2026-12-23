import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The test files in a checkout that import one of the given files.
 *
 * A repository's `npm test` is often a fixed list, and the tests that would
 * catch a change are not on it (FEA-F-257: the layout test that broke ran in
 * no check at all). So once a feature is built file by file, the tests that
 * import what changed are run as well, wherever they are.
 *
 * Static and approximate on purpose: relative imports only, resolved the way
 * bundlers usually do. A test it misses is still covered by the full suite;
 * a test it finds wrongly costs one extra run.
 */

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.dart_tool', 'vendor']);
const TEST_FILE = /(\.(test|spec)\.[cm]?[jt]sx?$)|(^|\/)(tests?|__tests__)\/.+\.[cm]?[jt]sx?$/;
const SPECIFIER =
  /(?:import\s[^'"]*?from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;
const EXTENSIONS = [
  '',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.vue',
  '/index.js',
  '/index.ts',
];
const MAX_FILES = 20_000;

export function testFilesIn(tree: string): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(tree, dir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++seen > MAX_FILES) return;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name) && !entry.name.startsWith('.')) walk(rel);
      } else if (TEST_FILE.test(rel)) out.push(rel);
    }
  };
  walk('');
  return out.sort();
}

/** Test files (from the repository root) importing any of `changed`. */
export function importingTests(tree: string, changed: string[]): string[] {
  const targets = new Set(changed);
  const hits: string[] = [];
  for (const test of testFilesIn(tree)) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(tree, test), 'utf8');
    } catch {
      continue;
    }
    const dir = path.posix.dirname(test);
    for (const match of text.matchAll(SPECIFIER)) {
      const spec = match[1]!;
      if (!spec.startsWith('.')) continue;
      const base = path.posix.normalize(path.posix.join(dir, spec));
      if (EXTENSIONS.some((ext) => targets.has(`${base}${ext}`))) {
        hits.push(test);
        break;
      }
    }
  }
  return hits;
}
