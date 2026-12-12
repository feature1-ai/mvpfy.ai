import { describe, expect, it } from 'vitest';
import { usageLimitIn, usageLimitMessage } from './usageLimit';

const TAIL =
  '{"five_hour":{"utilization":0.2,"resetsAt":1797000000,"status":"allowed"},' +
  '"seven_day":{"utilization":1,"resetsAt":1797076800,"status":"rejected","surpassedThreshold":1}}},"uuid":"x"}';

describe('an agent stopped by its usage limit', () => {
  it('is recognised, with the reset time of the limit that refused it', () => {
    expect(usageLimitIn(TAIL)).toEqual({ resetsAt: new Date(1797076800 * 1000) });
  });

  it('is not seen in an ordinary failure, or in limits that are all allowed', () => {
    expect(usageLimitIn('Error: Cannot find module x')).toBeNull();
    expect(usageLimitIn('{"seven_day":{"resetsAt":1797076800,"status":"allowed"}}')).toBeNull();
  });

  it('takes the last refusal when the output holds more than one', () => {
    const earlier = '{"five_hour":{"resetsAt":1797000000,"status":"rejected"}} ... ';
    expect(usageLimitIn(earlier + TAIL)).toEqual({ resetsAt: new Date(1797076800 * 1000) });
  });

  it('is found further back when a long last message follows it', () => {
    // The worker's tail is the last 4,000 characters; the wider output is searched too.
    const output = TAIL + 'x'.repeat(6000);
    expect(usageLimitIn(output.slice(-4000))).toBeNull();
    expect(usageLimitIn(output.slice(-200_000))).toEqual({ resetsAt: new Date(1797076800 * 1000) });
  });

  it('says so in words a person can act on', () => {
    const message = usageLimitMessage({ resetsAt: new Date(1797076800 * 1000) }, 'FEA-US-571 — Act');
    expect(message).toContain('reached its usage limit while building FEA-US-571 — Act');
    expect(message).toContain('It resets at 2026-12-12 12:00 UTC.');
    expect(usageLimitMessage({ resetsAt: null }, 'X')).not.toContain('resets');
  });
});
