import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { executeWorkflow } from './executor';
import { logger } from '../utils/logger';
import type { RunOptions, WorkflowResult } from '../types';

describe('run --environment (#89)', () => {
  let dir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-executor-env-'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    logger.clearSecrets();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(lines: string[], name = 'wf.yml'): string {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join('\n'));
    return file;
  }

  const printed = (spy: ReturnType<typeof vi.spyOn>, text: string): string[] =>
    spy.mock.calls
      .flat()
      .map(String)
      .filter((line) => line.includes(text));

  const options: RunOptions = {
    containerRuntime: 'host',
    secrets: { TOKEN: 'fake-repo-token', OTHER: 'fake-other' },
    vars: { REGION: 'repo-region' },
    environment: {
      name: 'production',
      secrets: { TOKEN: 'fake-env-token' },
      vars: { REGION: 'env-region' }
    }
  };

  /** Each job's step output, by job label. */
  const outputs = (result: WorkflowResult): Record<string, string> =>
    Object.fromEntries(
      result.jobs.map((job) => [
        job.job,
        job.steps.map((step) => (step.output ?? '').trim()).join('\n')
      ])
    );

  const show =
    'echo "T=${{ secrets.TOKEN }} O=${{ secrets.OTHER }} R=${{ vars.REGION }}"';
  const plain = 'T=fake-repo-token O=fake-other R=repo-region';
  const loaded = 'T=fake-env-token O=fake-other R=env-region';

  it('gives the values only to jobs in the selected environment', async () => {
    const result = await executeWorkflow(
      write([
        'name: E',
        'on: push',
        'jobs:',
        '  before:',
        '    runs-on: ubuntu-latest',
        `    steps: [{ run: '${show}' }]`,
        '  deploy:',
        '    runs-on: ubuntu-latest',
        '    environment: { name: Production, url: "https://example.com" }',
        `    steps: [{ run: '${show}' }]`,
        '  staging:',
        '    runs-on: ubuntu-latest',
        '    environment: staging',
        `    steps: [{ run: '${show}' }]`,
        '  after:',
        '    needs: deploy',
        '    runs-on: ubuntu-latest',
        `    steps: [{ run: '${show}' }]`
      ]),
      options
    );

    expect(result.success).toBe(true);
    expect(outputs(result)).toEqual({
      before: plain,
      deploy: loaded,
      staging: plain,
      after: plain
    });
  });

  it('evaluates environment: for each matrix combination', async () => {
    const result = await executeWorkflow(
      write([
        'name: E',
        'on: push',
        'jobs:',
        '  deploy:',
        '    strategy: { matrix: { env: [staging, production, dev] } }',
        '    runs-on: ubuntu-latest',
        '    environment: ${{ matrix.env }}',
        `    steps: [{ run: '${show}' }]`
      ]),
      { ...options, parallel: 3 }
    );

    expect(outputs(result)).toEqual({
      'deploy (env: staging)': plain,
      'deploy (env: production)': loaded,
      'deploy (env: dev)': plain
    });
  });

  it('evaluates environment: from inputs, needs and repository vars', async () => {
    const result = await executeWorkflow(
      write([
        'name: E',
        'on: push',
        'jobs:',
        '  pick:',
        '    runs-on: ubuntu-latest',
        '    outputs: { env: "${{ steps.p.outputs.env }}" }',
        '    steps: [{ id: p, run: \'echo env=prod >> "$GITHUB_OUTPUT"\' }]',
        '  deploy:',
        '    needs: pick',
        '    runs-on: ubuntu-latest',
        "    environment: ${{ format('{0}{1}', needs.pick.outputs.env, vars.SUFFIX) }}",
        `    steps: [{ run: '${show}' }]`
      ]),
      { ...options, vars: { REGION: 'repo-region', SUFFIX: 'uction' } }
    );

    expect(outputs(result).deploy).toBe(loaded);
  });

  it('uses the values in env, if:, outputs and composite actions', async () => {
    write(
      [
        'name: C',
        'description: c',
        'inputs: { token: {} }',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - run: echo "SEEN=composite ${{ inputs.token }} ${{ vars.REGION }}" >> "$GITHUB_ENV"',
        '      shell: bash'
      ],
      'act/action.yml'
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const result = await executeWorkflow(
        write([
          'name: E',
          'on: push',
          'env: { WF: "${{ secrets.TOKEN }}" }',
          'jobs:',
          '  deploy:',
          '    runs-on: ubuntu-latest',
          '    environment: production',
          '    env: { JOB: "${{ vars.REGION }}" }',
          '    outputs: { region: "${{ vars.REGION }}" }',
          '    steps:',
          '      - run: echo "$WF $JOB ${{ github.token == \'\' }}"',
          "      - if: vars.REGION == 'env-region' && secrets.TOKEN == 'fake-env-token'",
          '        run: echo if-ran',
          '      - uses: ./act',
          '        with: { token: "${{ secrets.TOKEN }}" }',
          '      - run: echo "$SEEN"',
          '  after:',
          '    needs: deploy',
          '    runs-on: ubuntu-latest',
          '    steps: [{ run: "echo ${{ needs.deploy.outputs.region }}" }]'
        ]),
        options
      );

      expect(result.success).toBe(true);
      expect(outputs(result).deploy).toBe(
        // {} is the composite step's (empty) outputs.
        'fake-env-token env-region true\nif-ran\n{}\ncomposite fake-env-token env-region'
      );
      expect(outputs(result).after).toBe('env-region');
    } finally {
      cwd.mockRestore();
    }
  });

  it('keeps github.token the same as secrets.GITHUB_TOKEN', async () => {
    const result = await executeWorkflow(
      write([
        'name: E',
        'on: push',
        'jobs:',
        '  deploy:',
        '    runs-on: ubuntu-latest',
        '    environment: production',
        '    steps: [{ run: "echo ${{ github.token }}" }]'
      ]),
      {
        ...options,
        secrets: { GITHUB_TOKEN: 'fake-repo-token' },
        environment: {
          name: 'production',
          secrets: { GITHUB_TOKEN: 'fake-env-token' },
          vars: {}
        }
      }
    );

    expect(outputs(result).deploy).toBe('fake-env-token');
  });

  it("decides a job's if: from the repository's vars only", async () => {
    const result = await executeWorkflow(
      write([
        'name: E',
        'on: push',
        'jobs:',
        '  deploy:',
        "    if: vars.REGION == 'repo-region'",
        '    runs-on: ubuntu-latest',
        '    environment: production',
        `    steps: [{ run: '${show}' }]`
      ]),
      options
    );

    expect(outputs(result).deploy).toBe(loaded);
  });

  it('masks the values from the start, in jobs that do not get them too', async () => {
    await executeWorkflow(
      write([
        'name: E',
        'on: push',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps: [{ name: "leak fake-env-token", run: "true" }]'
      ]),
      options
    );

    expect(printed(logSpy, 'fake-env-token')).toEqual([]);
    expect(printed(logSpy, 'leak ***').length).toBeGreaterThan(0);
  });

  it.each([
    ['inherit', '    secrets: inherit', 'fake-other'],
    ['a mapping', '    secrets: { TOKEN: "${{ secrets.TOKEN }}" }', '']
  ])(
    'overlays in a called workflow without passing more secrets (%s)',
    async (_name, secretsLine, other) => {
      write(
        [
          'name: Called',
          'on: workflow_call',
          'jobs:',
          '  ship:',
          '    runs-on: ubuntu-latest',
          '    environment: production',
          `    steps: [{ run: '${show}' }]`,
          '  plain:',
          '    runs-on: ubuntu-latest',
          `    steps: [{ run: '${show}' }]`
        ],
        'called.yml'
      );
      const result = await executeWorkflow(
        write([
          'name: Caller',
          'on: push',
          'jobs:',
          '  release:',
          '    uses: ./called.yml',
          secretsLine
        ]),
        options
      );

      expect(result.success).toBe(true);
      const lines = result.jobs[0].steps.map((s) => (s.output ?? '').trim());
      expect(lines.sort()).toEqual([
        `T=fake-env-token O=${other} R=env-region`,
        `T=fake-repo-token O=${other} R=repo-region`
      ]);
      expect(printed(warnSpy, 'no job that ran')).toEqual([]);
    }
  );

  const mixed = [
    'name: E',
    'on: push',
    'jobs:',
    '  deploy:',
    '    runs-on: ubuntu-latest',
    '    environment: production',
    '    steps: [{ run: "true" }]',
    '  locked:',
    '    runs-on: ubuntu-latest',
    '    environment: staging',
    '    steps: [{ run: "true" }]',
    '  any:',
    '    strategy: { matrix: { env: [production] } }',
    '    runs-on: ubuntu-latest',
    '    environment: ${{ matrix.env }}',
    '    steps: [{ run: "true" }]'
  ];

  it('notes at the start the jobs whose environment is not loaded', async () => {
    await executeWorkflow(write(mixed), options);

    expect(printed(logSpy, 'environment:')).toEqual([
      expect.stringContaining(
        "environment: only \"production\" is loaded (--environment): other environments' secrets and vars aren't (jobs.locked, and jobs.any where environment: evaluates to another one) and protection rules aren't applied"
      )
    ]);
    expect(printed(warnSpy, 'no job that ran')).toEqual([]);
  });

  it('says --environment loads them when it is not given', async () => {
    await executeWorkflow(write(mixed), { containerRuntime: 'host' });

    expect(printed(logSpy, 'environment:')).toEqual([
      expect.stringContaining(
        "environment: isn't applied in a local run (jobs.deploy, jobs.locked, jobs.any): environment secrets and vars aren't loaded (load them with --environment <name>, or pass them with --secret/--var) and protection rules aren't applied"
      )
    ]);
  });

  it.each([
    ['none declares it', { job: undefined }, 'staging2'],
    ['its job is not selected', { job: 'locked' }, 'production']
  ])('warns once when %s', async (_name, extra, name) => {
    await executeWorkflow(write(mixed), {
      ...options,
      ...extra,
      environment: { name, secrets: {}, vars: {} }
    });

    expect(printed(warnSpy, 'no job that ran')).toEqual([
      expect.stringContaining(
        `--environment ${name}: no job that ran declares environment: ${name}, so its secrets and vars weren't used`
      )
    ]);
  });

  it('warns when run on an action, which has no environment', async () => {
    await executeWorkflow(
      write(
        [
          'name: A',
          'description: a',
          'runs:',
          '  using: composite',
          '  steps: [{ run: "true", shell: bash }]'
        ],
        'action.yml'
      ),
      options
    );

    expect(printed(warnSpy, 'no job that ran')).toHaveLength(1);
  });
});
