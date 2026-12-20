import { describe, expect, it } from 'vitest';
import { RAW_CHAR_LIMIT, rawForReport, readEvalsOutput, scoreLine } from './evals';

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
