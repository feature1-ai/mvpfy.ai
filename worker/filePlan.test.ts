import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Snapshot } from '../shared/runner/contract';
import {
  mergeFilePlans,
  neighbourCode,
  readContracts,
  readStoryChanges,
  safePath,
  testCommand,
} from './filePlan';
import { importingTests } from './importers';

const repos = [
  { id: 'r-web', name: 'web' },
  { id: 'r-api', name: 'api' },
];
const story = (code: string): Snapshot => ({
  type: 'story',
  id: `id-${code}`,
  code,
  title: `Title ${code}`,
  acceptanceCriteria: [
    { id: `ac-${code}-1`, description: `First of ${code}` },
    { id: `ac-${code}-2`, description: `Second of ${code}` },
  ],
  digest: code,
});
const test = (file: string) => ({
  file,
  dir: 'frontend',
  runner: 'node --test',
  asserts: 'it works',
});
const change = (over: Record<string, unknown>) => ({
  repository: 'web',
  file: 'frontend/src/a.js',
  kind: 'modify_function',
  symbol: 'a',
  summary: 'Do the thing.',
  criterion: 'ac-S-1-1',
  ...over,
});

function planned(code: string, changes: Array<Record<string, unknown>>) {
  const read = readStoryChanges({ changes }, story(code), repos);
  if (!read.ok) throw new Error(read.note);
  return { story: code, changes: read.changes };
}

describe('reading a story’s file plan', () => {
  it('keeps what holds and resolves the repository by name and the criterion by id', () => {
    const read = readStoryChanges(
      {
        changes: [
          change({
            criterion: 'ac-S-1-2',
            provides: [{ name: 'OsEmpty', signature: 'props: { label }' }],
            needs: ['--os-ink', '--os-ink'],
            neighbours: [{ file: 'frontend/src/b.js', lines: [3, 9] }, 'frontend/src/c.js'],
            test: test('frontend/tests/a.test.mjs'),
          }),
        ],
      },
      story('S-1'),
      repos
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const [c] = read.changes;
    expect(c!.repository).toBe('r-web');
    expect(c!.criterion).toEqual({ id: 'ac-S-1-2', text: 'Second of S-1' });
    expect(c!.needs).toEqual(['--os-ink']);
    expect(c!.neighbours).toEqual([
      { file: 'frontend/src/b.js', lines: [3, 9] },
      { file: 'frontend/src/c.js' },
    ]);
  });

  it.each([
    ['a path out of the checkout', change({ file: '../etc/passwd' })],
    ['an absolute path', change({ file: '/etc/passwd' })],
    ['a repository it does not have', change({ repository: 'billing' })],
    ['an unknown kind', change({ kind: 'rewrite_everything' })],
    [
      'a test runner of its own',
      change({ test: { ...test('frontend/t.mjs'), runner: 'rm -rf /' } }),
    ],
    ['a test outside its folder', change({ test: { ...test('backend/t.mjs') } })],
  ])('refuses %s', (_why, bad) => {
    expect(readStoryChanges({ changes: [bad] }, story('S-1'), repos).ok).toBe(false);
  });

  it('refuses a story with nothing planned', () => {
    expect(readStoryChanges({ changes: [] }, story('S-1'), repos)).toEqual({
      ok: false,
      note: 'S-1: the agent planned no change.',
    });
    expect(readStoryChanges(null, story('S-1'), repos).ok).toBe(false);
  });

  it('builds the test command from checked parts only', () => {
    expect(
      testCommand({
        file: 'frontend/tests/a.test.mjs',
        dir: 'frontend',
        runner: 'node --test',
        asserts: '',
      })
    ).toBe("cd 'frontend' && node --test 'tests/a.test.mjs'");
    expect(safePath("a/b'; rm -rf /")).toBeNull();
    expect(safePath('./src/x.ts')).toBe('src/x.ts');
    expect(safePath('node_modules/x/index.js')).toBeNull();
  });

  it('keeps the first of two contracts with one name, and drops unusable ones', () => {
    const contracts = readContracts(
      {
        contracts: [
          {
            name: 'OsEmpty',
            file: 'frontend/src/OsEmpty.vue',
            repository: 'web',
            stories: ['S-1', 'X-9'],
          },
          { name: 'OsEmpty', file: 'frontend/src/Other.vue', repository: 'web' },
          { name: 'Bad', file: '../x' },
        ],
      },
      repos,
      [story('S-1')]
    );
    expect(contracts).toEqual([
      expect.objectContaining({
        name: 'OsEmpty',
        file: 'frontend/src/OsEmpty.vue',
        stories: ['S-1'],
      }),
    ]);
  });
});

describe('merging the stories into a queue per file', () => {
  it('orders a file’s changes by story, and waits on the change that provides a need', () => {
    const merged = mergeFilePlans(
      [],
      [
        planned('S-1', [
          change({ file: 'frontend/src/list.vue', needs: ['OsEmpty'] }),
          change({ file: 'frontend/src/os.css', symbol: '.btn-primary' }),
        ]),
        planned('S-2', [
          change({
            file: 'frontend/src/OsEmpty.vue',
            kind: 'new_file',
            symbol: '',
            provides: ['OsEmpty'],
          }),
          change({ file: 'frontend/src/os.css', symbol: '.os-empty' }),
        ]),
      ]
    );
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    const { plan } = merged;
    expect(plan.changes.find((c) => c.id === 'S-1#1')!.waitsFor).toEqual(['S-2#1']);
    expect(plan.files.find((f) => f.file === 'frontend/src/os.css')!.changes).toEqual([
      'S-1#2',
      'S-2#2',
    ]);
    // Every wait comes before what waits on it.
    const at = (id: string) => plan.order.indexOf(id);
    expect(at('S-2#1')).toBeLessThan(at('S-1#1'));
    expect(at('S-1#2')).toBeLessThan(at('S-2#2'));
  });

  it('gives a shared name one owner: the file its contract names', () => {
    const merged = mergeFilePlans(
      [
        {
          name: 'OsEmpty',
          signature: '',
          repository: 'r-web',
          file: 'frontend/src/OsEmpty.vue',
          purpose: '',
          stories: [],
        },
      ],
      [
        planned('S-1', [
          change({ file: 'frontend/src/list.vue', kind: 'add_function', provides: ['OsEmpty'] }),
        ]),
        planned('S-2', [
          change({ file: 'frontend/src/OsEmpty.vue', kind: 'new_file', provides: ['OsEmpty'] }),
        ]),
      ]
    );
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    const own = merged.plan.changes.find((c) => c.id === 'S-1#1')!;
    expect(own.provides).toEqual([]);
    expect(own.needs).toEqual(['OsEmpty']);
    expect(own.waitsFor).toEqual(['S-2#1']);
    expect(
      merged.plan.notes.some((n) => /S-1#1 uses OsEmpty from frontend\/src\/OsEmpty.vue/.test(n))
    ).toBe(true);
  });

  it('marks a later change to something an earlier one adds as extending it', () => {
    const merged = mergeFilePlans(
      [],
      [
        planned('S-1', [
          change({ file: 'frontend/src/bulk.js', kind: 'new_file', symbol: 'useBulk' }),
        ]),
        planned('S-2', [
          change({ file: 'frontend/src/bulk.js', kind: 'new_file', symbol: 'other' }),
          change({ file: 'frontend/src/bulk.js', kind: 'modify_function', symbol: 'useBulk' }),
        ]),
      ]
    );
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.plan.changes.map((c) => c.kind)).toEqual([
      'new_file',
      'extend_change',
      'extend_change',
    ]);
  });

  it('makes an existing test a change of its own, after the change that breaks it', () => {
    const merged = mergeFilePlans(
      [],
      [
        planned('S-1', [
          change({
            file: 'frontend/src/a.js',
            test: test('frontend/tests/a.test.mjs'),
            updatesTests: [test('frontend/tests/copy.dom.test.mjs')],
          }),
        ]),
      ]
    );
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    const derived = merged.plan.changes.find((c) => c.id === 'S-1#1/t1')!;
    expect(derived.file).toBe('frontend/tests/copy.dom.test.mjs');
    expect(derived.waitsFor).toEqual(['S-1#1']);
    expect(merged.plan.order).toEqual(['S-1#1', 'S-1#1/t1']);
  });

  it('moves a change behind a later one in the same file that it needs', () => {
    const merged = mergeFilePlans(
      [],
      [
        planned('S-1', [change({ file: 'frontend/src/x.js', symbol: 'use', needs: ['helper'] })]),
        planned('S-2', [
          change({
            file: 'frontend/src/x.js',
            kind: 'add_function',
            symbol: 'helper',
            provides: ['helper'],
          }),
        ]),
      ]
    );
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;
    expect(merged.plan.files[0]!.changes).toEqual(['S-2#1', 'S-1#1']);
  });

  it('refuses changes that wait on each other', () => {
    const merged = mergeFilePlans(
      [],
      [
        planned('S-1', [change({ file: 'frontend/src/a.js', provides: ['A'], needs: ['B'] })]),
        planned('S-2', [change({ file: 'frontend/src/b.js', provides: ['B'], needs: ['A'] })]),
      ]
    );
    expect(merged.ok).toBe(false);
  });
});

describe('the code around a change, and the tests that import it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-fileplan-'));
  fs.mkdirSync(path.join(dir, 'src/os'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src/os/list.js'),
    Array.from({ length: 100 }, (_, i) =>
      i === 49 ? 'export function rows() {' : `// ${i + 1}`
    ).join('\n')
  );
  fs.writeFileSync(
    path.join(dir, 'tests/list.test.mjs'),
    "import { rows } from '../src/os/list.js';\n"
  );
  fs.writeFileSync(path.join(dir, 'tests/other.test.mjs'), "import x from '../src/other';\n");
  fs.writeFileSync(path.join(dir, 'src/os/list.spec.ts'), "const l = require('./list');\n");

  it('reads named lines, or the lines around a symbol', () => {
    expect(neighbourCode(dir, [{ file: 'src/os/list.js', lines: [2, 3] }])).toBe(
      '--- src/os/list.js:2-3\n// 2\n// 3'
    );
    const around = neighbourCode(dir, [{ file: 'src/os/list.js', symbol: 'rows' }]);
    expect(around.split('\n')[0]).toBe('--- src/os/list.js:45-100 (rows)');
    expect(neighbourCode(dir, [{ file: 'missing.js' }])).toBe('');
  });

  it('finds the tests importing a changed file, however the import is written', () => {
    expect(importingTests(dir, ['src/os/list.js'])).toEqual([
      'src/os/list.spec.ts',
      'tests/list.test.mjs',
    ]);
  });
});
