import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RAW_CHAR_LIMIT,
  casesLine,
  placeCases,
  rawForReport,
  readEvalCases,
  readEvalsOutput,
  safeCasesPath,
  scoreLine,
} from './evals';

describe("reading an eval command's output as Feature1 reads it", () => {
  it('reads the last EVALS line and the FAILED lines after it', () => {
    const out = [
      'EVALS passed=1 total=2',
      'running…',
      'EVALS total=24 passed=21 bar=22 seed=4',
      'FAILED c7: asked for the order  number twice',
      'FAILED c13',
      'FAILED (failures=2)',
      'FAILED tests/x.py::test_a',
      'Done in 3.2s',
    ].join('\n');
    expect(readEvalsOutput(out)).toEqual({
      ok: true,
      passed: 21,
      total: 24,
      bar: 22,
      failed: [
        { id: 'c7', reason: 'asked for the order number twice' },
        { id: 'c13', reason: null },
      ],
    });
  });

  it('takes a run without a bar', () => {
    expect(readEvalsOutput('EVALS passed=3 total=3')).toMatchObject({ ok: true, bar: null });
  });

  it('says why it cannot read one', () => {
    expect(readEvalsOutput('')).toMatchObject({ ok: false });
    expect(readEvalsOutput('all good')).toEqual({ ok: false, reason: 'no line starts with EVALS' });
    expect(readEvalsOutput('EVALS passed=3')).toEqual({
      ok: false,
      reason: 'the EVALS line has no total=',
    });
    expect(readEvalsOutput('EVALS passed=3 total=x')).toMatchObject({ ok: false });
    expect(readEvalsOutput('EVALS passed=3 passed=4 total=5')).toMatchObject({ ok: false });
    expect(readEvalsOutput('EVALS 3/5')).toMatchObject({ ok: false });
  });

  it('sends from the last EVALS line on, never more than Feature1 takes', () => {
    expect(rawForReport('noise\nEVALS passed=1 total=2\nFAILED c2\n')).toBe(
      'EVALS passed=1 total=2\nFAILED c2'
    );
    const long = `EVALS passed=1 total=2\n${'x'.repeat(RAW_CHAR_LIMIT)}`;
    expect(rawForReport(long)).toHaveLength(RAW_CHAR_LIMIT);
    expect(rawForReport(long).startsWith('EVALS passed=1')).toBe(true);
  });

  it('says the score in one line', () => {
    expect(scoreLine({ passed: 21, total: 24, bar: 22, failed: [] })).toBe(
      '21 of 24 passed (bar 22)'
    );
    expect(scoreLine({ passed: 3, total: 3, bar: null, failed: [] })).toBe('3 of 3 passed');
  });
});

describe("Feature1's latest eval cases", () => {
  const answer = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      version: 5,
      storyVersion: 3,
      path: 'evals/support-agent/cases.jsonl',
      count: 2,
      bar: 2,
      jsonl: '{"id":"c1"}\n{"id":"c2"}',
      ...over,
    });

  it('reads get_eval_cases, ending the cases with a newline', () => {
    expect(readEvalCases(answer())).toEqual({
      ok: true,
      cases: {
        version: 5,
        storyVersion: 3,
        path: 'evals/support-agent/cases.jsonl',
        count: 2,
        jsonl: '{"id":"c1"}\n{"id":"c2"}\n',
      },
    });
    expect(readEvalCases(answer({ storyVersion: null, count: undefined }))).toMatchObject({
      ok: true,
      cases: { storyVersion: null, count: 2 },
    });
  });

  it('refuses an answer it cannot trust', () => {
    expect(readEvalCases('No Ready agent spec')).toMatchObject({ ok: false });
    expect(readEvalCases(answer({ version: 'v5' }))).toMatchObject({ ok: false });
    expect(readEvalCases(answer({ jsonl: '' }))).toMatchObject({ ok: false });
    for (const bad of [
      '../evals/x/cases.jsonl',
      '/evals/x/cases.jsonl',
      'evals/../cases.jsonl',
      'evals/x/../../cases.jsonl',
      'evals/./cases.jsonl',
      'evals/..',
      'evals/X/cases.jsonl',
      'evals/x/y/cases.jsonl',
      'evals/x/cases.json',
      'src/cases.jsonl',
    ]) {
      expect(safeCasesPath(bad), bad).toBeNull();
      expect(readEvalCases(answer({ path: bad })), bad).toMatchObject({ ok: false });
    }
    expect(safeCasesPath('evals/support-agent.v2/cases.jsonl')).toBe(
      'evals/support-agent.v2/cases.jsonl'
    );
  });

  it('says which version runs, and when it is newer than the build', () => {
    const cases = {
      version: 5,
      storyVersion: 3,
      path: 'evals/a/cases.jsonl',
      count: 24,
      jsonl: '',
    };
    expect(casesLine(cases)).toBe("running Feature1's cases v5 (24), newer than the build's v3");
    expect(casesLine({ ...cases, storyVersion: 5 })).toBe("running Feature1's cases v5 (24)");
    expect(casesLine({ ...cases, storyVersion: null })).toBe("running Feature1's cases v5 (24)");
  });

  it('writes the cases for the run and puts the repository back as it was', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-evals-'));
    try {
      const cases = {
        version: 5,
        storyVersion: 5,
        path: 'evals/a/cases.jsonl',
        count: 1,
        jsonl: 'new\n',
      };
      const file = path.join(dir, 'evals', 'a', 'cases.jsonl');
      let restore = placeCases(dir, cases);
      expect(fs.readFileSync(file, 'utf8')).toBe('new\n');
      restore();
      expect(fs.existsSync(path.join(dir, 'evals'))).toBe(false);

      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'old\n');
      restore = placeCases(dir, cases);
      expect(fs.readFileSync(file, 'utf8')).toBe('new\n');
      restore();
      expect(fs.readFileSync(file, 'utf8')).toBe('old\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to write through a symbolic link out of the repository', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-evals-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-outside-'));
    try {
      fs.symlinkSync(outside, path.join(dir, 'evals'));
      const cases = {
        version: 1,
        storyVersion: 1,
        path: 'evals/a/cases.jsonl',
        count: 1,
        jsonl: 'x\n',
      };
      expect(() => placeCases(dir, cases)).toThrow(/outside the repository/);
      expect(fs.readdirSync(outside)).toEqual([]);
      expect(() => placeCases(dir, { ...cases, path: '../a/cases.jsonl' })).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
