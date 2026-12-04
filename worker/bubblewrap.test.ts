import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bubblewrapArgs, bubblewrapModeFrom, confined, existing, isAgentRun } from './bubblewrap';

const confine = {
  root: '/var/lib/mvpfy',
  home: '/home/mvpfy',
  agentDirs: ['/var/lib/mvpfy-agent'],
};

describe('each command inside bubblewrap', () => {
  it('makes the system read-only and only the work, home and /tmp writable', () => {
    const args = bubblewrapArgs(confine, '/var/lib/mvpfy/executions/x', false).join(' ');
    expect(args).toContain('--ro-bind / /');
    expect(args).toContain('--bind /var/lib/mvpfy /var/lib/mvpfy');
    expect(args).toContain('--bind /home/mvpfy /home/mvpfy');
    expect(args).toContain('--tmpfs /tmp');
    expect(args).toContain('--unshare-pid');
    // Under gVisor bubblewrap cannot make a network: the container's is used.
    expect(args).toContain('--share-net');
    expect(args).toContain('--chdir /var/lib/mvpfy/executions/x');
  });

  it('gives the agent its sign-in, and a check an empty folder in its place', () => {
    expect(bubblewrapArgs(confine, '/var/lib/mvpfy', true).join(' ')).toContain(
      '--bind /var/lib/mvpfy-agent /var/lib/mvpfy-agent'
    );
    expect(bubblewrapArgs(confine, '/var/lib/mvpfy', false).join(' ')).toContain(
      '--tmpfs /var/lib/mvpfy-agent'
    );
    expect(isAgentRun({ CLAUDE_CONFIG_DIR: '/var/lib/mvpfy-agent/claude' })).toBe(true);
    expect(isAgentRun({ PATH: '/usr/bin' })).toBe(false);
  });

  it('quotes the command whole, so the shell inside runs exactly it', () => {
    const line = confined("npm test && echo 'done'", confine, '/var/lib/mvpfy', false);
    expect(line.startsWith('exec bwrap ')).toBe(true);
    expect(line.endsWith(`-- /bin/sh -c 'npm test && echo '\\''done'\\'''`)).toBe(true);
  });

  it('names each folder once, the outer one covering those inside it', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-'));
    fs.mkdirSync(path.join(base, 'agent', 'claude'), { recursive: true });
    expect(
      existing([
        path.join(base, 'agent'),
        path.join(base, 'agent', 'claude/'),
        path.join(base, 'none'),
      ])
    ).toEqual([path.join(base, 'agent')]);
  });

  it('is required, tried, or off', () => {
    expect(bubblewrapModeFrom({})).toBe('auto');
    expect(bubblewrapModeFrom({ MVPFY_SANDBOX_BWRAP: 'require' })).toBe('require');
    expect(() => bubblewrapModeFrom({ MVPFY_SANDBOX_BWRAP: 'maybe' })).toThrow();
  });
});
