import { describe, expect, it } from 'vitest';
import {
  churn,
  codeJoins,
  databaseTables,
  expressRoutes,
  foldersOf,
  isMappedCode,
  mergeTables,
  mounts,
  prismaTables,
  readStructure,
  semgrepFindings,
  sqlTables,
} from './productMap';

const PRISMA = `
model mvpfy_workflow_state {
  id          String   @id @default(dbgenerated("uuid_generate_v4()")) @db.Uuid
  session_id  String   @unique @db.VarChar(100)
  tenant_id   String   @db.Uuid
  state_data  Json
  mvpfy_tenants mvpfy_tenants @relation(fields: [tenant_id], references: [id], onDelete: Cascade)
  qa_history  qa_history[]
}

model mvpfy_tenants {
  id String @id @db.Uuid
}

model Account {
  id String @id
  @@map("accounts")
}
`;

const MIGRATION = `
-- sprints live here
CREATE TABLE IF NOT EXISTS sprint_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id VARCHAR(100) NOT NULL,
  sprint_id UUID NOT NULL REFERENCES sprints(id) ON DELETE CASCADE,
  tenant_id UUID,
  CONSTRAINT fk_tenant FOREIGN KEY (tenant_id) REFERENCES public.mvpfy_tenants(id)
);
CREATE TABLE sprints (id uuid, name text, PRIMARY KEY (id));
ALTER TABLE sprints ADD COLUMN owner_id uuid REFERENCES mvpfy_users(id);
`;

const QUERY = `
const sql = \`
  SELECT w.id
  FROM mvpfy_workflow_state w
  LEFT JOIN sprint_assignments sa ON sa.session_id = w.session_id
  LEFT JOIN mvpfy_tenants t ON t.id = w.tenant_id
\`;
router.get('/', async (req, res) => {});
router.patch('/:id/criteria', handler);
`;

describe('the product map', () => {
  it('reads tables, keys and relations from a Prisma schema', () => {
    const { tables, relations } = prismaTables(PRISMA, 'prisma/schema.prisma');
    const state = tables.find((t) => t.name === 'mvpfy_workflow_state');
    expect(state?.at).toEqual({ path: 'prisma/schema.prisma', line: 2 });
    expect(state?.columns.map((c) => [c.name, c.key ?? '', c.references ?? ''])).toEqual([
      ['id', 'pk', ''],
      ['session_id', 'unique', ''],
      ['tenant_id', '', 'mvpfy_tenants'],
      ['state_data', '', ''],
    ]);
    expect(relations).toEqual([
      { from: 'mvpfy_workflow_state', column: 'tenant_id', to: 'mvpfy_tenants', source: 'prisma' },
    ]);
    expect(tables.map((t) => t.name)).toContain('accounts');
  });

  it('reads tables and foreign keys from SQL migrations, inline, as constraints and altered in', () => {
    const { tables, relations } = sqlTables(MIGRATION, 'database/migrations/001.sql');
    expect(tables.find((t) => t.name === 'sprint_assignments')?.at?.line).toBe(3);
    expect(tables.find((t) => t.name === 'sprints')?.columns[0]).toEqual({
      name: 'id',
      type: 'uuid',
      key: 'pk',
    });
    expect(relations.map((r) => `${r.from}.${r.column}>${r.to}`).sort()).toEqual([
      'sprint_assignments.sprint_id>sprints',
      'sprint_assignments.tenant_id>mvpfy_tenants',
      'sprints.owner_id>mvpfy_users',
    ]);
  });

  it('merges what each source says, the live database winning on columns', () => {
    const merged = mergeTables([
      prismaTables(PRISMA, 'p'),
      sqlTables(MIGRATION, 'm'),
      databaseTables(
        'mvpfy_tenants|id|uuid|t\nmvpfy_tenants|slug|text|f',
        'sprints|owner_id|public.mvpfy_users'
      ),
    ]);
    const tenants = merged.tables.find((t) => t.name === 'mvpfy_tenants');
    expect(tenants?.sources).toEqual(['prisma', 'database']);
    expect(tenants?.columns.map((c) => c.name)).toEqual(['id', 'slug']);
    // Altered into a table nobody created where we looked: not a table we know.
    expect(merged.tables.find((t) => t.name === 'mvpfy_users')).toBeUndefined();
    expect(merged.relations.filter((r) => r.from === 'sprints')).toHaveLength(1);
  });

  it('finds joins the schema does not declare, with their line', () => {
    const known = new Set(['mvpfy_workflow_state', 'sprint_assignments', 'mvpfy_tenants']);
    const related = new Set(['mvpfy_tenants|mvpfy_workflow_state']);
    expect(codeJoins(QUERY, 'backend/db/sql/workflows.js', known, related)).toEqual([
      {
        a: 'sprint_assignments',
        b: 'mvpfy_workflow_state',
        on: 'session_id = session_id',
        at: { path: 'backend/db/sql/workflows.js', line: 5 },
      },
    ]);
  });

  it('lists routes with where they are mounted', () => {
    // A client calling the API is not a route.
    expect(
      expressRoutes(
        "api.get('/api/workflows'); axios.post('/x'); fetchRouter.get('/ok', h)",
        'frontend/a.js'
      )
    ).toEqual([{ method: 'GET', path: '/ok', at: { path: 'frontend/a.js', line: 1 } }]);
    expect(
      expressRoutes(QUERY, 'backend/routes/workflows.js').map(
        (r) => `${r.method} ${r.path} :${r.at.line}`
      )
    ).toEqual(['GET / :8', 'PATCH /:id/criteria :9']);
    expect(
      mounts(
        "const workflows = require('./routes/workflows');\napp.use('/api/workflows', auth, workflows);",
        'backend/server.js'
      )
    ).toEqual([{ prefix: '/api/workflows', file: 'backend/routes/workflows.js' }]);
    const map = readStructure([
      {
        prefix: 'backend',
        files: {
          list: ['server.js', 'routes/workflows.js', 'prisma/schema.prisma', 'db/sql/workflows.js'],
          read: (f) =>
            ({
              'server.js': "app.use('/api/workflows', require('./routes/workflows'));",
              'routes/workflows.js': QUERY,
              'prisma/schema.prisma': PRISMA,
              'db/sql/workflows.js': QUERY,
            })[f] ?? '',
        },
      },
    ]);
    expect(map.routes.map((r) => `${r.method} ${r.path}`)).toContain('GET /api/workflows');
    expect(map.uses['backend/db/sql/workflows.js']).toEqual([
      'mvpfy_tenants',
      'mvpfy_workflow_state',
    ]);
  });

  it('sizes the code by folder and counts how often files changed', () => {
    expect(
      foldersOf([
        { path: 'backend/routes/a.js', lines: 10 },
        { path: 'backend/routes/b.js', lines: 5 },
        { path: 'backend/server.js', lines: 3 },
        { path: 'mcp-server/index.js', lines: 4 },
      ])
    ).toEqual([
      { path: 'backend/routes', lines: 15 },
      { path: 'mcp-server', lines: 4 },
      { path: 'backend', lines: 3 },
    ]);
    expect(churn('a.js\nb.js\n\na.js\n').get('a.js')).toBe(2);
  });

  it('reads Semgrep findings relative to the checkout', () => {
    const json = JSON.stringify({
      results: [
        {
          check_id: 'javascript.express.security.audit.xss.direct-response-write',
          path: '/src/backend/routes/a.js',
          start: { line: 12 },
          extra: {
            severity: 'WARNING',
            message: 'Detected directly writing to a Response object.\nMore.',
          },
        },
      ],
    });
    expect(semgrepFindings(json, '/src')).toEqual([
      {
        rule: 'direct-response-write',
        severity: 'warning',
        message: 'Detected directly writing to a Response object.',
        at: { path: 'backend/routes/a.js', line: 12 },
      },
    ]);
  });
});

describe('the map command', () => {
  it('maps everything, or the classes alone', async () => {
    const { commandFrom } = await import('./config');
    expect(commandFrom(['node', 'worker', 'map'])).toEqual({ name: 'map' });
    expect(commandFrom(['node', 'worker', 'map', 'classes'])).toEqual({
      name: 'map',
      part: 'classes',
    });
    expect(() => commandFrom(['node', 'worker', 'map', 'tables'])).toThrow();
  });
});

describe('what the map counts as code', () => {
  it('leaves out test helpers and agent folders as well as tests', () => {
    for (const f of [
      'backend/__testutils__/db.js',
      'frontend/src/test-utils/render.ts',
      '.agents/skills/ship.js',
      '.claude/hooks/x.js',
      'backend/routes/__tests__/a.test.js',
    ]) expect(isMappedCode(f)).toBe(false);
    for (const f of ['backend/routes/assistant.js', 'frontend/src/os/views/OutcomeView.vue']) {
      expect(isMappedCode(f)).toBe(true);
    }
  });
});
