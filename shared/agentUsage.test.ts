import { describe, expect, it } from 'vitest';
import { usageFromOutput, usageLine } from './agentUsage';

describe('reading what an agent run spent', () => {
  it("takes Claude Code's result event, cache apart from input", () => {
    const out = [
      '{"type":"system","subtype":"init","model":"claude-opus-5-5"}',
      '{"type":"assistant","message":{"usage":{"input_tokens":5,"output_tokens":9}}}',
      '{"type":"result","usage":{"input_tokens":1200,"cache_read_input_tokens":90000,"cache_creation_input_tokens":4000,"output_tokens":3100},"modelUsage":{"claude-opus-5-5":{}}}',
    ].join('\n');
    expect(usageFromOutput('claude', out)).toEqual({
      input: 1200,
      cacheRead: 90000,
      cacheWrite: 4000,
      output: 3100,
      model: 'claude-opus-5-5',
    });
  });

  it("adds Codex's turns and takes the cached part out of input", () => {
    const out = [
      '{"type":"thread.started","thread_id":"t1"}',
      '{"type":"turn.completed","usage":{"input_tokens":50000,"cached_input_tokens":42000,"output_tokens":1500}}',
      'not json',
      '{"type":"turn.completed","usage":{"input_tokens":10000,"cached_input_tokens":9000,"output_tokens":500}}',
    ].join('\n');
    expect(usageFromOutput('codex', out)).toEqual({
      input: 9000,
      cacheRead: 51000,
      cacheWrite: 0,
      output: 2000,
    });
  });

  it('says nothing when the run reported nothing', () => {
    expect(usageFromOutput('codex', 'plain text\n{"type":"item.completed"}')).toBeNull();
    expect(usageFromOutput('claude', '')).toBeNull();
  });

  it('writes one line the cloud reads', () => {
    expect(
      usageLine('FEA-US-1 · build', 'codex', 'gpt-5', { input: 1, cacheRead: 2, cacheWrite: 0, output: 3 })
    ).toBe(
      'USAGE {"step":"FEA-US-1 · build","agent":"codex","model":"gpt-5","input":1,"cacheRead":2,"cacheWrite":0,"output":3}'
    );
  });
});
