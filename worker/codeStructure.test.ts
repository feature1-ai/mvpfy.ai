import { describe, expect, it } from 'vitest';
import { bodyFrom, classRelations, importsOf, jsClasses, pyClasses } from './codeStructure';

const TS = `import { Base } from './base';
const Store = require('../store');

/** A runner. */
export class RemoteRunner extends BaseRunner<Options> implements CommandRunner, Closable {
  private readonly client: SandboxClient;
  retries = 3;
  constructor(client: SandboxClient, private redactor: Redactor) {
    super();
    if (client) { this.client = client; }
  }
  async run(command: string): Promise<Result> {
    const r = new Redactor();
    return { text: '}' };
  }
  get ready() { return true; }
}

export interface CommandRunner extends Runner, Named {
  run(command: string): Promise<Result>;
}

class Redactor {}
class SandboxClient {}
`;

describe('the code’s structure', () => {
  it('reads classes and interfaces, what they inherit and implement, and their members', () => {
    const [runner, iface, redactor] = jsClasses(TS, 'worker/remoteRunner.ts');
    expect(runner).toEqual({
      name: 'RemoteRunner',
      kind: 'class',
      file: 'worker/remoteRunner.ts',
      line: 5,
      extends: 'BaseRunner',
      implements: ['CommandRunner', 'Closable'],
      methods: ['constructor', 'run', 'ready'],
      fields: ['client: SandboxClient', 'retries'],
    });
    expect(iface).toMatchObject({
      name: 'CommandRunner',
      kind: 'interface',
      implements: ['Runner', 'Named'],
      methods: ['run'],
    });
    expect(redactor).toMatchObject({ name: 'Redactor', line: 23, methods: [], fields: [] });
  });

  it('finds what a class creates and uses, among classes it knows', () => {
    const classes = jsClasses(TS, 'w.ts');
    const known = new Set(classes.map((c) => c.name));
    expect(classRelations(TS, 'w.ts', classes, known)).toEqual([
      { from: 'RemoteRunner', to: 'Redactor', kind: 'creates', file: 'w.ts', line: 13 },
      { from: 'RemoteRunner', to: 'SandboxClient', kind: 'uses', file: 'w.ts', line: 6 },
      // A constructor's parameter property is a use as well.
      { from: 'RemoteRunner', to: 'Redactor', kind: 'uses', file: 'w.ts', line: 8 },
    ]);
  });

  it('reads Python classes and their bases', () => {
    const py =
      'class Repo(Base, Mixin):\n    name: str = ""\n    def save(self):\n        pass\n\nclass Plain:\n    pass\n';
    expect(pyClasses(py, 'app/repo.py')).toEqual([
      {
        name: 'Repo',
        kind: 'class',
        file: 'app/repo.py',
        line: 1,
        extends: 'Base',
        implements: ['Mixin'],
        methods: ['save'],
        fields: ['name: str'],
      },
      {
        name: 'Plain',
        kind: 'class',
        file: 'app/repo.py',
        line: 6,
        implements: [],
        methods: [],
        fields: [],
      },
    ]);
  });

  it('resolves relative imports to the files they name', () => {
    const files = new Set([
      'worker/base.ts',
      'store/index.js',
      'worker/remoteRunner.ts',
      'app/models.py',
      'app/api/views.py',
    ]);
    expect(importsOf(TS, 'worker/remoteRunner.ts', files)).toEqual([
      'store/index.js',
      'worker/base.ts',
    ]);
    expect(importsOf('from ..models import Repo\n', 'app/api/views.py', files)).toEqual([
      'app/models.py',
    ]);
  });

  it('skips braces inside strings and comments when finding a body', () => {
    expect(bodyFrom('{ a = "}"; /* } */ b }', 0)).toBe(' a = "}"; /* } */ b ');
  });
});
