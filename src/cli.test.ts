import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFile, execFileSync, spawnSync } from 'child_process';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// `validate` and `inventory` query the GitHub Advisory Database (#47).
// Point the API at a closed local port so no test reaches the real one
// unless it sets GITHUB_API_URL itself.
process.env.GITHUB_API_URL = 'http://127.0.0.1:9';

// Black-box integration tests: invoke the built CLI binary as a subprocess,
// since cli.ts calls `program.parse()`/`process.exit()` at module scope and
// isn't structured for in-process unit testing (see vitest.config.mts, which
// deliberately excludes src/cli.ts from coverage for the same reason).
describe('secureci validate --contract', () => {
  const cliPath = path.join(__dirname, '..', 'dist', 'cli.js');
  let tempDir: string;
  let workflow: string;
  let action: string;

  function write(name: string, content: string): string {
    const file = path.join(tempDir, name);
    fs.writeFileSync(file, content);
    return file;
  }

  function run(args: string[]): {
    status: number;
    stdout: string;
    stderr: string;
  } {
    try {
      const stdout = execFileSync('node', [cliPath, ...args], {
        encoding: 'utf-8'
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      const e = error as { status: number; stdout: string; stderr: string };
      return { status: e.status, stdout: e.stdout, stderr: e.stderr };
    }
  }

  beforeAll(() => {
    execFileSync('npx', ['tsc'], { cwd: path.join(__dirname, '..') });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-cli-contract-'));

    workflow = write(
      'caller.yml',
      [
        'name: Caller Pipeline',
        'on: push',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - uses: org/security-scan@v1.3.0',
        '      - run: echo "build"',
        '      - uses: org/deploy@v2'
      ].join('\n')
    );

    action = write(
      'action.yml',
      [
        'name: My Action',
        'description: does a thing',
        'runs:',
        '  using: node20',
        '  main: index.js'
      ].join('\n')
    );
  }, 60_000);

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  describe('references the policy check did not inspect (#89)', () => {
    const NOT_INSPECTED = /inspected/g;
    let contract: string;
    let other: string;
    let localOnly: string;

    beforeAll(() => {
      contract = write('empty-contract.yml', '{}\n');
      other = write(
        'other.yml',
        [
          'name: Other',
          'on: push',
          'jobs:',
          '  build:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - uses: docker://alpine:3.20'
        ].join('\n')
      );
      localOnly = write(
        'local-only.yml',
        [
          'name: Local',
          'on: push',
          'jobs:',
          '  build:',
          '    uses: ./.github/workflows/missing.yml'
        ].join('\n')
      );
    });

    function validate(args: string[]) {
      return spawnSync(
        'node',
        [cliPath, 'validate', '--offline', '--contract', contract, ...args],
        { encoding: 'utf-8' }
      );
    }

    it('warns once per run with the number of distinct remote references', () => {
      const result = validate([workflow, other]);
      expect(result.status).toBe(0);
      const output = result.stdout + result.stderr;
      expect(output.match(NOT_INSPECTED)).toHaveLength(1);
      expect(output).toContain(
        "Governance policy: 3 remote actions or reusable workflows weren't inspected, only the references themselves; pass --contract-recurse all to check inside them"
      );
    });

    it('counts local references too with --contract-recurse none', () => {
      const result = validate(['--contract-recurse', 'none', localOnly]);
      expect(result.stdout + result.stderr).toContain(
        "Governance policy: 1 action or reusable workflow wasn't inspected, local ones included (--contract-recurse none); pass --contract-recurse all to check inside it"
      );
    });

    it('says nothing when everything was inspected', () => {
      const all = validate(['--contract-recurse', 'all', other]);
      const local = validate([localOnly]);
      for (const result of [all, local]) {
        expect(result.stdout + result.stderr).not.toContain('inspected,');
        expect(result.stdout + result.stderr).not.toContain("n't inspected (");
      }
      expect(local.stdout + local.stderr).not.toContain('Governance policy: ');
    });

    it.each(['json', 'sarif'])('adds nothing to %s output', (format) => {
      const result = validate(['--format', format, workflow]);
      expect(result.status).toBe(0);
      expect(result.stdout + result.stderr).not.toMatch(NOT_INSPECTED);
      expect(() => JSON.parse(result.stdout)).not.toThrow();
    });
  });

  it('passes when the workflow satisfies the contract', () => {
    const contract = write(
      'good-contract.yml',
      [
        'required:',
        '  - uses: org/security-scan',
        '    min-version: v1.2.0',
        '  - uses: org/deploy',
        'forbidden:',
        '  - uses: org/legacy-deploy'
      ].join('\n')
    );

    const result = run(['validate', workflow, '--contract', contract]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Validation passed');
  });

  it('prints warnings at warn level even when a file fails validation', () => {
    const file = write(
      'failing-with-warning.yml',
      [
        'name: Mixed',
        'on: pull_request_target',
        'permissions: {}',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo "${{ github.event.pull_request.title }}"'
      ].join('\n')
    );

    const result = run(['validate', file, '--offline']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[ERROR]   [ERROR] jobs.a.steps[0].run');
    expect(result.stderr).toContain(
      '[WARN]   [WARNING] on.pull_request_target'
    );
    expect(result.stderr).not.toContain('[ERROR]   [WARNING]');
  });

  it('fails with a clear message when a required action is missing', () => {
    const contract = write(
      'missing-contract.yml',
      'required:\n  - uses: org/never-used\n'
    );

    const result = run(['validate', workflow, '--contract', contract]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'Required action "org/never-used" was not found'
    );
  });

  it('fails when required actions are out of order under strict ordering', () => {
    const contract = write(
      'strict-contract.yml',
      'ordering: strict\nrequired:\n  - uses: org/deploy\n  - uses: org/security-scan\n'
    );

    const result = run(['validate', workflow, '--contract', contract]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ordering: strict');
  });

  it('fails when a forbidden action is present', () => {
    const contract = write(
      'forbidden-contract.yml',
      'forbidden:\n  - uses: org/security-scan\n'
    );

    const result = run(['validate', workflow, '--contract', contract]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Forbidden action "org/security-scan"');
  });

  it('turns the permissions warning into a single contract error (#45)', () => {
    const contract = write(
      'permissions-contract.yml',
      'permissions:\n  required: true\n'
    );

    const result = run([
      'validate',
      workflow,
      '--contract',
      contract,
      '--format',
      'json'
    ]);

    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.errors).toEqual([
      expect.objectContaining({ path: 'permissions', severity: 'error' })
    ]);
  });

  it('fails when --contract is used against an action file', () => {
    const contract = write(
      'action-contract.yml',
      'required:\n  - uses: org/x\n'
    );

    const result = run(['validate', action, '--contract', contract]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('only apply to workflow files');
  });

  it('fails with a clear error when the contract file does not exist', () => {
    const result = run([
      'validate',
      workflow,
      '--contract',
      path.join(tempDir, 'nonexistent.yml')
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Contract file not found');
  });

  it('still runs syntax validation alongside the contract', () => {
    // Valid enough to parse (has name + jobs), but missing the required
    // "on" trigger, so the pre-existing syntax validator should still fail
    // it even though the (empty) contract itself is satisfied.
    const missingTrigger = write(
      'missing-trigger.yml',
      [
        'name: Bad Workflow',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo hi'
      ].join('\n')
    );
    const contract = write('noop-contract.yml', '{}\n');

    const result = run(['validate', missingTrigger, '--contract', contract]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Validating workflow');
    expect(result.stderr).toContain('Workflow trigger (on) is required');
  });
});

describe('secureci commands', () => {
  const root = path.join(__dirname, '..');
  const cliPath = path.join(root, 'dist', 'cli.js');
  let tempDir: string;

  function run(
    args: string[],
    cwd = root,
    env: NodeJS.ProcessEnv = process.env
  ): { status: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync('node', [cliPath, ...args], {
        encoding: 'utf-8',
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      const e = error as { status: number; stdout: string; stderr: string };
      return { status: e.status, stdout: e.stdout, stderr: e.stderr };
    }
  }

  beforeAll(() => {
    execFileSync('npx', ['tsc'], { cwd: root });
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-cli-'));
    fs.mkdirSync(path.join(tempDir, '.github', 'workflows'), {
      recursive: true
    });
    fs.writeFileSync(
      path.join(tempDir, '.github', 'workflows', 'ci.yml'),
      [
        'name: Hello CI',
        'on: push',
        'jobs:',
        '  hello:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo "hello ${{ inputs.who }}"'
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(tempDir, 'secret.yml'),
      [
        'name: Secret',
        'on: push',
        'jobs:',
        '  check:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: test "$T" = "from-env" && echo secret matched',
        '        env:',
        '          T: ${{ secrets.MY_TOKEN }}'
      ].join('\n')
    );
  }, 60_000);

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('reports the version from package.json', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, 'package.json'), 'utf-8')
    );
    const result = run(['--version']);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(pkg.version);
  });

  it('names itself secureci and lists its commands in help', () => {
    const result = run(['--help']);
    expect(result.stdout).toContain('Usage: secureci');
    for (const command of [
      'run',
      'validate',
      'list',
      'init',
      'config',
      'cache',
      'pin'
    ]) {
      expect(result.stdout).toMatch(new RegExp(`\\n\\s+${command}\\b`));
    }
  });

  it('prints help and exits non-zero when no command is given', () => {
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr + result.stdout).toContain('Usage: secureci');
  });

  it('runs a workflow with secureci run', () => {
    const result = run(
      [
        'run',
        '.github/workflows/ci.yml',
        '--container-runtime',
        'host',
        '--input',
        'who=world'
      ],
      tempDir
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('hello world');
    // Signposts that this really executed, and names the alternatives.
    expect(result.stdout + result.stderr).toMatch(/not a dry run/i);
    expect(result.stdout + result.stderr).toContain('secureci validate');
  });

  it('reads a bare --secret NAME from the environment', () => {
    const args = [
      'run',
      'secret.yml',
      '--container-runtime',
      'host',
      '--secret',
      'MY_TOKEN'
    ];
    const ok = run(args, tempDir, { ...process.env, MY_TOKEN: 'from-env' });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain('secret matched');

    const env = { ...process.env };
    delete env.MY_TOKEN;
    const missing = run(args, tempDir, env);
    expect(missing.status).not.toBe(0);
    expect(missing.stdout + missing.stderr).toContain(
      'environment variable MY_TOKEN is not set'
    );
  });

  it('keeps every value of repeated --input/--secret/--env/--var flags', () => {
    fs.writeFileSync(
      path.join(tempDir, 'repeat.yml'),
      [
        'name: Repeat',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: test "${{ secrets.S1 }}${{ secrets.S2 }}${{ secrets.S3 }}|$E1$E2$E3|${{ inputs.i1 }}${{ inputs.i2 }}|${{ vars.v1 }}${{ vars.v2 }}" = "abc|xyz|12|34" && echo all values arrived'
      ].join('\n')
    );
    const result = run(
      [
        'run',
        'repeat.yml',
        '--container-runtime',
        'host',
        '--secret',
        'S1=a',
        '--secret',
        'S2=b',
        'S3',
        '--env',
        'E1=x',
        '--env',
        'E2=y',
        'E3',
        '--input',
        'i1=1',
        '--input',
        'i2=2',
        '--var',
        'v1=3',
        '--var',
        'v2=4'
      ],
      tempDir,
      { ...process.env, S3: 'c', E3: 'z' }
    );
    expect(result.stdout + result.stderr).toContain('all values arrived');
  });

  describe('--env-file, --secret-file, --input-file and --var-file', () => {
    let dir: string;
    let home: string;

    function writeFile(name: string, content: string, mode = 0o600): string {
      const file = path.join(dir, name);
      fs.writeFileSync(file, content);
      fs.chmodSync(file, mode);
      return name;
    }

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-cli-files-'));
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-cli-home-'));
      fs.writeFileSync(
        path.join(dir, 'files.yml'),
        [
          'name: Files',
          'on: workflow_dispatch',
          'jobs:',
          '  a:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - run: |',
          '          echo "E1=$E1 E2=$E2 E3=$E3"',
          '          echo "I=${{ inputs.who }} V=${{ vars.colour }} V2=${{ vars.size }}"',
          '          echo "S=${{ secrets.TOKEN }}"',
          '          test "$ML" = "$(printf \'line one\\nline two\')" && echo multi-line ok',
          '        env:',
          '          ML: ${{ secrets.MULTI }}'
        ].join('\n')
      );
    });

    afterAll(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    });

    const runIn = (args: string[]): ReturnType<typeof run> =>
      run(['run', 'files.yml', '--container-runtime', 'host', ...args], dir, {
        ...process.env,
        HOME: home
      });

    it('feeds file values to steps, files in order, flags on top, secrets masked', () => {
      writeFile('a.env', 'export E1=a1\nE2="a2 # kept"\nE3=a3 # comment\n');
      writeFile('b.env', 'E3=b3\r\n');
      writeFile(
        '.secrets',
        'TOKEN="tok-from-file-123"\nMULTI="line one\nline two"\n'
      );
      writeFile('inputs.env', "who='file who'\n");
      writeFile('vars.env', 'colour=blue\nsize=small\n');

      const result = runIn([
        '--env-file',
        'a.env',
        '--env-file',
        'b.env',
        '--env',
        'E1=flag1',
        '--secret-file',
        '.secrets',
        '--input-file',
        'inputs.env',
        '--var-file',
        'vars.env',
        '--var',
        'size=large'
      ]);
      const out = result.stdout + result.stderr;
      expect(result.status).toBe(0);
      expect(out).toContain('E1=flag1 E2=a2 # kept E3=b3');
      expect(out).toContain('I=file who V=blue V2=large');
      expect(out).toContain('S=***');
      expect(out).not.toContain('tok-from-file-123');
      expect(out).toContain('multi-line ok');
      expect(out).not.toMatch(/readable by other users/);
    });

    it('fails clearly on a missing file', () => {
      const result = runIn(['--secret-file', 'missing.secrets']);
      expect(result.status).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        '--secret-file: file not found: missing.secrets'
      );
    });

    it('reports an invalid line with file:line and without its value', () => {
      writeFile('bad.secrets', 'GOOD=1\nsupersecretvalue\n');
      const result = runIn(['--secret-file', 'bad.secrets']);
      const out = result.stdout + result.stderr;
      expect(result.status).not.toBe(0);
      expect(out).toContain('bad.secrets:2: expected KEY=value');
      expect(out).not.toContain('supersecretvalue');
    });

    it('warns when a secret file is readable by other users', () => {
      writeFile('loose.secrets', 'TOKEN=loose-secret-value\n', 0o644);
      // spawnSync: the warning goes to stderr, which run() drops on success.
      const result = spawnSync(
        'node',
        [
          cliPath,
          'run',
          'files.yml',
          '--container-runtime',
          'host',
          '--secret-file',
          'loose.secrets'
        ],
        { cwd: dir, encoding: 'utf-8', env: { ...process.env, HOME: home } }
      );
      const out = result.stdout + result.stderr;
      expect(out).toContain('loose.secrets is readable by other users');
      expect(out).not.toContain('loose-secret-value');
    });

    it('uses config defaults unless a file flag is given', () => {
      writeFile('config.env', 'E1=from-config\n');
      writeFile('flag.env', 'E1=from-flag\n');
      const env = { ...process.env, HOME: home };
      expect(
        run(['config', 'set', 'env-file', 'config.env'], dir, env).status
      ).toBe(0);
      try {
        expect(runIn([]).stdout).toContain('E1=from-config');
        expect(runIn(['--env-file', 'flag.env']).stdout).toContain(
          'E1=from-flag'
        );
      } finally {
        run(['config', 'unset', 'env-file'], dir, env);
      }
      expect(run(['config', 'set', 'secret-file', ''], dir, env).status).toBe(
        1
      );
    });
  });

  it('dry-runs a workflow with secureci run --dry-run', () => {
    const result = run(
      ['run', '.github/workflows/ci.yml', '--dry-run'],
      tempDir
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Dry run completed successfully');
    expect(result.stdout).not.toContain('hello world');
    // No "really executing" banner on the dry-run path.
    expect(result.stdout + result.stderr).not.toMatch(/not a dry run/i);
  });

  describe('run --environment (#89)', () => {
    let dir: string;
    let home: string;
    const env = (): NodeJS.ProcessEnv => {
      const base: NodeJS.ProcessEnv = { ...process.env, HOME: home };
      delete base.SECURECI_PROFILE;
      return base;
    };
    const cli = (args: string[]) => run(args, dir, env());
    const hostRun = (args: string[]) =>
      cli(['run', 'wf.yml', '--container-runtime', 'host', ...args]);

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-environment-'));
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-environment-h-'));
      fs.mkdirSync(path.join(dir, '.git'));
      const file = (name: string, content: string): string => {
        const full = path.join(home, name);
        fs.writeFileSync(full, content, { mode: 0o600 });
        return full;
      };
      fs.writeFileSync(
        path.join(dir, 'wf.yml'),
        [
          'name: Deploy',
          'on: push',
          'jobs:',
          '  deploy:',
          '    runs-on: ubuntu-latest',
          '    environment: production',
          '    steps:',
          `      - run: test "\${{ secrets.A }} \${{ secrets.B }} \${{ vars.C }}" = "$WANT" && echo values matched; echo "A=\${{ secrets.A }}"`
        ].join('\n')
      );
      fs.writeFileSync(
        path.join(dir, 'repo.env'),
        'A=fake-repo-a\nB=fake-b\n',
        {
          mode: 0o600
        }
      );
      fs.mkdirSync(path.join(home, '.secureci'));
      fs.writeFileSync(
        path.join(home, '.secureci', 'config.yml'),
        [
          'profiles:',
          '  p:',
          '    vars: { C: profile-c }',
          'environments:',
          '  production:',
          `    secret-file: ${file('prod.env', 'A=fake-env-a\n')}`,
          `    var-file: ${file('prod.vars', 'C=env-c\n')}`
        ].join('\n')
      );
    });

    afterAll(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('puts the environment over files and profile vars, masked', () => {
      const result = hostRun([
        '--environment',
        'Production',
        '--profile',
        'p',
        '--secret-file',
        'repo.env',
        '--env',
        'WANT=fake-env-a fake-b env-c'
      ]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('values matched');
      expect(result.stdout).toContain('A=***');
      expect(result.stdout + result.stderr).not.toContain('fake-env-a');
    });

    it('puts --secret and --var over the environment', () => {
      const result = hostRun([
        '--environment',
        'production',
        '--secret',
        'A=fake-cli-a',
        '--secret',
        'B=fake-b',
        '--var',
        'C=cli-c',
        '--env',
        'WANT=fake-cli-a fake-b cli-c'
      ]);
      expect(result.stdout).toContain('values matched');
    });

    it.each([[[]], [['--dry-run']]])(
      'refuses an unknown name before anything runs %j',
      (extra) => {
        const result = hostRun(['--environment', 'prod', ...extra]);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'Unknown environment "prod". Defined environments: production'
        );
        expect(result.stdout).not.toContain('Job');
        expect(result.stdout).not.toContain('Executing');
      }
    );

    it('dry-runs a known one without printing its values', () => {
      const result = hostRun(['--environment', 'production', '--dry-run']);
      expect(result.status).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('fake-env-a');
    });

    it('manages environments with config, but not --local', () => {
      const key = 'environments.qa.secret-file';
      expect(cli(['config', 'set', key, 'qa.env']).status).toBe(0);
      expect(cli(['config', 'get', key]).stdout).toContain('qa.env');
      expect(cli(['config', 'list']).stdout).toContain(`${key}=qa.env`);
      expect(cli(['config', 'unset', key]).status).toBe(0);
      expect(cli(['config', 'list']).stdout).not.toContain(key);

      const local = cli(['config', 'set', '--local', key, 'qa.env']);
      expect(local.status).toBe(1);
      expect(local.stderr).toContain("can't be set in a repository's config");
      expect(fs.existsSync(path.join(dir, 'secureci.yml'))).toBe(false);
    });
  });

  describe('profiles (secureci.yml, --profile)', () => {
    let dir: string;
    let home: string;

    const writeFile = (name: string, content: string): void => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    };
    const cleanRepoConfig = (): void => {
      fs.rmSync(path.join(dir, 'secureci.yml'), { force: true });
      fs.rmSync(path.join(dir, 'package.json'), { force: true });
      fs.rmSync(path.join(home, '.secureci'), { recursive: true, force: true });
    };
    const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
      const base = { ...process.env, HOME: home, ...extra };
      if (!('SECURECI_PROFILE' in extra)) delete base.SECURECI_PROFILE;
      return base;
    };
    const dry = (args: string[], extra?: NodeJS.ProcessEnv) =>
      run(['run', 'wf.yml', '--dry-run', ...args], dir, env(extra));
    const hostRun = (args: string[], extra?: NodeJS.ProcessEnv) =>
      run(
        ['run', 'wf.yml', '--container-runtime', 'host', ...args],
        dir,
        env(extra)
      );

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-profiles-'));
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-profiles-home-'));
      fs.mkdirSync(path.join(dir, '.git'));
      writeFile(
        'wf.yml',
        [
          'name: Profiles',
          'on: push',
          'jobs:',
          '  build:',
          '    runs-on: [self-hosted, corp-runner]',
          '    steps:',
          '      - run: echo "E=$PROFILE_E V=${{ vars.PROFILE_V }}"',
          '  call:',
          '    uses: ./called.yml'
        ].join('\n')
      );
      writeFile(
        'called.yml',
        [
          'name: Called',
          'on: workflow_call',
          'jobs:',
          '  inner:',
          '    runs-on: corp-runner',
          '    steps:',
          '      - run: echo inner ran'
        ].join('\n')
      );
    });

    afterAll(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    });

    beforeEach(cleanRepoConfig);

    const devProfile = [
      'profiles:',
      '  dev:',
      '    env:',
      '      PROFILE_E: from-profile',
      '    vars:',
      '      PROFILE_V: profile-var',
      '    workflow:',
      '      runs-on:',
      '        corp-runner: ubuntu-latest',
      '  ci:',
      '    workflow:',
      '      runs-on: ubuntu-24.04'
    ].join('\n');

    it('applies the --profile rewrites, and none without a profile', () => {
      writeFile('secureci.yml', devProfile);
      const out = dry(['--profile', 'dev']).stdout;
      expect(out).toContain(
        'Profile "dev": jobs.build.runs-on: self-hosted, corp-runner -> ubuntu-latest'
      );
      expect(out).toContain('Runs on: ubuntu-latest');

      const plain = dry([]);
      expect(plain.status).toBe(0);
      expect(plain.stdout).not.toContain('Profile "');
      expect(plain.stdout).toContain('Runs on: self-hosted,corp-runner');
    });

    it('selects a profile with SECURECI_PROFILE; --profile wins', () => {
      writeFile('secureci.yml', devProfile);
      expect(dry([], { SECURECI_PROFILE: 'ci' }).stdout).toContain(
        'Profile "ci": jobs.build.runs-on: self-hosted, corp-runner -> ubuntu-24.04'
      );
      expect(
        dry(['--profile', 'dev'], { SECURECI_PROFILE: 'ci' }).stdout
      ).toContain('Profile "dev"');
    });

    it('fails on an unknown profile, naming the defined ones', () => {
      writeFile('secureci.yml', devProfile);
      const result = dry(['--profile', 'prod']);
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        'Unknown profile "prod". Defined profiles: ci, dev'
      );
    });

    it('feeds profile env and vars to steps, below files and flags, and rewrites called workflows', () => {
      writeFile('secureci.yml', devProfile);
      const result = hostRun(['--profile', 'dev']);
      const out = result.stdout + result.stderr;
      expect(result.status).toBe(0);
      expect(out).toContain('E=from-profile V=profile-var');
      expect(out).toContain(
        'Profile "dev": jobs.inner.runs-on: corp-runner -> ubuntu-latest'
      );
      expect(out).toContain('inner ran');

      const flags = hostRun([
        '--profile',
        'dev',
        '--env',
        'PROFILE_E=from-flag',
        '--var',
        'PROFILE_V=flag-var'
      ]);
      expect(flags.stdout + flags.stderr).toContain('E=from-flag V=flag-var');
    });

    it('merges the global profile under the repository one, per key', () => {
      writeFile('secureci.yml', devProfile);
      fs.mkdirSync(path.join(home, '.secureci'));
      fs.writeFileSync(
        path.join(home, '.secureci', 'config.yml'),
        [
          'profiles:',
          '  dev:',
          '    env:',
          '      PROFILE_E: from-global',
          '    vars:',
          '      PROFILE_V: global-var',
          '  mine:',
          '    workflow:',
          '      runs-on: ubuntu-22.04'
        ].join('\n')
      );
      const out = hostRun(['--profile', 'dev']).stdout;
      expect(out).toContain('E=from-profile V=profile-var');
      expect(dry(['--profile', 'mine']).stdout).toContain(
        'Runs on: ubuntu-22.04'
      );
    });

    it('reads the secureci key of package.json, and refuses both sources', () => {
      writeFile(
        'package.json',
        JSON.stringify({
          name: 'x',
          secureci: {
            profiles: { dev: { workflow: { 'runs-on': 'ubuntu-latest' } } }
          }
        })
      );
      expect(dry(['--profile', 'dev']).stdout).toContain(
        'Runs on: ubuntu-latest'
      );
      writeFile('secureci.yml', devProfile);
      const both = dry([]);
      expect(both.status).toBe(1);
      expect(both.stdout + both.stderr).toContain('keep one');
    });

    it('refuses sandbox-weakening keys from the repository, without blocking validate', () => {
      writeFile(
        'secureci.yml',
        'profiles:\n  dev:\n    container-runtime: host\n'
      );
      const result = dry(['--profile', 'dev']);
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain(
        "profiles.dev.container-runtime: can't be set in a repository's config"
      );
      expect(run(['validate', 'wf.yml'], dir, env()).status).toBe(0);
    });

    it('manages the repository file with config --local, keeping comments', () => {
      writeFile('secureci.yml', '# team settings\n');
      expect(
        run(
          [
            'config',
            'set',
            '--local',
            'profiles.dev.workflow.container-image.corp/img:1',
            'node:23'
          ],
          dir,
          env()
        ).status
      ).toBe(0);
      const raw = fs.readFileSync(path.join(dir, 'secureci.yml'), 'utf-8');
      expect(raw).toContain('# team settings');
      expect(raw).toContain('corp/img:1: node:23');
      expect(
        run(
          [
            'config',
            'get',
            '--local',
            'profiles.dev.workflow.container-image.corp/img:1'
          ],
          dir,
          env()
        ).stdout.trim()
      ).toMatch(/(^|\s)node:23$/);
      expect(run(['config', 'list', '--local'], dir, env()).stdout).toContain(
        'profiles.dev.workflow.container-image.corp/img:1=node:23'
      );
      expect(
        run(['config', 'path', '--local'], dir, env()).stdout.trim()
      ).toContain(path.join(fs.realpathSync(dir), 'secureci.yml'));

      // A key a repository can't set is refused, leaving the file as it was.
      const refused = run(
        ['config', 'set', '--local', 'profiles.dev.allow-network', 'true'],
        dir,
        env()
      );
      expect(refused.status).toBe(1);
      expect(refused.stdout + refused.stderr).toContain(
        "can't be set in a repository's config"
      );
      expect(fs.readFileSync(path.join(dir, 'secureci.yml'), 'utf-8')).toBe(
        raw
      );

      run(
        [
          'config',
          'unset',
          '--local',
          'profiles.dev.workflow.container-image.corp/img:1'
        ],
        dir,
        env()
      );
      expect(fs.readFileSync(path.join(dir, 'secureci.yml'), 'utf-8')).toBe(
        '# team settings\n'
      );
      // The global file is untouched.
      expect(fs.existsSync(path.join(home, '.secureci', 'config.yml'))).toBe(
        false
      );
    });

    it('sets profile keys in the global file, and lists them', () => {
      expect(
        run(
          ['config', 'set', 'profiles.mine.workflow.runs-on', 'ubuntu-latest'],
          dir,
          env()
        ).status
      ).toBe(0);
      expect(run(['config', 'list'], dir, env()).stdout).toContain(
        'profiles.mine.workflow.runs-on=ubuntu-latest'
      );
      expect(
        run(['config', 'set', 'profiles.mine.bogus', 'x'], dir, env()).status
      ).toBe(1);
    });
  });

  describe('run --matrix (#50)', () => {
    const matrixWf = () => {
      const file = path.join(tempDir, 'matrix.yml');
      fs.writeFileSync(
        file,
        [
          'name: Matrix',
          'on: push',
          'jobs:',
          '  test:',
          '    runs-on: ubuntu-latest',
          '    strategy:',
          '      matrix:',
          '        node: [18, 20]',
          '        image: ["node:18-alpine", "node:20-alpine"]',
          '    steps:',
          '      - run: echo "combo ${{ matrix.node }} ${{ matrix.image }}"',
          '  lint:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - run: echo lint'
        ].join('\n')
      );
      return file;
    };

    it('dry-runs only the selected combinations (split on the first colon)', () => {
      const result = run(
        [
          'run',
          matrixWf(),
          '--dry-run',
          '--job',
          'test',
          '--matrix',
          'node:20',
          '--matrix',
          'image:node:20-alpine'
        ],
        tempDir
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('node: 20, image: node:20-alpine');
      expect(result.stdout).not.toContain('node: 18');
      expect(result.stdout).not.toContain('Job: lint');
    });

    it('runs only the selected combinations', () => {
      const result = run(
        [
          'run',
          matrixWf(),
          '--container-runtime',
          'host',
          '--job',
          'test',
          '--matrix',
          'node:18',
          '--matrix',
          'image:node:18-alpine'
        ],
        tempDir
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('combo 18 node:18-alpine');
      expect(result.stdout).not.toContain('combo 20');
    });

    it('exits non-zero, listing the combinations, when none matches', () => {
      for (const extra of [['--dry-run'], ['--container-runtime', 'host']]) {
        const result = run(
          ['run', matrixWf(), ...extra, '--matrix', 'node:16'],
          tempDir
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'No matrix combination of job "test" matches --matrix node:16'
        );
        expect(result.stderr).toContain('node: 20, image: node:20-alpine');
      }
    });

    it('rejects a --matrix argument without a colon', () => {
      const result = run(
        ['run', matrixWf(), '--dry-run', '--matrix', 'node=20'],
        tempDir
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        'Invalid --matrix argument "node=20": expected key:value'
      );
    });
  });

  it('prints and clears the action cache with secureci cache', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-cache-home-'));
    const env = { ...process.env, HOME: home };
    const cacheDir = path.join(home, '.secureci', 'actions-cache');
    fs.mkdirSync(path.join(cacheDir, 'org', 'act'), { recursive: true });

    expect(run(['cache', 'path'], tempDir, env).stdout).toContain(cacheDir);
    expect(run(['cache', 'clear'], tempDir, env).status).toBe(0);
    expect(fs.existsSync(cacheDir)).toBe(false);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('validate --format json and sarif are machine-readable', () => {
    const good = path.join(tempDir, '.github', 'workflows', 'ci.yml');
    const json = run(['validate', good, '--format', 'json']);
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    // The workflow declares no permissions: a warning, which doesn't fail
    // validation (#45).
    expect(parsed).toMatchObject({
      valid: true,
      errors: [{ path: 'permissions', severity: 'warning' }]
    });
    // Only the JSON object is printed, nothing else.
    expect(json.stdout.trim().startsWith('{')).toBe(true);

    const goodSarif = run(['validate', good, '--format', 'sarif']);
    expect(goodSarif.status).toBe(0);
    expect(JSON.parse(goodSarif.stdout).runs[0].results).toEqual([
      expect.objectContaining({
        ruleId: 'secureci/permissions',
        level: 'warning'
      })
    ]);

    const bad = path.join(tempDir, 'bad.yml');
    fs.writeFileSync(
      bad,
      [
        'name: Bad',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo hi',
        '        if: nope()'
      ].join('\n')
    );
    const sarif = run(['validate', bad, '--format', 'sarif']);
    expect(sarif.status).not.toBe(0);
    const log = JSON.parse(sarif.stdout);
    expect(log.version).toBe('2.1.0');
    expect(log.runs[0].results[0].message.text).toContain(
      "Unrecognized function: 'nope'"
    );
  });

  it('validate --format json matches the library validate()', async () => {
    const { validate } = await import('./core');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-lib-cli-'));
    const files: Record<string, string> = {
      '.github/workflows/ci.yml': [
        'name: CI',
        'on: push',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: ./.github/actions/greet',
        '        with:',
        '          who: ${{ github.event.issue.title }}',
        ''
      ].join('\n'),
      '.github/actions/greet/action.yml': [
        'name: Greet',
        'description: Greet someone',
        'inputs:',
        '  who:',
        '    description: Who',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - run: echo "${{ inputs.who }}"',
        '      shell: bash',
        ''
      ].join('\n')
    };
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
    const paths = Object.keys(files);
    const cli = run(
      ['validate', ...paths, '--format', 'json', '--offline'],
      dir
    );
    expect(cli.status).toBe(1);
    expect(JSON.parse(cli.stdout)).toEqual(await validate(files, { paths }));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('validate --contract --format json matches core validate() on every check', async () => {
    const { validate } = await import('./core');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-core-cli-'));
    const sha = 'a'.repeat(40);
    const files: Record<string, string> = {
      '.github/workflows/ci.yml': [
        'name: CI',
        'on: [push, pull_request_target]',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        "    if: ${{ github.event_name == 'push' }}",
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          ref: ${{ github.event.pull_request.head.sha }}',
        '      - run: npm test',
        '      - uses: ./.github/actions/greet',
        '        with:',
        '          who: ${{ github.head_ref }}',
        '      - uses: org/legacy-deploy@v1',
        '  release:',
        '    needs: build',
        '    uses: ./.github/workflows/release.yml',
        ''
      ].join('\n'),
      '.github/workflows/release.yml': [
        'name: Release',
        'on: workflow_call',
        'permissions: write-all',
        'jobs:',
        '  ship:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: org/security-scan@${sha} # v1.3.0`,
        '      - if: ${{ nope() }}',
        '        run: echo',
        ''
      ].join('\n'),
      '.github/actions/greet/action.yml': [
        'name: Greet',
        'description: Greet someone',
        'inputs:',
        '  who:',
        '    description: Who',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - run: echo "${{ inputs.who }}"',
        '      shell: bash',
        ''
      ].join('\n'),
      'secureci.lock': JSON.stringify({
        version: 2,
        actions: { 'actions/checkout@v4': { commit: sha } }
      })
    };
    const contract = [
      'required:',
      '  - uses: org/security-scan',
      '    min-version: v1.2.0',
      'forbidden:',
      '  - uses: org/legacy-deploy',
      'forbidden-triggers:',
      '  - pull_request_target',
      'permissions:',
      '  max:',
      '    contents: read',
      'lockfile:',
      '  required: true',
      ''
    ].join('\n');
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
    fs.writeFileSync(path.join(dir, 'contract.yml'), contract);
    const paths = [
      '.github/workflows/ci.yml',
      '.github/workflows/release.yml',
      '.github/actions/greet/action.yml'
    ];
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-home-'));
    try {
      const cli = run(
        [
          'validate',
          ...paths,
          '--contract',
          'contract.yml',
          '--format',
          'json',
          '--offline'
        ],
        dir,
        { ...process.env, HOME: home, USERPROFILE: home }
      );
      expect(cli.status).toBe(1);
      const report = await validate(files, {
        paths,
        contract: { source: 'contract.yml', content: contract }
      });
      const rules = new Set(
        'files' in report
          ? report.files.flatMap((f) => f.errors.map((e) => e.rule))
          : []
      );
      // The checks this compares: each one finds something here.
      for (const rule of [
        'secureci/contract',
        'secureci/injection',
        'secureci/dangerous-trigger',
        'secureci/permissions',
        'secureci/expression'
      ]) {
        expect(rules).toContain(rule);
      }
      expect(JSON.parse(cli.stdout)).toEqual(report);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('exposes the library as @secureci/cli and @secureci/cli/core', () => {
    const exportsOf = (name: string): string[] =>
      JSON.parse(
        execFileSync(
          'node',
          [
            '-e',
            `console.log(JSON.stringify(Object.keys(require(${JSON.stringify(name)})).sort()))`
          ],
          { cwd: root, encoding: 'utf-8' }
        )
      );
    const main = exportsOf('@secureci/cli');
    const core = exportsOf('@secureci/cli/core');
    expect(main).toEqual(expect.arrayContaining(core));
    expect(main).toEqual(
      expect.arrayContaining(['executeWorkflow', 'parseFile', 'dryRun'])
    );
    expect(core).not.toContain('executeWorkflow');
    expect(core).toContain('AdvisoryChecker');
    // Deep imports of dist/ keep working.
    expect(exportsOf('@secureci/cli/dist/runner/job-plan')).toContain(
      'expandMatrix'
    );
    expect(exportsOf('@secureci/cli/dist/runner/job-plan.js')).toContain(
      'expandMatrix'
    );
  });

  it('inventory lists resolved actions and tracks drift via a lockfile', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-inv-cli-'));
    fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
    const wf = path.join(dir, '.github', 'workflows', 'ci.yml');
    fs.writeFileSync(
      wf,
      [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: org/scan@1111111111111111111111111111111111111111',
        '      - uses: org/deploy@2222222222222222222222222222222222222222'
      ].join('\n')
    );

    // --dry-run prints the resolved inventory as JSON and writes nothing.
    // --offline: only already-pinned refs resolve (no network).
    const inv = JSON.parse(
      run(['inventory', wf, '--offline', '--dry-run'], dir).stdout
    );
    expect(inv.actions.map((a: { uses: string }) => a.uses)).toEqual([
      'org/deploy@2222222222222222222222222222222222222222',
      'org/scan@1111111111111111111111111111111111111111'
    ]);
    expect(inv.actions[0].resolvedSha).toBe(
      '2222222222222222222222222222222222222222'
    );
    // Offline, no advisory lookup was made: each repository is listed as
    // unchecked, with the reason.
    expect(
      inv.advisoryUnchecked.map((u: { repo: string }) => u.repo).sort()
    ).toEqual(['org/deploy', 'org/scan']);
    const lock = path.join(dir, 'secureci.lock');
    expect(fs.existsSync(lock)).toBe(false);

    // --check with no lockfile yet fails and tells you how to create one.
    const noLock = run(['inventory', wf, '--offline', '--check'], dir);
    expect(noLock.status).not.toBe(0);
    expect(noLock.stdout + noLock.stderr).toContain('No secureci.lock found');

    // Bare `inventory` with no lockfile bootstraps ./secureci.lock at the repo
    // root (no path needed); a following bare run drift-checks and passes.
    expect(run(['inventory', wf, '--offline'], dir).status).toBe(0);
    expect(fs.existsSync(lock)).toBe(true);
    expect(run(['inventory', wf, '--offline'], dir).status).toBe(0);
    const clean = run(['inventory', wf, '--offline', '--check'], dir);
    expect(clean.status).toBe(0);
    expect(clean.stdout + clean.stderr).not.toContain('SecureCI GitHub App');

    // Simulate a moving tag: the recorded commit no longer matches what
    // the ref resolves to. --compare (alias of --check) reports drift and fails.
    const lockData = JSON.parse(fs.readFileSync(lock, 'utf-8'));
    const key = Object.keys(lockData.actions)[0];
    expect(lockData.version).toBe(2);
    lockData.actions[key].commit = '9'.repeat(40);
    fs.writeFileSync(lock, JSON.stringify(lockData));
    const drift = run(['inventory', wf, '--offline', '--compare'], dir);
    expect(drift.status).not.toBe(0);
    expect(drift.stdout + drift.stderr).toContain('Drift:');
    // Drift points to the App, which runs this check on a schedule.
    expect(drift.stdout + drift.stderr).toContain(
      'The SecureCI GitHub App can run this check on every repository'
    );

    // --update-lock and --check together is an error.
    const both = run(
      ['inventory', wf, '--offline', '--update-lock', '--check'],
      dir
    );
    expect(both.status).not.toBe(0);
    expect(both.stdout + both.stderr).toMatch(
      /either --update-lock or --check/
    );

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("inventory checks GitHub's actions.lock when no secureci.lock exists", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-ghlock-cli-'));
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const wf = path.join(wfDir, 'ci.yml');
    const scan = 'org/scan@' + '1'.repeat(40);
    fs.writeFileSync(
      wf,
      [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: ${scan}`
      ].join('\n')
    );
    const ghLock = path.join(wfDir, 'actions.lock');
    const writeGhLock = (deps: Record<string, string>) =>
      fs.writeFileSync(
        ghLock,
        [
          "version: 'v0.0.2'",
          'dependencies:',
          ...Object.entries(deps).flatMap(([key, sha]) => [
            `  '${key}':`,
            "    ref: 'v1'",
            `    commit: 'sha1-${sha}'`,
            '    owner_id: 1',
            '    repo_id: 1'
          ]),
          // A transitive dependency SecureCI doesn't scan: never "unused".
          "  'org/helper@v1':",
          "    ref: 'v1'",
          `    commit: 'sha1-${'3'.repeat(40)}'`,
          '    owner_id: 1',
          '    repo_id: 2'
        ].join('\n')
      );
    const secureciLock = path.join(dir, 'secureci.lock');
    const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

    // Matching actions.lock: bare `inventory` checks it and passes, without
    // creating secureci.lock.
    writeGhLock({ [scan]: '1'.repeat(40) });
    const ok = run(['inventory', wf, '--offline'], dir);
    expect(ok.status).toBe(0);
    expect(out(ok)).toContain('actions.lock');
    expect(out(ok)).not.toContain('no longer used');
    expect(fs.existsSync(secureciLock)).toBe(false);
    expect(run(['inventory', wf, '--offline', '--check'], dir).status).toBe(0);

    // A locked commit that no longer matches is drift.
    writeGhLock({ [scan]: '9'.repeat(40) });
    const drift = run(['inventory', wf, '--offline', '--check'], dir);
    expect(drift.status).not.toBe(0);
    expect(out(drift)).toContain('Drift:');
    expect(out(drift)).toContain('gh actions-lock');

    // An action missing from actions.lock fails too.
    writeGhLock({});
    const missing = run(['inventory', wf, '--offline'], dir);
    expect(missing.status).not.toBe(0);
    expect(out(missing)).toContain(`New action not in actions.lock: ${scan}`);

    // secureci.lock stays first-class: once written, it wins over a stale
    // actions.lock.
    expect(
      run(['inventory', wf, '--offline', '--update-lock'], dir).status
    ).toBe(0);
    expect(fs.existsSync(secureciLock)).toBe(true);
    const preferred = run(['inventory', wf, '--offline', '--check'], dir);
    expect(preferred.status).toBe(0);
    expect(out(preferred)).toContain('secureci.lock');

    // An actions.lock format this version doesn't understand is a clear error.
    fs.rmSync(secureciLock);
    fs.writeFileSync(ghLock, "version: 'v9.9.9'\ndependencies: {}\n");
    const future = run(['inventory', wf, '--offline'], dir);
    expect(future.status).not.toBe(0);
    expect(out(future)).toContain('Unsupported actions.lock version');

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('inventory fails when secureci.lock and actions.lock disagree', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-bothlock-'));
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const wf = path.join(wfDir, 'ci.yml');
    const scan = 'org/scan@' + '1'.repeat(40);
    fs.writeFileSync(
      wf,
      [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: ${scan}`
      ].join('\n')
    );
    const ghLock = path.join(wfDir, 'actions.lock');
    const writeGhLock = (sha: string) =>
      fs.writeFileSync(
        ghLock,
        [
          "version: 'v0.0.3'",
          'dependencies:',
          `  '${scan}':`,
          "    ref: 'v1'",
          `    commit: 'sha1-${sha}'`,
          '    owner_id: 1',
          '    repo_id: 1'
        ].join('\n')
      );
    const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;
    // spawnSync: `run` drops stderr (the warnings) when the command succeeds.
    const runAll = (args: string[]) => {
      const r = spawnSync('node', [cliPath, ...args], {
        cwd: dir,
        encoding: 'utf-8'
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };

    // Both lockfiles pin the action at the same commit: the check passes.
    writeGhLock('1'.repeat(40));
    expect(
      run(['inventory', wf, '--offline', '--update-lock'], dir).status
    ).toBe(0);
    const ok = run(['inventory', wf, '--offline', '--check'], dir);
    expect(ok.status).toBe(0);
    expect(out(ok)).toContain('secureci.lock and actions.lock agree');

    // actions.lock pins another commit: --check and bare inventory fail,
    // even though secureci.lock matches the workflow (and offline).
    writeGhLock('9'.repeat(40));
    for (const args of [
      ['inventory', wf, '--offline', '--check'],
      ['inventory', wf, '--offline']
    ]) {
      const r = run(args, dir);
      expect(r.status).not.toBe(0);
      expect(out(r)).toContain(
        `Lockfiles disagree: ${scan} commit is 111111111111 in secureci.lock but 999999999999 in actions.lock`
      );
      expect(out(r)).toContain('gh actions-lock');
    }

    // --update-lock still writes secureci.lock, but warns.
    const update = runAll(['inventory', wf, '--offline', '--update-lock']);
    expect(update.status).toBe(0);
    expect(out(update)).toContain('Lockfiles disagree');

    // An actions.lock SecureCI can't read is a warning, not a failure.
    fs.writeFileSync(ghLock, "version: 'v9.9.9'\ndependencies: {}\n");
    const unreadable = runAll(['inventory', wf, '--offline', '--check']);
    expect(unreadable.status).toBe(0);
    expect(out(unreadable)).toContain('Could not compare with actions.lock');

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("inventory --update-lock with files keeps the other workflows' entries", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-merge-cli-'));
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const write = (name: string, uses: string) => {
      const file = path.join(wfDir, name);
      fs.writeFileSync(
        file,
        [
          'name: CI',
          'on: push',
          'jobs:',
          '  a:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          `      - uses: ${uses}`
        ].join('\n')
      );
      return file;
    };
    const scan = (c: string) => 'org/scan@' + c.repeat(40);
    const deploy = 'org/deploy@' + '2'.repeat(40);
    const a = write('a.yml', scan('1'));
    write('b.yml', deploy);
    const lock = path.join(dir, 'secureci.lock');
    const readLock = () => JSON.parse(fs.readFileSync(lock, 'utf-8')).actions;
    const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

    // Lock every workflow, plus transitive entries as an online run records
    // them: one pulled in by b.yml's action, one by a.yml's.
    expect(run(['inventory', '--offline', '--update-lock'], dir).status).toBe(
      0
    );
    const data = JSON.parse(fs.readFileSync(lock, 'utf-8'));
    data.actions['org/helper@v1'] = { commit: '4'.repeat(40), via: [deploy] };
    data.actions['org/old-dep@v1'] = {
      commit: '5'.repeat(40),
      via: [scan('1')]
    };
    fs.writeFileSync(lock, JSON.stringify(data));

    // Bump a.yml and update the lock for that file only: b.yml's entries
    // stay as locked, a.yml's old ones go.
    write('a.yml', scan('3'));
    const updated = run(['inventory', a, '--offline', '--update-lock'], dir);
    expect(updated.status).toBe(0);
    expect(out(updated)).toContain(
      'Kept 2 action(s) from secureci.lock for the other workflows'
    );
    expect(Object.keys(readLock()).sort()).toEqual(
      [deploy, 'org/helper@v1', scan('3')].sort()
    );
    expect(readLock()['org/helper@v1'].via).toEqual([deploy]);
    expect(run(['inventory', '--offline', '--check'], dir).status).toBe(0);

    // `pin --update-lock <file>` locks the same way.
    write('a.yml', scan('6'));
    expect(run(['pin', a, '--offline', '--update-lock'], dir).status).toBe(0);
    expect(Object.keys(readLock()).sort()).toEqual(
      [deploy, 'org/helper@v1', scan('6')].sort()
    );

    // With only GitHub's actions.lock, the other workflows' entries are
    // carried over from it into the new secureci.lock.
    fs.rmSync(lock);
    fs.writeFileSync(
      path.join(wfDir, 'actions.lock'),
      [
        "version: 'v0.0.2'",
        'dependencies:',
        `  '${deploy}':`,
        "    ref: 'v1'",
        `    commit: 'sha1-${'2'.repeat(40)}'`,
        '    owner_id: 1',
        '    repo_id: 1',
        "  'org/helper@v1':",
        "    ref: 'v1'",
        `    commit: 'sha1-${'4'.repeat(40)}'`,
        '    owner_id: 1',
        '    repo_id: 2'
      ].join('\n')
    );
    const switched = run(['inventory', a, '--offline', '--update-lock'], dir);
    expect(switched.status).toBe(0);
    expect(out(switched)).toContain(
      'Kept 2 action(s) from actions.lock for the other workflows'
    );
    expect(readLock()[deploy]).toEqual({
      commit: '2'.repeat(40),
      owner_id: 1,
      repo_id: 1
    });
    expect(Object.keys(readLock()).sort()).toEqual(
      [deploy, 'org/helper@v1', scan('6')].sort()
    );

    // If another workflow can't be read, what it uses is unknown, so nothing
    // in the previous lock is dropped.
    fs.writeFileSync(path.join(wfDir, 'broken.yml'), 'jobs: [');
    write('a.yml', scan('7'));
    // (spawnSync: `run` drops stderr when the command succeeds.)
    const unsure = spawnSync(
      'node',
      [cliPath, 'inventory', a, '--offline', '--update-lock'],
      { cwd: dir, encoding: 'utf-8' }
    );
    expect(unsure.status).toBe(0);
    expect(unsure.stderr).toContain(
      'broken.yml (Flow sequence in block collection'
    );
    expect(unsure.stderr).toContain('so every entry in secureci.lock is kept');
    expect(Object.keys(readLock()).sort()).toEqual(
      [deploy, 'org/helper@v1', scan('6'), scan('7')].sort()
    );

    // A lock that can't be read isn't overwritten for some of the workflows;
    // without file arguments it is rewritten as before.
    fs.rmSync(path.join(wfDir, 'broken.yml'));
    fs.writeFileSync(lock, '{not json');
    const bad = run(['inventory', a, '--offline', '--update-lock'], dir);
    expect(bad.status).not.toBe(0);
    expect(out(bad)).toContain('Could not read secureci.lock');
    expect(fs.readFileSync(lock, 'utf-8')).toBe('{not json');
    expect(run(['inventory', '--offline', '--update-lock'], dir).status).toBe(
      0
    );

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('inventory locks transitive dependencies and still reads a v1 lock', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-trans-cli-'));
    const wfDir = path.join(dir, 'repo', '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const repo = path.join(dir, 'repo');
    const wrap = 'org/wrap@' + '1'.repeat(40);
    const leaf = 'org/leaf@' + '2'.repeat(40);
    // Seed the action cache for the pinned composite action (offline).
    const home = path.join(dir, 'home');
    const cached = path.join(
      home,
      '.secureci',
      'actions-cache',
      'org',
      'wrap',
      '1'.repeat(40)
    );
    fs.mkdirSync(cached, { recursive: true });
    fs.writeFileSync(
      path.join(cached, 'action.yml'),
      [
        'name: wrap',
        'description: d',
        'runs:',
        '  using: composite',
        '  steps:',
        `    - uses: ${leaf}`
      ].join('\n')
    );
    const env = { ...process.env, HOME: home };
    const wf = path.join(wfDir, 'ci.yml');
    fs.writeFileSync(
      wf,
      [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: ${wrap}`
      ].join('\n')
    );
    const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

    const inv = JSON.parse(
      run(['inventory', wf, '--offline', '--dry-run'], repo, env).stdout
    );
    const leafEntry = inv.actions.find(
      (a: { uses: string }) => a.uses === leaf
    );
    expect(leafEntry.via).toEqual([wrap]);

    const write = run(
      ['inventory', wf, '--offline', '--update-lock'],
      repo,
      env
    );
    expect(write.status).toBe(0);
    expect(out(write)).toContain('2 action(s)');
    expect(out(write)).toContain('1 used by other actions');
    const lock = JSON.parse(
      fs.readFileSync(path.join(repo, 'secureci.lock'), 'utf-8')
    );
    expect(lock).toEqual({
      version: 2,
      actions: {
        [leaf]: { commit: '2'.repeat(40), via: [wrap] },
        [wrap]: { commit: '1'.repeat(40) }
      }
    });

    // A v1 lock (from 0.4.0 and earlier) is still checked: missing the
    // transitive entry, it reports it as new.
    fs.writeFileSync(
      path.join(repo, 'secureci.lock'),
      JSON.stringify({ version: 1, actions: { [wrap]: '1'.repeat(40) } })
    );
    const v1 = run(['inventory', wf, '--offline', '--check'], repo, env);
    expect(v1.status).not.toBe(0);
    expect(out(v1)).toContain(`New action not in secureci.lock: ${leaf}`);

    // An uncached dependency (offline) is a warning, not a crash.
    fs.rmSync(path.join(home, '.secureci'), { recursive: true, force: true });
    const missing = spawnSync(
      'node',
      [cliPath, 'inventory', wf, '--offline', '--dry-run'],
      { cwd: repo, env, encoding: 'utf-8' }
    );
    expect(missing.status).toBe(0);
    expect(JSON.parse(missing.stdout).actions).toHaveLength(1);
    expect(missing.stderr).toContain(`Could not read ${wrap}`);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('inventory --check fails when a locked repository was re-created', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-ident-cli-'));
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const scan = 'org/scan@' + '1'.repeat(40);
    const wf = path.join(wfDir, 'ci.yml');
    fs.writeFileSync(
      wf,
      [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: ${scan}`
      ].join('\n')
    );
    // A fake GitHub API: org/scan is now repository 99, owner 7. It has no
    // tarball, so the transitive walk just warns.
    const server = http.createServer((req, res) => {
      if (req.url === '/api/repos/org/scan') {
        res.writeHead(200);
        res.end(JSON.stringify({ id: 99, owner: { id: 7 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const env = {
      ...process.env,
      HOME: path.join(dir, 'home'),
      GITHUB_SERVER_URL: base,
      GITHUB_API_URL: `${base}/api`,
      GITHUB_TOKEN: 'test-token',
      no_proxy: '127.0.0.1,localhost',
      NO_PROXY: '127.0.0.1,localhost'
    };
    const runAsync = (args: string[]) =>
      new Promise<{ status: number; out: string }>((resolve) => {
        execFile(
          'node',
          [cliPath, ...args],
          { cwd: dir, env, encoding: 'utf-8' },
          (error, stdout, stderr) =>
            resolve({
              status: error ? ((error as { code?: number }).code ?? 1) : 0,
              out: stdout + stderr
            })
        );
      });

    try {
      // Writing records the identity.
      expect((await runAsync(['inventory', wf, '--update-lock'])).status).toBe(
        0
      );
      const lockFile = path.join(dir, 'secureci.lock');
      const lock = JSON.parse(fs.readFileSync(lockFile, 'utf-8'));
      expect(lock.actions[scan]).toEqual({
        commit: '1'.repeat(40),
        owner_id: 7,
        repo_id: 99
      });
      expect((await runAsync(['inventory', wf, '--check'])).status).toBe(0);

      // Same name and commit, different repository: fail.
      lock.actions[scan].repo_id = 42;
      fs.writeFileSync(lockFile, JSON.stringify(lock));
      const changed = await runAsync(['inventory', wf, '--check']);
      expect(changed.status).not.toBe(0);
      expect(changed.out).toContain('Repository changed');
      expect(changed.out).toContain('repo_id is now 99 (was 42)');

      // --offline can't look it up, so it doesn't check identity.
      expect(
        (await runAsync(['inventory', wf, '--offline', '--check'])).status
      ).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('inventory --check fails online when a locked action no longer resolves, and shows progress', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-gone-cli-'));
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const tag = 'org/scan@v1';
    const pinned = 'org/gone@' + '2'.repeat(40);
    const wf = path.join(wfDir, 'ci.yml');
    fs.writeFileSync(
      wf,
      [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: ${tag}`,
        `      - uses: ${pinned}`
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(dir, 'secureci.lock'),
      JSON.stringify({
        version: 2,
        actions: {
          [tag]: { commit: '1'.repeat(40) },
          [pinned]: { commit: '2'.repeat(40) }
        }
      })
    );
    // A fake GitHub where org/scan@v1 resolves until `gone` is set, and
    // org/gone doesn't exist. No tarballs: the transitive walk only warns.
    let gone = false;
    const server = http.createServer((req, res) => {
      if (!gone && req.url === '/api/repos/org/scan/commits/v1') {
        res.writeHead(200);
        res.end('1'.repeat(40));
        return;
      }
      if (!gone && req.url === '/api/repos/org/scan') {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const env = {
      ...process.env,
      HOME: path.join(dir, 'home'),
      GITHUB_SERVER_URL: base,
      GITHUB_API_URL: `${base}/api`,
      GITHUB_TOKEN: 'test-token',
      no_proxy: '127.0.0.1,localhost',
      NO_PROXY: '127.0.0.1,localhost'
    };
    const runAsync = (args: string[]) =>
      new Promise<{ status: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            'node',
            [cliPath, ...args],
            { cwd: dir, env, encoding: 'utf-8' },
            (error, stdout, stderr) =>
              resolve({
                status: error ? ((error as { code?: number }).code ?? 1) : 0,
                stdout,
                stderr
              })
          );
        }
      );

    try {
      // The pinned action's repository is gone: fail, though its commit
      // "resolves" without the network.
      const first = await runAsync(['inventory', wf, '--check']);
      expect(first.status).not.toBe(0);
      expect(first.stderr).toContain(`Repository gone: ${pinned}`);
      // Not a terminal: a notice, then a line per item, on stderr.
      expect(first.stderr).toContain('Resolving 2 action(s) over the network');
      expect(first.stderr).toContain(`Resolving tags [1/1] ${tag}`);
      expect(first.stderr).toContain('Checking repositories [1/1] org/gone');
      expect(first.stdout).not.toContain('Resolving tags');

      // Now the tag no longer resolves either: also a failure, naming the
      // locked commit; it isn't reported as "no longer used".
      gone = true;
      const second = await runAsync(['inventory', wf, '--check']);
      expect(second.status).not.toBe(0);
      expect(second.stderr).toContain(
        `Could not resolve ${tag} (locked at ${'1'.repeat(12)})`
      );
      expect(second.stdout + second.stderr).not.toContain('no longer used');

      // --offline can't resolve tags at all: a warning, not a failure, and
      // no network notice.
      const offline = await runAsync(['inventory', wf, '--offline', '--check']);
      expect(offline.status).toBe(0);
      expect(offline.stderr).toContain(
        `Not checked offline (tags need the network): ${tag}`
      );
      expect(offline.stderr).not.toContain('over the network');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pin rewrites tags to cached commit SHAs offline, honours pins.allow, and --check fails until everything is pinned', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-pin-cli-'));
    const wfDir = path.join(dir, '.github', 'workflows');
    const actionDir = path.join(dir, '.github', 'actions', 'local');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.mkdirSync(actionDir, { recursive: true });
    const wf = path.join(wfDir, 'ci.yml');
    const original = [
      'name: CI',
      'on: push',
      'jobs:',
      '  a:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      # checkout first',
      "      - uses: 'actions/checkout@v4' # v3",
      '      - uses: org/scan@v1',
      '      - uses: trusted/tool@v2',
      '      - uses: ./.github/actions/local',
      '      - uses: docker://alpine:3.20',
      ''
    ].join('\n');
    fs.writeFileSync(wf, original);
    const action = path.join(actionDir, 'action.yml');
    fs.writeFileSync(
      action,
      [
        'name: Local',
        'description: wraps a tool',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - uses: org/tool@v2',
        ''
      ].join('\n')
    );
    const contract = path.join(dir, 'contract.yml');
    fs.writeFileSync(contract, 'pins:\n  required: true\n  allow: [trusted]\n');

    // Seed the action cache, as an earlier `run`/`inventory` would have:
    // actions/checkout@v4 and org/tool@v2 resolve offline; org/scan@v1
    // doesn't.
    const home = path.join(dir, 'home');
    const checkout = 'c'.repeat(40);
    const tool = 'd'.repeat(40);
    for (const [repo, ref, sha] of [
      ['actions/checkout', 'v4', checkout],
      ['org/tool', 'v2', tool]
    ]) {
      const cache = path.join(home, '.secureci', 'actions-cache', repo);
      fs.mkdirSync(path.join(cache, sha), { recursive: true });
      fs.writeFileSync(
        path.join(cache, 'refs.json'),
        JSON.stringify({ [ref]: sha })
      );
    }
    const env = { ...process.env, HOME: home };
    const pin = (...args: string[]) => {
      const r = run(['pin', ...args], dir, env);
      return { status: r.status, out: r.stdout + r.stderr };
    };

    try {
      // --check changes nothing, lists what would change and fails.
      const check = pin('--offline', '--check', '--contract', contract);
      expect(check.status).not.toBe(0);
      expect(check.out).toContain(
        `.github/workflows/ci.yml:8 actions/checkout@v4 -> ${checkout.slice(0, 12)} (v4)`
      );
      expect(check.out).toContain(
        `.github/actions/local/action.yml:6 org/tool@v2 -> ${tool.slice(0, 12)} (v2)`
      );
      expect(check.out).toMatch(/ci\.yml:9 org\/scan@v1 could not be resolved/);
      expect(check.out).toContain('2 reference(s) would be pinned');
      expect(fs.readFileSync(wf, 'utf-8')).toBe(original);

      // Pinning rewrites only the resolvable references, in place.
      const pinned = pin('--offline', '--contract', contract);
      expect(pinned.out).toContain('Pinned 2 reference(s) in 2 file(s)');
      expect(fs.readFileSync(wf, 'utf-8')).toBe(
        original.replace(
          "'actions/checkout@v4' # v3",
          `'actions/checkout@${checkout}' # v4`
        )
      );
      expect(fs.readFileSync(action, 'utf-8')).toContain(
        `    - uses: org/tool@${tool} # v2\n`
      );

      // org/scan@v1 still can't be resolved, so --check still fails.
      expect(
        pin('--offline', '--check', '--contract', contract).status
      ).not.toBe(0);
      // Without the contract, trusted/tool@v2 must be pinned too.
      fs.writeFileSync(
        wf,
        fs
          .readFileSync(wf, 'utf-8')
          .replace('org/scan@v1', `org/scan@${'e'.repeat(40)}`)
      );
      const noContract = pin(
        '.github/workflows/ci.yml',
        '--offline',
        '--check'
      );
      expect(noContract.status).not.toBe(0);
      expect(noContract.out).toContain('trusted/tool@v2 could not be resolved');
      const clean = pin(
        '.github/workflows/ci.yml',
        '--offline',
        '--check',
        '--contract',
        contract
      );
      expect(clean.status).toBe(0);
      expect(clean.out).toContain('Nothing to pin');

      // --update-lock refreshes secureci.lock from the pinned workflows.
      expect(pin('--offline', '--update-lock', '--check').status).not.toBe(0);
      expect(
        pin('--offline', '--update-lock', '--contract', contract).status
      ).toBe(0);
      const lock = JSON.parse(
        fs.readFileSync(path.join(dir, 'secureci.lock'), 'utf-8')
      );
      expect(Object.keys(lock.actions)).toContain(
        `actions/checkout@${checkout}`
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('update moves an action to a tag or its latest release, re-pinning and refreshing secureci.lock', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-update-cli-'));
    const work = path.join(dir, 'work');
    const wfDir = path.join(work, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    // Fake GitHub: bare repositories under file://<dir>/server/<owner>/<repo>.git
    const server = path.join(dir, 'server');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
    const makeRepo = (name: string, tags: string[]): Record<string, string> => {
      const src = path.join(dir, 'src', name);
      fs.mkdirSync(src, { recursive: true });
      git(src, 'init', '-q', '-b', 'main');
      const shas: Record<string, string> = {};
      for (const tag of tags) {
        fs.writeFileSync(path.join(src, 'f'), tag);
        git(src, 'add', 'f');
        git(
          src,
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          'commit',
          '-q',
          '-m',
          tag
        );
        git(src, 'tag', tag);
        shas[tag] = git(src, 'rev-parse', 'HEAD');
      }
      const bare = path.join(server, `${name}.git`);
      fs.mkdirSync(path.dirname(bare), { recursive: true });
      git(dir, 'clone', '-q', '--bare', src, bare);
      return shas;
    };
    const checkout = makeRepo('actions/checkout', [
      'v4',
      'v6.0.0',
      'v7.0.1',
      'v7',
      'v8.0.0-beta.1'
    ]);
    const codeql = makeRepo('github/codeql-action', ['v3.1.0', 'v3']);
    // No version tags: --all leaves it alone.
    makeRepo('org/rolling', ['nightly']);

    const wf = path.join(wfDir, 'ci.yml');
    const original = [
      'name: CI',
      'on: push',
      'jobs:',
      '  a:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      `      - uses: actions/checkout@${checkout.v4} # v4`,
      '      - uses: github/codeql-action/init@v3',
      '      - uses: github/codeql-action/analyze@v3',
      '      - uses: org/rolling@main',
      ''
    ].join('\n');
    fs.writeFileSync(wf, original);
    const env = {
      ...process.env,
      HOME: path.join(dir, 'home'),
      GITHUB_SERVER_URL: `file://${server}`,
      GITHUB_TOKEN: '',
      GH_TOKEN: '',
      GH_CONFIG_DIR: path.join(dir, 'gh')
    };
    // stdout and stderr, also on success (warnings go to stderr).
    const update = (...args: string[]) => {
      const r = spawnSync('node', [cliPath, 'update', ...args], {
        cwd: work,
        env,
        encoding: 'utf-8'
      });
      return { status: r.status, out: r.stdout + r.stderr };
    };

    try {
      // Nothing named: an error, not a no-op.
      expect(update().status).not.toBe(0);
      const local = update('./.github/actions/x');
      expect(local.status).not.toBe(0);
      expect(local.out).toContain('is not an action reference');
      // An action the workflows don't use fails, changing nothing.
      const unused = update('actions/setup-node@v4');
      expect(unused.status).not.toBe(0);
      expect(unused.out).toContain('actions/setup-node is not used');
      // A ref that doesn't exist fails, changing nothing.
      const missing = update('actions/checkout@v99');
      expect(missing.status).not.toBe(0);
      expect(missing.out).toContain(
        'actions/checkout@v99 could not be resolved'
      );
      expect(fs.readFileSync(wf, 'utf-8')).toBe(original);

      // The exact tag asked for, pinned to its commit.
      const exact = update('actions/checkout@v6.0.0');
      expect(exact.status).toBe(0);
      expect(exact.out).toContain(
        `.github/workflows/ci.yml:7 actions/checkout@${checkout.v4} -> ${checkout['v6.0.0'].slice(0, 12)} (v6.0.0)`
      );
      expect(fs.readFileSync(wf, 'utf-8')).toContain(
        `      - uses: actions/checkout@${checkout['v6.0.0']} # v6.0.0\n`
      );
      // No secureci.lock to keep in step: none is created.
      expect(fs.existsSync(path.join(work, 'secureci.lock'))).toBe(false);

      // A major tag resolves to what it points at, keeping `# v7`.
      expect(update('actions/checkout@v7', wf).status).toBe(0);
      expect(fs.readFileSync(wf, 'utf-8')).toContain(
        `      - uses: actions/checkout@${checkout.v7} # v7\n`
      );

      // No version: the latest stable release (pre-releases ignored).
      // owner/repo moves every path of the repository; tag refs get pinned.
      fs.writeFileSync(
        path.join(work, 'secureci.lock'),
        '{"version":2,"actions":{}}\n'
      );
      expect(update('github/codeql-action').status).toBe(0);
      const updated = fs.readFileSync(wf, 'utf-8');
      expect(updated).toContain(
        `      - uses: github/codeql-action/init@${codeql['v3.1.0']} # v3.1.0\n`
      );
      expect(updated).toContain(
        `      - uses: github/codeql-action/analyze@${codeql['v3.1.0']} # v3.1.0\n`
      );
      // An existing secureci.lock is rewritten from the updated workflows.
      const lock = JSON.parse(
        fs.readFileSync(path.join(work, 'secureci.lock'), 'utf-8')
      );
      expect(Object.keys(lock.actions)).toContain(
        `github/codeql-action/init@${codeql['v3.1.0']}`
      );

      // Running it again changes nothing.
      const again = update('github/codeql-action');
      expect(again.status).toBe(0);
      expect(again.out).toContain('already at v3.1.0');

      // --all: every remote action to its latest release.
      const all = update('--all');
      expect(all.status).toBe(0);
      expect(fs.readFileSync(wf, 'utf-8')).toContain(
        `      - uses: actions/checkout@${checkout['v7.0.1']} # v7.0.1\n`
      );
      expect(all.out).toContain('Updated 1 reference(s) in 1 file(s)');
      expect(all.out).toContain(
        'org/rolling: no release found (no version tags)'
      );
      expect(all.out).toContain('1 action(s) could not be updated');
      expect(fs.readFileSync(wf, 'utf-8')).toContain(
        '      - uses: org/rolling@main\n'
      );

      // Only GitHub's actions.lock: not written, but flagged.
      fs.rmSync(path.join(work, 'secureci.lock'));
      fs.writeFileSync(path.join(wfDir, 'actions.lock'), 'version: v0.0.3\n');
      const gh = update('actions/checkout@v6.0.0');
      expect(gh.status).toBe(0);
      expect(gh.out).toContain('gh actions-lock');
      expect(fs.existsSync(path.join(work, 'secureci.lock'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pin resolves tags over the network (here a fake GitHub API)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-pin-net-'));
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    const wf = path.join(wfDir, 'ci.yml');
    fs.writeFileSync(
      wf,
      [
        'on: push',
        'jobs:',
        '  call:',
        '    uses: org/workflows/.github/workflows/build.yml@v1',
        ''
      ].join('\n')
    );
    const sha = 'f'.repeat(40);
    const server = http.createServer((req, res) => {
      if (req.url === '/api/repos/org/workflows/commits/v1') {
        res.writeHead(200);
        res.end(sha);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const env = {
      ...process.env,
      HOME: path.join(dir, 'home'),
      GITHUB_SERVER_URL: base,
      GITHUB_API_URL: `${base}/api`,
      GITHUB_TOKEN: 'test-token',
      no_proxy: '127.0.0.1,localhost',
      NO_PROXY: '127.0.0.1,localhost'
    };
    try {
      const result = await new Promise<{ status: number; out: string }>(
        (resolve) =>
          execFile(
            'node',
            [cliPath, 'pin'],
            { cwd: dir, env, encoding: 'utf-8' },
            (error, stdout, stderr) =>
              resolve({
                status: error ? ((error as { code?: number }).code ?? 1) : 0,
                out: stdout + stderr
              })
          )
      );
      expect(result.status).toBe(0);
      expect(fs.readFileSync(wf, 'utf-8')).toContain(
        `    uses: org/workflows/.github/workflows/build.yml@${sha} # v1\n`
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validate and inventory flag actions with known security advisories (#47)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-adv-cli-'));
    const fixtures = path.join(root, 'test', 'fixtures', 'advisories');
    const tjSha = '4'.repeat(40);
    const untagged = 'org/other@' + '5'.repeat(40);
    const wf = path.join(dir, 'ci.yml');
    fs.writeFileSync(
      wf,
      [
        'name: CI',
        'on: push',
        'permissions: {}',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - uses: tj-actions/changed-files@v45.0.7'
      ].join('\n')
    );
    const pinnedWf = path.join(dir, 'pinned.yml');
    fs.writeFileSync(
      pinnedWf,
      [
        'name: Pinned',
        'on: push',
        'permissions: {}',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: ${untagged}`
      ].join('\n')
    );
    // A fake GitHub API: advisories by ?affects=, and tag -> commit.
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url ?? '');
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/api/advisories') {
        const affects = url.searchParams.get('affects');
        const body =
          affects === 'tj-actions/changed-files'
            ? fs.readFileSync(
                path.join(fixtures, 'tj-actions-changed-files.json'),
                'utf8'
              )
            : affects === 'org/other'
              ? JSON.stringify([
                  {
                    ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
                    severity: 'critical',
                    summary: 'Bad',
                    vulnerabilities: [
                      {
                        package: { ecosystem: 'actions', name: 'org/other' },
                        vulnerable_version_range: '< 2.0.0',
                        first_patched_version: '2.0.0'
                      }
                    ]
                  }
                ])
              : '[]';
        res.writeHead(200);
        res.end(body);
        return;
      }
      if (
        url.pathname === '/api/repos/tj-actions/changed-files/commits/v45.0.7'
      ) {
        res.writeHead(200);
        res.end(tjSha);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const home = path.join(dir, 'home');
    const env = {
      ...process.env,
      HOME: home,
      GITHUB_SERVER_URL: base,
      GITHUB_API_URL: `${base}/api`,
      GITHUB_TOKEN: 'test-token',
      no_proxy: '127.0.0.1,localhost',
      NO_PROXY: '127.0.0.1,localhost'
    };
    const runAsync = (args: string[], runEnv: NodeJS.ProcessEnv = env) =>
      new Promise<{ status: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            'node',
            [cliPath, ...args],
            { cwd: dir, env: runEnv, encoding: 'utf-8' },
            (error, stdout, stderr) =>
              resolve({
                status: error ? ((error as { code?: number }).code ?? 1) : 0,
                stdout,
                stderr
              })
          );
        }
      );

    try {
      // validate: the high advisory is an error (fails), with its SARIF rule.
      const sarif = await runAsync(['validate', wf, '--format', 'sarif']);
      expect(sarif.status).not.toBe(0);
      const results = JSON.parse(sarif.stdout).runs[0].results;
      expect(results).toEqual([
        expect.objectContaining({
          ruleId: 'secureci/vulnerable-action',
          level: 'error',
          message: {
            text: expect.stringContaining(
              'jobs.a.steps[1]: tj-actions/changed-files@v45.0.7 has a known security advisory: GHSA-mrrh-fwg8-r2c3 (CVE-2025-30066, high)'
            )
          }
        })
      ]);
      expect(results[0].message.text).toContain(
        'first patched version: 46.0.1'
      );
      // One query per repository, cached under ~/.secureci/advisories.
      expect(
        requests.filter((r) => r.startsWith('/api/advisories')).length
      ).toBe(2);
      expect(
        fs.existsSync(
          path.join(
            home,
            '.secureci',
            'advisories',
            'tj-actions',
            'changed-files.json'
          )
        )
      ).toBe(true);

      // The cache answers the next run (and --offline), without the API.
      requests.length = 0;
      const text = await runAsync(['validate', wf]);
      expect(text.status).not.toBe(0);
      expect(text.stderr).toContain('GHSA-mrrh-fwg8-r2c3');
      expect(requests).toEqual([]);
      const cachedOffline = await runAsync(['validate', wf, '--offline']);
      expect(cachedOffline.status).not.toBe(0);

      // A contract can raise the bar: fail-on: critical lets this pass.
      const contract = path.join(dir, 'contract.yml');
      fs.writeFileSync(contract, 'advisories:\n  fail-on: critical\n');
      const relaxed = await runAsync([
        'validate',
        wf,
        '--contract',
        contract,
        '--format',
        'json'
      ]);
      expect(relaxed.status).toBe(0);
      expect(JSON.parse(relaxed.stdout).errors).toEqual([
        expect.objectContaining({ severity: 'warning' })
      ]);

      // --offline with nothing cached: skipped with a warning, not a failure.
      const fresh = await runAsync(['validate', wf, '--offline'], {
        ...env,
        HOME: path.join(dir, 'empty-home')
      });
      expect(fresh.status).toBe(0);
      expect(fresh.stderr).toContain(
        'Security advisories not checked for actions/checkout, tj-actions/changed-files (offline and not cached)'
      );

      // inventory --dry-run: the tag resolves, and an untagged SHA pin of
      // a repository with advisories is an "unknown version", not a finding.
      requests.length = 0;
      const inv = await runAsync(['inventory', wf, pinnedWf, '--dry-run']);
      expect(inv.status).toBe(0);
      const parsed = JSON.parse(inv.stdout);
      expect(parsed.advisories).toEqual([
        expect.objectContaining({
          uses: 'tj-actions/changed-files@v45.0.7',
          ghsaId: 'GHSA-mrrh-fwg8-r2c3',
          severity: 'high',
          firstPatched: '46.0.1'
        })
      ]);
      expect(parsed.advisoryUnknownVersions).toEqual([
        { uses: untagged, advisories: ['GHSA-xxxx-yyyy-zzzz'] }
      ]);

      // Human output: the finding, and the unknown version as info.
      const human = await runAsync(['inventory', wf, pinnedWf]);
      expect(human.status).toBe(0);
      expect(human.stderr).toContain(
        '[ERROR] tj-actions/changed-files@v45.0.7 has a known security advisory: GHSA-mrrh-fwg8-r2c3'
      );
      // v45.0.7 is past the medium advisory's range (< 41.0.0).
      expect(human.stderr).not.toContain('GHSA-mcph-m25j-8j63');
      expect(human.stdout).toContain(`${untagged}: unknown version`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validate --contract reads owner/repo/path@sha from another repository', () => {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'secureci-remote-contract-')
    );
    const sha = 'c'.repeat(40);
    // Seed the action cache the fetcher reads for a SHA-pinned ref, under a
    // temporary HOME, so no network is needed.
    const home = path.join(dir, 'home');
    const cached = path.join(
      home,
      '.secureci',
      'actions-cache',
      'my-org',
      'standards',
      sha,
      'contracts'
    );
    fs.mkdirSync(cached, { recursive: true });
    fs.writeFileSync(
      path.join(cached, 'standard.yml'),
      'required:\n  - uses: org/security-scan\n'
    );
    const wf = path.join(dir, 'ci.yml');
    fs.writeFileSync(
      wf,
      [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: org/deploy@v1'
      ].join('\n')
    );
    const env = { ...process.env, HOME: home, GITHUB_TOKEN: '', GH_TOKEN: '' };
    const uses = `my-org/standards/contracts/standard.yml@${sha}`;

    const res = run(
      ['validate', wf, '--contract', uses, '--format', 'json'],
      dir,
      env
    );
    // The remote contract is enforced: the required scan is missing.
    expect(res.status).not.toBe(0);
    const report = JSON.parse(res.stdout);
    expect(JSON.stringify(report.errors)).toContain('org/security-scan');
    // ...and the report records exactly which contract version was used.
    expect(report.contract).toEqual({
      source: uses,
      ref: sha,
      commit: sha,
      pinned: true
    });
    // A pinned ref doesn't warn.
    expect(res.stderr).not.toContain('moving ref');

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('shows effective values, marking built-in defaults, in config list', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-cfg-home-'));
    const env = { ...process.env, HOME: home };
    run(['config', 'set', 'container-memory', '512m'], tempDir, env);
    const out = run(['config', 'list'], tempDir, env).stdout;
    expect(out).toContain('container-runtime=docker (default)');
    expect(out).toContain('container-memory=512m');
    expect(out).toContain('container-image=(unset)');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('uses consistent, capitalised help text', () => {
    const help = run(['--help']).stdout + run(['run', '--help']).stdout;
    expect(help).not.toMatch(
      /display help for command|output the version number/
    );
    expect(help).toContain('Show help');
  });

  it('lists workflows with secureci list', () => {
    const result = run(['list'], tempDir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ci.yml: Hello CI');
  });

  it('generates a valid workflow with secureci init workflow and refuses to clobber it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-init-'));
    const out = path.join(dir, '.github', 'workflows', 'secureci.yml');

    // Bare `init` is ambiguous, so it shows help (listing the workflow
    // subcommand) and writes nothing.
    const bare = run(['init'], dir);
    expect(bare.stdout + bare.stderr).toContain('workflow');
    expect(fs.existsSync(out)).toBe(false);

    // --no-pin keeps tag refs and needs no network.
    const first = run(['init', 'workflow', '--no-pin'], dir);
    expect(first.status).toBe(0);
    // It tells the user code scanning must be enabled for the SARIF upload.
    expect(first.stdout).toMatch(/code scanning must be enabled/i);
    expect(fs.existsSync(out)).toBe(true);
    // The action ref is this CLI's own release tag (package.json version).
    const { version } = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')
    );
    expect(fs.readFileSync(out, 'utf-8')).toContain(
      `uses: secure-ci/cli@v${version}\n`
    );

    // The generated workflow passes our own validator.
    expect(run(['validate', out], dir).status).toBe(0);

    // A second run won't overwrite without --force.
    const second = run(['init', 'workflow', '--no-pin'], dir);
    expect(second.status).not.toBe(0);
    expect(second.stderr).toContain('already exists');

    // --no-upload keeps contents: read only and the file still validates.
    const forced = run(
      ['init', 'workflow', '--no-upload', '--no-pin', '--force'],
      dir
    );
    expect(forced.status).toBe(0);
    expect(forced.stdout).not.toMatch(/code scanning must be enabled/i);
    const content = fs.readFileSync(out, 'utf-8');
    expect(content).not.toContain('security-events');
    expect(content).not.toContain('actions: read');
    expect(content).toContain('upload-sarif: false');
    expect(run(['validate', out], dir).status).toBe(0);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('pins the generated workflow to commit SHAs, keeping a tag it cannot resolve', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-init-pin-'));
    const out = path.join(dir, '.github', 'workflows', 'secureci.yml');
    const { version } = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')
    );
    // Seed the action cache so --offline resolves actions/checkout@v4 but
    // not secure-ci/cli@v<version>.
    const home = path.join(dir, 'home');
    const checkout = 'c'.repeat(40);
    const cache = path.join(
      home,
      '.secureci',
      'actions-cache',
      'actions/checkout'
    );
    fs.mkdirSync(path.join(cache, checkout), { recursive: true });
    fs.writeFileSync(
      path.join(cache, 'refs.json'),
      JSON.stringify({ v4: checkout })
    );
    const env = { ...process.env, HOME: home };
    // spawnSync: the warnings go to stderr, which run() drops on success.
    const init = (...args: string[]) => {
      const r = spawnSync('node', [cliPath, 'init', 'workflow', ...args], {
        encoding: 'utf-8',
        cwd: dir,
        env
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };

    try {
      const partial = init('--offline');
      expect(partial.status).toBe(0);
      let content = fs.readFileSync(out, 'utf-8');
      expect(content).toContain(`uses: actions/checkout@${checkout} # v4\n`);
      // Unresolvable refs stay on their tag, with a warning naming them.
      expect(content).toContain(`uses: secure-ci/cli@v${version}\n`);
      expect(partial.stdout + partial.stderr).toContain(
        `secure-ci/cli@v${version} could not be resolved`
      );
      expect(partial.stdout + partial.stderr).toContain('secureci pin');

      // With both refs cached, every action is pinned and the file validates.
      const cli = 'a'.repeat(40);
      const cliCache = path.join(
        home,
        '.secureci',
        'actions-cache',
        'secure-ci/cli'
      );
      fs.mkdirSync(path.join(cliCache, cli), { recursive: true });
      fs.writeFileSync(
        path.join(cliCache, 'refs.json'),
        JSON.stringify({ [`v${version}`]: cli })
      );
      const full = init('--offline', '--force');
      expect(full.status).toBe(0);
      expect(full.stdout + full.stderr).not.toMatch(/could not be resolved/);
      content = fs.readFileSync(out, 'utf-8');
      expect(content).toContain(`uses: actions/checkout@${checkout} # v4\n`);
      expect(content).toContain(`uses: secure-ci/cli@${cli} # v${version}\n`);
      expect(run(['validate', out], dir, env).status).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('upload sends validate and inventory to the App with an OIDC token', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-upload-cli-'));
    const wfDir = path.join(dir, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(
      path.join(wfDir, 'ci.yml'),
      [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: org/scan@${'1'.repeat(40)}`
      ].join('\n')
    );
    // One fake server plays GitHub's OIDC issuer and the App.
    const seen: Array<{ url?: string; auth?: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({ url: req.url, auth: req.headers.authorization, body });
        if (req.url?.startsWith('/token')) {
          res.writeHead(200);
          res.end(JSON.stringify({ value: 'oidc-token' }));
          return;
        }
        res.writeHead(req.url === '/runner/uploads' ? 202 : 404);
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const env = {
      ...process.env,
      HOME: path.join(dir, 'home'),
      ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/token?api-version=2.0`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
      GITHUB_SHA: 'c'.repeat(40),
      no_proxy: '127.0.0.1,localhost',
      NO_PROXY: '127.0.0.1,localhost'
    };
    try {
      const result = await new Promise<{ status: number; out: string }>(
        (resolve) => {
          execFile(
            'node',
            [cliPath, 'upload', '--url', base],
            { cwd: dir, env, encoding: 'utf-8' },
            (error, stdout, stderr) =>
              resolve({
                status: error ? ((error as { code?: number }).code ?? 1) : 0,
                out: stdout + stderr
              })
          );
        }
      );
      expect(result.status).toBe(0);
      const token = seen.find((r) => r.url?.startsWith('/token'));
      expect(token?.auth).toBe('Bearer request-token');
      expect(token?.url).toContain(`audience=${encodeURIComponent(base)}`);
      const upload = seen.find((r) => r.url === '/runner/uploads');
      expect(upload?.auth).toBe('Bearer oidc-token');
      const body = JSON.parse(upload?.body ?? '{}');
      expect(body).toMatchObject({
        version: 1,
        commit: 'c'.repeat(40),
        workflows: ['.github/workflows/ci.yml']
      });
      // One file: validate prints its flat report, which the App accepts.
      expect(body.validate).toMatchObject({ file: '.github/workflows/ci.yml' });
      expect(
        body.inventory['.github/workflows/ci.yml'].actions.map(
          (a: { uses: string }) => a.uses
        )
      ).toEqual([`org/scan@${'1'.repeat(40)}`]);
      // Listed in help since v1.7.0.
      expect(run(['--help']).stdout).toMatch(/^\s+upload\b/m);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
