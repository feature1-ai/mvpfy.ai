import * as fs from 'node:fs';
import * as path from 'node:path';
import { RECIPE_DIR } from './prepare';

/**
 * Where the MVP environment's data comes from.
 *
 * By default the product's own database, started by its recipe and filled
 * with sample data. A workspace can instead connect the environment to a
 * database of its own (a team's dev or staging database), so people sign in
 * with their real accounts and see real data.
 *
 * mvpfy cloud leaves two things on the runner:
 *   • `environment-data.json` on the work volume: where the database is and
 *     what may be done to it. No secret in it.
 *   • the password, on the secrets volume, which the sandbox never sees.
 *
 * Connected, every part of the product except the recipe's own database is
 * given the connection through a compose override beside the recipe. The
 * sample data is not loaded into it, and the demo login is not offered.
 */

export const DATA_FILE = 'environment-data.json';
export const DATA_PASSWORD_FILE = 'environment-db-password';
export const DATA_OVERRIDE = `${RECIPE_DIR}/docker-compose.data.yml`;

export interface EnvironmentData {
  mode: 'connect';
  host: string;
  port: number;
  database: string;
  user: string;
  /** Ask the server for TLS (sslmode=require). */
  ssl: boolean;
  /** Run the recipe's migrations on it when a build is switched in. */
  migrations: 'run' | 'skip';
}

export class EnvironmentDataError extends Error {}

const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9a-fA-F:]+\]?$/;
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;

/** Checked as mvpfy cloud should have written it; anything else is no connection at all. */
export function environmentDataFrom(raw: unknown): EnvironmentData | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.mode !== 'connect') return null;
  const host = String(r.host ?? '').trim();
  const port = Number(r.port ?? 5432);
  const database = String(r.database ?? '').trim();
  const user = String(r.user ?? '').trim();
  if (!HOST.test(host)) throw new EnvironmentDataError(`Not a database host: ${host}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new EnvironmentDataError(`Not a database port: ${String(r.port)}`);
  }
  if (!NAME.test(database)) throw new EnvironmentDataError(`Not a database name: ${database}`);
  if (!NAME.test(user)) throw new EnvironmentDataError(`Not a database user: ${user}`);
  return {
    mode: 'connect',
    host,
    port,
    database,
    user,
    ssl: r.ssl === true,
    migrations: r.migrations === 'skip' ? 'skip' : 'run',
  };
}

export function readEnvironmentData(root: string): EnvironmentData | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(root, DATA_FILE), 'utf8'));
  } catch {
    return null;
  }
  return environmentDataFrom(raw);
}

export function readDataPassword(secretsDir: string): string {
  try {
    return fs.readFileSync(path.join(secretsDir, DATA_PASSWORD_FILE), 'utf8').replace(/\r?\n$/, '');
  } catch {
    throw new EnvironmentDataError(
      'The password for your database is not on the runner. Save it again in Settings.'
    );
  }
}

/** A database on the machine the runner runs on, as the person who typed it sees it. */
export function onThisMachine(host: string): boolean {
  return /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|host\.docker\.internal)$/i.test(host);
}

/**
 * The address the product's containers reach the database at. A database on
 * this machine is reached through Docker's name for it; the containers run
 * inside the tenant's engine, which does not resolve that name for them, so
 * the address it stands for is given to them as well.
 */
export function reachableHost(data: EnvironmentData): string {
  return onThisMachine(data.host) ? 'host.docker.internal' : data.host.replace(/^\[|\]$/g, '');
}

export function databaseUrl(
  data: EnvironmentData,
  password: string,
  host = reachableHost(data)
): string {
  const at = host.includes(':') ? `[${host}]` : host;
  const auth = `${encodeURIComponent(data.user)}${password ? `:${encodeURIComponent(password)}` : ''}`;
  return `postgresql://${auth}@${at}:${data.port}/${encodeURIComponent(data.database)}${
    data.ssl ? '?sslmode=require' : ''
  }`;
}

/** What setup recorded in mvpfy.yml's `database:` block: its service, and any variables named. */
export function databaseOf(manifest: string): { service: string | null; env: string[] } {
  const lines = manifest.split('\n');
  const start = lines.findIndex((line) => /^database:\s*$/.test(line));
  if (start === -1) return { service: null, env: [] };
  let service: string | null = null;
  const env: string[] = [];
  let inEnv = false;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const field = line.match(/^\s+(service|env):\s*(.*?)\s*$/);
    if (field?.[1] === 'service') {
      service = field[2]?.replace(/["']/g, '').match(/^[A-Za-z0-9._-]+$/)?.[0] ?? null;
      inEnv = false;
      continue;
    }
    if (field?.[1] === 'env') {
      const inline = (field[2] ?? '').replace(/^\[|\]$/g, '');
      for (const name of inline.split(',')) env.push(name.trim().replace(/["']/g, ''));
      inEnv = !inline;
      continue;
    }
    const item = inEnv ? line.match(/^\s+-\s*["']?([A-Z][A-Z0-9_]*)["']?\s*$/) : null;
    if (item?.[1]) env.push(item[1]);
    else if (/^\s+\S+:/.test(line)) inEnv = false;
  }
  return { service, env: env.filter((n) => /^[A-Z][A-Z0-9_]{0,63}$/.test(n)) };
}

/** The services a compose file defines, read without a YAML library. */
export function servicesOf(composeFile: string): string[] {
  const out: string[] = [];
  let inServices = false;
  for (const line of composeFile.split('\n')) {
    if (/^services:\s*$/.test(line)) {
      inServices = true;
      continue;
    }
    if (/^\S/.test(line)) inServices = false;
    const service = inServices ? line.match(/^ {2}([A-Za-z0-9._-]+):\s*$/) : null;
    if (service?.[1]) out.push(service[1]);
  }
  return out;
}

/**
 * What each part of the product is told. The usual names a Node, Python,
 * Ruby or Go app reads its database from, where the recipe uses them, and
 * whatever the recipe's `database: env:` names. The demo login's variables
 * are emptied, so a recipe that seeds itself at start-up leaves the
 * database alone; MVPFY_DATA says so to any recipe that asks.
 */
export function dataVariables(
  data: EnvironmentData,
  password: string,
  recipeText: string,
  named: string[]
): Record<string, string> {
  const url = databaseUrl(data, password);
  const host = reachableHost(data);
  const uses = (name: string) =>
    new RegExp(`(^|[^A-Z0-9_])${name}([^A-Z0-9_]|$)`, 'm').test(recipeText);
  const out: Record<string, string> = { DATABASE_URL: url, MVPFY_DATA: 'connected' };
  const parts: Record<string, string> = {
    HOST: host,
    PORT: String(data.port),
    NAME: data.database,
    DATABASE: data.database,
    USER: data.user,
    USERNAME: data.user,
    PASSWORD: password,
  };
  for (const prefix of ['DB_', 'DATABASE_', 'PG', 'POSTGRES_']) {
    for (const [part, value] of Object.entries(parts)) {
      const name = `${prefix}${part}`;
      // POSTGRES_* also sets up the recipe's own database container; only for the app.
      if (uses(name)) out[name] = value;
    }
  }
  for (const name of [
    'MIGRATION_DATABASE_URL',
    'DIRECT_URL',
    'DATABASE_URL_UNPOOLED',
    'POSTGRES_URL',
  ]) {
    if (uses(name)) out[name] = url;
  }
  if (data.ssl && uses('DB_SSL')) out.DB_SSL = 'true';
  // A named variable is told what its name says it holds: DB_HOST the host,
  // PGPORT the port. Only a name that is not one of the parts gets the URL.
  // Giving every name the URL left DB_HOST=postgresql://… for an app that
  // connects from its parts.
  const partOf = (name: string): string | undefined => {
    const m = name.match(/(?:^|_|^PG)(HOST|PORT|NAME|DATABASE|USER|USERNAME|PASSWORD)$/);
    return m?.[1] ? parts[m[1]] : undefined;
  };
  for (const name of named) out[name] = partOf(name) ?? url;
  for (const match of recipeText.matchAll(/\b(MVPFY_DEMO_[A-Z0-9_]+)\b/g)) {
    if (match[1]) out[match[1]] = '';
  }
  return out;
}

/**
 * The override beside the recipe that points every part of the product but
 * the recipe's own database at the workspace's. Returns the services told.
 */
export function writeDataOverride(
  checkout: string,
  data: EnvironmentData,
  password: string,
  hostAddress: string | null
): string[] {
  const recipe = path.join(checkout, RECIPE_DIR);
  const composeFile = fs.readFileSync(path.join(recipe, 'docker-compose.mvpfy.yml'), 'utf8');
  let manifest = '';
  let envFile = '';
  try {
    manifest = fs.readFileSync(path.join(recipe, 'mvpfy.yml'), 'utf8');
  } catch {
    // Read by entryOf before this, which refuses a recipe without one.
  }
  try {
    envFile = fs.readFileSync(path.join(recipe, '.env'), 'utf8');
  } catch {
    // A recipe with no env file.
  }
  const { service: dbService, env } = databaseOf(manifest);
  const variables = dataVariables(data, password, `${composeFile}\n${envFile}`, env);
  // Its own database, and anything else that is only a database or cache image.
  const services = servicesOf(composeFile).filter(
    (s) => s !== dbService && !/^(postgres|postgresql|db|database|pg)$/i.test(s)
  );
  // Compose reads `$` in a value as the start of a variable.
  const quoted = (value: string) => JSON.stringify(value.replace(/\$/g, '$$$$'));
  const lines = [
    '# Written by mvpfy: the environment uses the workspace’s own database.',
    'services:',
  ];
  for (const service of services) {
    lines.push(`  ${service}:`, '    environment:');
    for (const [key, value] of Object.entries(variables))
      lines.push(`      ${key}: ${quoted(value)}`);
    if (hostAddress && reachableHost(data) === 'host.docker.internal') {
      lines.push('    extra_hosts:', `      - ${quoted(`host.docker.internal:${hostAddress}`)}`);
    }
  }
  fs.writeFileSync(path.join(checkout, DATA_OVERRIDE), `${lines.join('\n')}\n`, { mode: 0o600 });
  return services;
}

/** The recipe's `migrations:` commands, each as the service it runs in and a shell line. */
export function migrationsOf(manifest: string): Array<{ service: string; command: string }> {
  const lines = manifest.split('\n');
  const start = lines.findIndex((line) => /^migrations:\s*$/.test(line));
  if (start === -1) return [];
  const out: Array<{ service: string; command: string }> = [];
  let current: { service?: string; command?: string } = {};
  const flush = () => {
    if (current.service && current.command) {
      out.push({ service: current.service, command: current.command });
    }
    current = {};
  };
  const shellQuote = (word: string) =>
    /^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const field = line.match(/^\s+(-\s+)?(service|command):\s*(.*?)\s*$/);
    if (!field) continue;
    if (field[1]) flush();
    const value = field[3] ?? '';
    if (field[2] === 'service') {
      current.service = value.replace(/["']/g, '').match(/^[A-Za-z0-9._-]+$/)?.[0];
    } else if (value.startsWith('[')) {
      current.command = value
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((w) => w.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean)
        .map(shellQuote)
        .join(' ');
    } else {
      current.command = value.replace(/^["']|["']$/g, '');
    }
  }
  flush();
  return out.filter((m) => m.command && !/[\n\0]/.test(m.command));
}
