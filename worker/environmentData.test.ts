import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DATA_OVERRIDE,
  EnvironmentData,
  databaseOf,
  databaseUrl,
  dataVariables,
  environmentDataFrom,
  migrationsOf,
  servicesOf,
  writeDataOverride,
} from './environmentData';

const MANIFEST = `name: Feature1
database:
  service: postgres
  engine: postgres:16-alpine
  url_in_stack: postgresql://mvpfy_user:mvpfy_password@postgres:5432/mvpfy_langgraph

migrations:
  - service: backend
    command: [node, scripts/migrate.js, up]

seed_command: docker compose exec -T backend node seed.js
`;

const COMPOSE = `name: feature1-mvpfy
services:
  postgres:
    image: postgres:16-alpine
  redis:
    image: redis:7-alpine
  backend:
    environment:
      DATABASE_URL: postgresql://\${POSTGRES_USER}@postgres:5432/db
      DB_HOST: postgres
  frontend:
    ports:
      - "4000:4000"
volumes:
  db-data:
`;

const ENV = `POSTGRES_USER=mvpfy_user
DB_HOST=postgres
DB_PORT=5432
DB_NAME=x
DB_USER=mvpfy_user
DB_PASSWORD=mvpfy_password
MVPFY_DEMO_EMAIL=demo@example.com
MVPFY_DEMO_PASSWORD=Demo
`;

const local: EnvironmentData = {
  mode: 'connect',
  host: 'localhost',
  port: 5432,
  database: 'feature1_dev',
  user: 'abdul',
  ssl: false,
  migrations: 'run',
};

describe("the environment's data", () => {
  it('reads what the recipe says about its database and migrations', () => {
    expect(databaseOf(MANIFEST)).toEqual({ service: 'postgres', env: [] });
    expect(databaseOf('database:\n  service: db\n  env: [DATABASE_URL, READ_URL]\n')).toEqual({
      service: 'db',
      env: ['DATABASE_URL', 'READ_URL'],
    });
    expect(migrationsOf(MANIFEST)).toEqual([
      { service: 'backend', command: 'node scripts/migrate.js up' },
    ]);
    expect(servicesOf(COMPOSE)).toEqual(['postgres', 'redis', 'backend', 'frontend']);
  });

  it('takes only connection details that are what they say', () => {
    expect(environmentDataFrom({ mode: 'sample' })).toBeNull();
    expect(environmentDataFrom({ ...local, migrations: 'skip' })?.migrations).toBe('skip');
    expect(() => environmentDataFrom({ ...local, host: 'db; rm -rf /' })).toThrow(/host/);
    expect(() => environmentDataFrom({ ...local, user: "a' or 1" })).toThrow(/user/);
  });

  it('reaches a database on this machine through Docker’s name for it', () => {
    expect(databaseUrl(local, 'p@ss:w/rd')).toBe(
      'postgresql://abdul:p%40ss%3Aw%2Frd@host.docker.internal:5432/feature1_dev'
    );
    expect(databaseUrl({ ...local, host: 'db.internal', ssl: true }, '')).toBe(
      'postgresql://abdul@db.internal:5432/feature1_dev?sslmode=require'
    );
  });

  it('points every part but the recipe’s own database at the workspace’s, without sample data', () => {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'data-'));
    fs.mkdirSync(path.join(checkout, '.mvpfy'));
    fs.writeFileSync(path.join(checkout, '.mvpfy', 'mvpfy.yml'), MANIFEST);
    fs.writeFileSync(path.join(checkout, '.mvpfy', 'docker-compose.mvpfy.yml'), COMPOSE);
    fs.writeFileSync(path.join(checkout, '.mvpfy', '.env'), ENV);

    const told = writeDataOverride(checkout, local, 'pa$s', '192.168.65.2');
    expect(told).toEqual(['redis', 'backend', 'frontend']);
    const override = fs.readFileSync(path.join(checkout, DATA_OVERRIDE), 'utf8');
    expect(override).not.toMatch(/^ {2}postgres:/m);
    expect(override).toContain(
      'DATABASE_URL: "postgresql://abdul:pa%24s@host.docker.internal:5432/feature1_dev"'
    );
    // Compose would read a bare `$` as the start of a variable.
    expect(override).toContain('DB_PASSWORD: "pa$$s"');
    expect(override).toContain('DB_HOST: "host.docker.internal"');
    expect(override).toContain('DB_NAME: "feature1_dev"');
    expect(override).toContain('MVPFY_DEMO_EMAIL: ""');
    expect(override).toContain('MVPFY_DATA: "connected"');
    expect(override).toContain('- "host.docker.internal:192.168.65.2"');
  });

  it('tells each variable the recipe names what its name says, not always the URL', () => {
    const vars = dataVariables(local, 'pw', '', [
      'DATABASE_URL',
      'DB_HOST',
      'DB_PORT',
      'DB_USER',
      'DB_PASSWORD',
      'DB_NAME',
      'PGDATABASE',
      'READ_URL',
    ]);
    const url = 'postgresql://abdul:pw@host.docker.internal:5432/feature1_dev';
    expect(vars).toMatchObject({
      DATABASE_URL: url,
      DB_HOST: 'host.docker.internal',
      DB_PORT: '5432',
      DB_USER: 'abdul',
      DB_PASSWORD: 'pw',
      DB_NAME: 'feature1_dev',
      PGDATABASE: 'feature1_dev',
      READ_URL: url,
    });
  });
});
