import * as fs from 'node:fs';
import { posixQuote } from './git';

/**
 * Every command the sandbox runs, inside bubblewrap.
 *
 * The sandbox is already a container of its own (under gVisor on a host that
 * has it). Bubblewrap narrows what one command can touch inside it:
 *
 *   • the system is read-only; only the work volume, home and /tmp are
 *     writable, so a dependency's install script cannot change the tools the
 *     next build runs;
 *   • the agent's sign-in is there only for the agent. A repository's own
 *     checks (its tests, its install scripts) run with that folder replaced
 *     by an empty one, where before they were only not told its path;
 *   • a process space of its own, so a command cannot see or signal another
 *     build's processes.
 *
 * Not the network: under gVisor bubblewrap cannot make a network namespace
 * (it fails setting up loopback). Network limits are the container's.
 */

export type BubblewrapMode = 'require' | 'auto' | 'off';

export function bubblewrapModeFrom(env: NodeJS.ProcessEnv): BubblewrapMode {
  const mode = (env.MVPFY_SANDBOX_BWRAP ?? 'auto').trim().toLowerCase();
  if (mode === 'require' || mode === 'off' || mode === 'auto') return mode;
  throw new Error('MVPFY_SANDBOX_BWRAP must be require, auto or off');
}

export interface Confinement {
  /** The work volume: checkouts, caches, temporary files. Writable. */
  root: string;
  /** Home, writable (tools keep caches there). */
  home: string | null;
  /** Where the agents keep their sign-ins: writable for the agent, empty for anything else. */
  agentDirs: string[];
}

/** Whether a run is the agent's: only it is given where its sign-in is. */
export function isAgentRun(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CLAUDE_CONFIG_DIR || env.CODEX_HOME);
}

/** bubblewrap's arguments for one command. */
export function bubblewrapArgs(confine: Confinement, cwd: string, agent: boolean): string[] {
  const args = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--bind',
    confine.root,
    confine.root,
  ];
  if (confine.home) args.push('--bind', confine.home, confine.home);
  for (const dir of confine.agentDirs) {
    // The agent writes its sessions there; nothing else sees what is in it.
    args.push(...(agent ? ['--bind', dir, dir] : ['--tmpfs', dir]));
  }
  args.push(
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--share-net',
    '--die-with-parent',
    '--new-session',
    '--chdir',
    cwd
  );
  return args;
}

/** The shell line that runs `command` confined. */
export function confined(
  command: string,
  confine: Confinement,
  cwd: string,
  agent: boolean
): string {
  return `exec bwrap ${bubblewrapArgs(confine, cwd, agent).map(posixQuote).join(' ')} -- /bin/sh -c ${posixQuote(command)}`;
}

/** The folders that exist, of those named, and not one inside another (the outer one covers it). */
export function existing(dirs: Array<string | undefined>): string[] {
  const found = [...new Set(dirs.filter((d): d is string => !!d && fs.existsSync(d)))].map((d) =>
    d.replace(/\/+$/, '')
  );
  return found.filter((d) => !found.some((other) => other !== d && d.startsWith(`${other}/`)));
}
