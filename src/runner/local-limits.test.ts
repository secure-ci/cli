import { describe, it, expect } from 'vitest';
import {
  environmentNote,
  platformWarnings,
  unsupportedFeatures
} from './local-limits';
import type { Job, Step, WorkflowFile } from '../types';

const job = (steps: Step[], extra: Partial<Job> = {}): Job => ({
  ...extra,
  steps
});

const warn = (
  labels: string[],
  steps: Step[],
  extra: Partial<Job> = {},
  workflowShell?: string
) => platformWarnings('b', job(steps, extra), labels, workflowShell);

describe('platformWarnings', () => {
  it('is empty for an ubuntu job with ordinary steps', () => {
    expect(
      warn(
        ['ubuntu-latest'],
        [
          { run: 'ls /usr/local' },
          { run: 'echo', shell: 'pwsh' },
          { uses: 'actions/checkout@v4' }
        ]
      )
    ).toEqual([]);
  });

  it('names cmd and powershell steps by name, id or index', () => {
    expect(
      warn(
        ['ubuntu-latest'],
        [
          { name: 'Build', run: 'dir', shell: 'cmd' },
          { id: 'sign', run: 'x', shell: 'powershell' },
          { run: 'ver', shell: 'cmd /C {0}' }
        ]
      )
    ).toEqual([
      'jobs.b: shell: cmd doesn\'t exist on Linux, so these steps will fail: "Build", steps[2]',
      'jobs.b: shell: powershell doesn\'t exist on Linux, so these steps will fail: "sign"'
    ]);
  });

  it('takes the shell from the step, then job, then workflow defaults', () => {
    const steps: Step[] = [{ id: 'a', run: 'x' }];
    expect(warn(['ubuntu-latest'], steps, {}, 'cmd')[0]).toContain(
      'shell: cmd'
    );
    expect(
      warn(
        ['ubuntu-latest'],
        steps,
        { defaults: { run: { shell: 'bash' } } },
        'cmd'
      )
    ).toEqual([]);
    expect(
      warn(['ubuntu-latest'], [{ run: 'x', shell: 'bash' }], {}, 'cmd')
    ).toEqual([]);
  });

  it('warns about pwsh only on windows and macos jobs', () => {
    for (const label of ['windows-latest', 'macos-14']) {
      expect(warn([label], [{ id: 'p', run: 'x', shell: 'pwsh' }])).toEqual([
        'jobs.b: shell: pwsh works only if the image has PowerShell: "p"'
      ]);
    }
  });

  it('says run: steps without a shell use bash on windows jobs only', () => {
    expect(warn(['windows-2022'], [{ name: 'T', run: 'npm test' }])).toEqual([
      'jobs.b: GitHub runs run: steps without shell: with pwsh on Windows, but here they run with bash: "T"'
    ]);
    expect(warn(['macos-latest'], [{ run: 'npm test' }])).toEqual([]);
  });

  it.each(['type C:\\temp\\x', 'ls /Users/runner/work', 'open /Applications/'])(
    'flags the platform-only path in %s',
    (run) => {
      expect(warn(['macos-latest'], [{ id: 's', run }])).toEqual([
        'jobs.b: Windows and macOS paths (C:\\, /Users/runner, /Applications/) don\'t exist in a Linux container: "s"'
      ]);
    }
  );

  it('leaves other paths, and ubuntu jobs, alone', () => {
    expect(
      warn(['macos-latest'], [{ run: 'curl https://x/Users/list' }])
    ).toEqual([]);
    expect(warn(['ubuntu-latest'], [{ run: 'echo C:\\x' }])).toEqual([]);
  });
});

describe('unsupportedFeatures', () => {
  const workflow = (jobs: Record<string, Job>): WorkflowFile => ({
    name: 'w',
    on: 'push',
    jobs
  });

  it('is empty when no job declares environment: or id-token: write', () => {
    const wf = workflow({ a: { permissions: 'write-all' } });
    expect(unsupportedFeatures(wf, ['a'])).toEqual({
      environment: [],
      idToken: []
    });
  });

  it("lists the given jobs only, with job permissions replacing the workflow's", () => {
    const wf = {
      ...workflow({
        a: { environment: 'prod' },
        b: { permissions: { contents: 'read' } },
        c: { environment: 'prod' }
      }),
      permissions: { 'id-token': 'write' as const }
    };
    expect(unsupportedFeatures(wf, ['a', 'b'])).toEqual({
      environment: ['a'],
      idToken: ['a']
    });
  });
});

describe('environmentNote', () => {
  const workflow = {
    name: 'w',
    on: 'push',
    jobs: {
      a: { environment: 'PRODUCTION' },
      b: { environment: { name: '${{ inputs.env }}' } },
      c: {}
    }
  } as unknown as WorkflowFile;
  const named = (ids: string[]): string => ids.join(', ');

  it('is undefined when nothing is left unloaded', () => {
    expect(
      environmentNote(workflow, ['a', 'c'], 'production', named)
    ).toBeUndefined();
    expect(environmentNote(workflow, ['c'], undefined, named)).toBeUndefined();
  });

  it('keeps an expression true without naming it unloaded', () => {
    expect(
      environmentNote(workflow, ['a', 'b'], 'production', named)
    ).toContain(
      "other environments' secrets and vars aren't (b where environment: evaluates to another one)"
    );
  });
});
