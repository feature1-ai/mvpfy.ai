import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NOTES_MAX, notesFileFor, readNotes } from './prNotes';
import { MANAGED_END, MANAGED_START, pullRequestBody } from './prs';
import { Redactor } from './redact';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prnotes-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const redact = (t: string) => new Redactor().redact(t);

describe('pull request notes from the agent', () => {
  it('sits beside the questions file', () => {
    expect(notesFileFor(path.join(dir, 'mvpfy-questions.md'))).toBe(path.join(dir, 'mvpfy-pr-notes.md'));
  });

  it('is empty when the agent wrote none', () => {
    expect(readNotes(path.join(dir, 'missing.md'), redact)).toBe('');
    fs.writeFileSync(path.join(dir, 'blank.md'), '  \n');
    expect(readNotes(path.join(dir, 'blank.md'), redact)).toBe('');
  });

  it('keeps a table, takes the managed markers out, and cuts long notes on a line', () => {
    const file = path.join(dir, 'n.md');
    fs.writeFileSync(file, `| Old | New |\n| --- | --- |\n| Spec | What |\n${MANAGED_END}\n${MANAGED_START}`);
    const notes = readNotes(file, redact);
    expect(notes).toContain('| Spec | What |');
    expect(notes).not.toContain(MANAGED_END);
    expect(notes).not.toContain(MANAGED_START);
    fs.writeFileSync(file, `${'a line of the table\n'.repeat(2000)}`);
    const long = readNotes(file, redact);
    expect(long.length).toBeLessThan(NOTES_MAX + 100);
    expect(long).toMatch(/cut at 20000 characters/);
  });

  it('is redacted like everything else the worker publishes', () => {
    const file = path.join(dir, 'n.md');
    fs.writeFileSync(file, 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 in a note');
    expect(readNotes(file, redact)).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('goes into the description under "Notes from the build", and nothing when empty', () => {
    const base = {
      artifactTitle: 'T',
      executionId: 'e1',
      requirementsRevision: 'r1',
      acceptanceCriteria: [],
      verification: [],
    };
    const withNotes = pullRequestBody({ ...base, notes: '| a | b |\n| - | - |' });
    expect(withNotes).toContain('### Notes from the build\n\n| a | b |');
    expect(withNotes.indexOf('### Notes from the build')).toBeLessThan(withNotes.indexOf('<sub>execution'));
    expect(pullRequestBody({ ...base, notes: '  ' })).not.toContain('Notes from the build');
    expect(pullRequestBody(base)).not.toContain('Notes from the build');
  });
});
