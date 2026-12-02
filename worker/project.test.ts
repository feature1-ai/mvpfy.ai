import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Project, ProjectStore } from './project';

/** Runs once after the next write, as another worker's save would. */
const between = vi.hoisted(() => ({ next: null as null | (() => void) }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const writeFileSync = ((...args: Parameters<typeof actual.writeFileSync>) => {
    actual.writeFileSync(...args);
    const then = between.next;
    between.next = null;
    then?.();
  }) as typeof actual.writeFileSync;
  return { ...actual, default: { ...actual, writeFileSync }, writeFileSync };
});

const project = (name: string) => ({ name, repositories: [] }) as unknown as Project;

describe('saving the project while another worker saves it too', () => {
  it('does not fail when a second save lands between this one’s write and its rename', () => {
    // Builds running at once are workers in containers of their own, and in
    // each the worker is often the same pid. The temporary file was named by
    // pid alone, so the other worker's save took this one's file away before
    // it was renamed: "ENOENT: rename project.feature1.json.8.tmp".
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mvpfy-project-'));
    const mine = new ProjectStore(root);
    const theirs = new ProjectStore(root);
    between.next = () => theirs.save(project('theirs'));

    expect(() => mine.save(project('mine'))).not.toThrow();
    expect(JSON.parse(fs.readFileSync(mine.file, 'utf8')).name).toBe('mine');
    expect(fs.readdirSync(root).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
