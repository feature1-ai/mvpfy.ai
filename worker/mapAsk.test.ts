import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { askPrompt, checkedAnswer, laneOf } from './mapAsk';

describe('asking how something works', () => {
  it('keeps a step as read only when its line is really there', () => {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-'));
    fs.mkdirSync(path.join(checkout, 'backend', 'routes'), { recursive: true });
    fs.writeFileSync(path.join(checkout, 'backend', 'routes', 'workflows.js'), 'a\nb\nc\n');
    const answer = checkedAnswer(
      {
        summary: { product: 'It counts them.', engineering: 'decorate()' },
        steps: [
          {
            title: 'Count',
            product: 'p',
            engineering: 'e',
            file: 'backend/routes/workflows.js',
            line: 2,
            kind: 'read',
          },
          {
            title: 'Read',
            product: 'p',
            engineering: 'e',
            file: 'backend/db/sql.js',
            line: 9,
            kind: 'read',
            table: 'mvpfy_workflow_state',
          },
          {
            title: 'Far',
            product: 'p',
            engineering: 'e',
            file: 'backend/routes/workflows.js',
            line: 99,
            kind: 'read',
          },
          {
            title: 'Out',
            product: 'p',
            engineering: 'e',
            file: '../../etc/passwd',
            line: 1,
            kind: 'read',
          },
          {
            title: 'Guess',
            product: 'p',
            engineering: 'e',
            file: 'backend/routes/workflows.js',
            line: 1,
            kind: 'inferred',
            evidence: 'named so',
          },
          { product: 'no title' },
        ],
      },
      'How?',
      checkout,
      { backend: 'abc' }
    );
    expect(answer?.steps.map((s) => [s.title, s.kind, s.lane])).toEqual([
      ['Count', 'read', 'backend/routes'],
      ['Read', 'inferred', 'Database'],
      ['Far', 'inferred', 'backend/routes'],
      ['Out', 'inferred', 'Unknown'],
      ['Guess', 'inferred', 'backend/routes'],
    ]);
    expect(answer?.steps[1]?.evidence).toBe('backend/db/sql.js is not in the checkout.');
    expect(answer?.steps[2]?.evidence).toBe('backend/routes/workflows.js has no line 99.');
    expect(answer?.steps[4]?.evidence).toBe('named so');
    expect(checkedAnswer({ steps: [] }, 'q', checkout, {})).toBeNull();
  });

  it('names the lanes by part of the product', () => {
    expect(laneOf({ file: 'mcp-server/user-story.js' })).toBe('mcp-server');
    expect(laneOf({ file: 'server.js' })).toBe('.');
    expect(laneOf({ file: 'x', table: 't' })).toBe('Database');
  });

  it('asks for steps with citations, and tells the agent what the map knows', () => {
    const prompt = askPrompt(
      'How are criteria counted?',
      null,
      ['backend', 'mcp-server'],
      '/tmp/a.json'
    );
    expect(prompt).toContain('The question: How are criteria counted?');
    expect(prompt).toContain('backend, mcp-server');
    expect(prompt).toContain('/tmp/a.json');
    expect(prompt).toContain('"inferred"');
  });
});
