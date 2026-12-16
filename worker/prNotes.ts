import * as fs from 'node:fs';
import * as path from 'node:path';
import { MANAGED_END, MANAGED_START } from './prs';

/**
 * Notes the agent writes for the pull request description.
 *
 * The description between the managed markers is the worker's and is
 * rewritten on every build, so text an agent tried to put there never
 * survived — and criteria often ask for exactly that: a table of what moved
 * where, before-and-after counts, a list of deleted tests. The agent writes
 * Markdown to this file instead; the worker places it in the description
 * under "Notes from the build", redacted and bounded.
 */

export const NOTES_MAX = 20_000;

/** The notes file sits beside the questions file, in the agent's own folder. */
export function notesFileFor(questionsFile: string): string {
  return path.join(path.dirname(questionsFile), 'mvpfy-pr-notes.md');
}

/**
 * The notes as they may appear in a description: '' when there is no file or
 * it is empty. The markers are taken out so notes can never end the worker's
 * section early, and the text is cut at NOTES_MAX on a line break.
 */
export function readNotes(file: string, redact: (text: string) => string): string {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
  let text = redact(raw.split(MANAGED_START).join('').split(MANAGED_END).join('')).trim();
  if (text.length > NOTES_MAX) {
    const cut = text.lastIndexOf('\n', NOTES_MAX);
    text = `${text.slice(0, cut > 0 ? cut : NOTES_MAX).trimEnd()}\n\n_…cut at ${NOTES_MAX} characters._`;
  }
  return text;
}
