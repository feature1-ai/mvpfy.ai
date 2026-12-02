import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { reusingDependencies } from './dependencyReuse';

/** A stand-in for `npm ci`: counts its runs and leaves a package behind. */
const INSTALL =
  'echo run >> ../installs.log && mkdir -p node_modules/left-pad && echo v1 > node_modules/left-pad/index.js && echo \'{"a":1}\' > node_modules/.package-lock.json';

function checkout(base: string, name: string, lock: string): string {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app"}');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), lock);
  return dir;
}

function install(dir: string, cache: string, command = INSTALL, keep?: number): string {
  return execFileSync('sh', ['-c', reusingDependencies(command, keep)], {
    cwd: dir,
    env: { ...process.env, MVPFY_DEPENDENCY_CACHE: cache },
    encoding: 'utf8',
  });
}

describe('installed dependencies kept between builds', { timeout: 30_000 }, () => {
  it('installs once for a lock file, and reuses it for the next checkout', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-'));
    const cache = path.join(base, 'cache');
    const first = checkout(base, 'one', '{"lock":1}');
    install(first, cache);
    const second = checkout(base, 'two', '{"lock":1}');
    expect(install(second, cache)).toMatch(/reused/);
    expect(fs.readFileSync(path.join(base, 'installs.log'), 'utf8').trim().split('\n')).toHaveLength(1);
    expect(fs.readFileSync(path.join(second, 'node_modules/left-pad/index.js'), 'utf8')).toBe('v1\n');

    // npm's own record is rewritten in place; doing so must not reach what is kept.
    fs.writeFileSync(path.join(second, 'node_modules/.package-lock.json'), 'changed');
    const third = checkout(base, 'three', '{"lock":1}');
    install(third, cache);
    expect(fs.readFileSync(path.join(third, 'node_modules/.package-lock.json'), 'utf8')).toBe('{"a":1}\n');
  });

  it('installs again when the lock file changed, and keeps only the latest few', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-'));
    const cache = path.join(base, 'cache');
    for (const n of [1, 2, 3]) install(checkout(base, `c${n}`, `{"lock":${n}}`), cache, INSTALL, 2);
    expect(fs.readFileSync(path.join(base, 'installs.log'), 'utf8').trim().split('\n')).toHaveLength(3);
    expect(fs.readdirSync(cache)).toHaveLength(2);
  });

  it('fails as the install does, and keeps nothing from it', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-'));
    const cache = path.join(base, 'cache');
    const dir = checkout(base, 'bad', '{"lock":1}');
    expect(() => install(dir, cache, 'mkdir -p node_modules/half && exit 7')).toThrow();
    expect(fs.existsSync(cache) ? fs.readdirSync(cache) : []).toEqual([]);
  });

  it('installs as before with no lock file to key on', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-'));
    const dir = checkout(base, 'nolock', '');
    fs.rmSync(path.join(dir, 'package-lock.json'));
    install(dir, path.join(base, 'cache'));
    expect(fs.existsSync(path.join(base, 'cache'))).toBe(false);
  });
});
