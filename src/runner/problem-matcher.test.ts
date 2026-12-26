import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const resolveContainerRuntimeMock = vi.fn();
const fetchActionMock = vi.fn();
/** Set to make `/proc/self/fd` unavailable, as on macOS. */
const noProc = vi.hoisted(() => ({ on: false, swapped: '' }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readlinkSync: (file: string) => {
      if (noProc.on) throw new Error('no /proc');
      return actual.readlinkSync(file);
    },
    statSync: (file: string) =>
      actual.statSync(noProc.on && noProc.swapped ? noProc.swapped : file)
  };
});

vi.mock('./container-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./container-runtime')>()),
  resolveContainerRuntime: () => resolveContainerRuntimeMock()
}));

vi.mock('./action-fetcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./action-fetcher')>()),
  fetchAction: () => fetchActionMock()
}));

import {
  containerMounts,
  formatMatch,
  parseMatchers,
  ProblemMatchers,
  readMatcherFile
} from './problem-matcher';
import { executeWorkflow } from './executor';
import { logger } from '../utils/logger';

/** As shipped by actions/setup-node. */
const TSC = {
  owner: 'tsc',
  pattern: [
    {
      regexp:
        '^([^\\s].*)[\\(:](\\d+)[,:](\\d+)(?:\\):\\s+|\\s+-\\s+)(error|warning|info)\\s+(TS\\d+)\\s*:\\s*(.*)$',
      file: 1,
      line: 2,
      column: 3,
      severity: 4,
      code: 5,
      message: 6
    }
  ]
};

/** As shipped by actions/setup-node. */
const ESLINT = {
  owner: 'eslint-stylish',
  pattern: [
    { regexp: '^([^\\s].*)$', file: 1 },
    {
      regexp: '^\\s+(\\d+):(\\d+)\\s+(error|warning|info)\\s+(.*)\\s\\s+(.*)$',
      line: 1,
      column: 2,
      severity: 3,
      message: 4,
      code: 5,
      loop: true
    }
  ]
};

const GCC = {
  owner: 'gcc',
  pattern: [
    {
      regexp:
        '^(.*?):(\\d+):(\\d*):?\\s+(?:fatal\\s+)?(warning|error):\\s+(.*)$',
      file: 1,
      line: 2,
      column: 3,
      severity: 4,
      message: 5
    }
  ]
};

function file(...matchers: object[]): string {
  return JSON.stringify({ problemMatcher: matchers });
}

function matchersFor(...matchers: object[]): ProblemMatchers {
  const set = new ProblemMatchers();
  set.add(parseMatchers(file(...matchers)));
  return set;
}

function scan(set: ProblemMatchers, ...lines: string[]): string[] {
  return set.scan(lines).map((m) => `${m.severity} ${formatMatch(m)}`);
}

/** Everything logged through console, one entry per call. */
function captureLogs(): string[] {
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((message: unknown) => {
      // eslint-disable-next-line no-control-regex
      logs.push(String(message).replace(/\x1b\[[0-9;]*m/g, ''));
    });
  }
  return logs;
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-matcher-'));
  noProc.on = false;
  noProc.swapped = '';
});
afterEach(() => {
  vi.restoreAllMocks();
  logger.clearSecrets();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(relative: string, content: string): string {
  const target = path.join(tmp, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}

describe('parseMatchers', () => {
  const one = (pattern: object[], extra: object = {}) =>
    file({ owner: 'x', pattern, ...extra });

  it.each([
    ['not JSON at all: hunter2', 'it is not valid JSON'],
    ['[]', 'it has no "problemMatcher" list'],
    [file({ pattern: [{ regexp: 'a', message: 0 }] }), 'has no owner'],
    [one([]), "matcher 'x' has no patterns"],
    [
      one([{ regexp: '(a)', message: 1 }], { severity: 'fatal' }),
      "matcher 'x' has an unsupported severity"
    ],
    [
      one([{ regexp: '(?i)secret', message: 0 }]),
      "matcher 'x': pattern 1 is not a valid JavaScript regular expression (Invalid group)"
    ],
    [
      one([{ regexp: '(a)', file: 2, message: 1 }]),
      "matcher 'x': 'file' is not a group of pattern 1"
    ],
    [
      one([
        { regexp: '(a)', message: 1 },
        { regexp: '(a)', message: 1 }
      ]),
      "matcher 'x': 'message' is set twice"
    ],
    [one([{ regexp: '(a)', file: 1 }]), "matcher 'x' never sets 'message'"],
    [
      one([{ regexp: '(a)', message: 1, loop: true }]),
      "matcher 'x': only the last of several patterns may set 'loop'"
    ],
    [
      one([
        { regexp: '(a)', message: 1 },
        { regexp: '(a)', file: 1, loop: true }
      ]),
      "matcher 'x': the 'loop' pattern must set 'message'"
    ],
    [file(TSC, { ...TSC, owner: 'TSC' }), "owner 'TSC' is used twice"]
  ])('rejects %s', (content, reason) => {
    expect(() => parseMatchers(content)).toThrow(reason);
  });

  it('rejects a regexp that V8 cannot run, without quoting it', () => {
    const nested = '('.repeat(30_000) + 'a' + ')'.repeat(30_000);
    expect(() => parseMatchers(one([{ regexp: nested, message: 0 }]))).toThrow(
      new Error(
        "matcher 'x': pattern 1 is not a valid JavaScript regular expression (Stack overflow)"
      )
    );
  });

  it('never echoes the file contents', () => {
    for (const content of [
      'hunter2',
      one([{ regexp: 'hunter2(', message: 0 }])
    ]) {
      let message = '';
      try {
        parseMatchers(content);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain('hunter2');
    }
  });
});

describe('ProblemMatchers', () => {
  it('matches a single-line matcher (tsc), ignoring colour codes', () => {
    expect(
      scan(
        matchersFor(TSC),
        'Compiling...',
        '\x1b[96msrc/a.ts\x1b[0m(3,7): \x1b[91merror\x1b[0m TS2322: Type mismatch.'
      )
    ).toEqual(['error src/a.ts:3:7: Type mismatch. (TS2322)']);
  });

  it('matches a looping multi-line matcher (eslint stylish)', () => {
    expect(
      scan(
        matchersFor(ESLINT),
        'src/a.js',
        "  1:5  error    'x' is never used   no-unused-vars",
        '  2:1  warning  Unexpected console   no-console',
        '',
        '  9:9  error    orphaned line   nope'
      )
    ).toEqual([
      "error src/a.js:1:5: 'x' is never used (no-unused-vars)",
      'warning src/a.js:2:1: Unexpected console (no-console)'
    ]);
  });

  it('forgets a half-matched multi-line matcher on reset', () => {
    const set = matchersFor(ESLINT);
    scan(set, 'src/a.js');
    set.reset();
    expect(scan(set, '  1:5  error  message   rule')).toEqual([]);
  });

  it('takes severity from the line, else the matcher, else error', () => {
    const pattern = [{ regexp: '^(\\w*)\\|(.+)$', severity: 1, message: 2 }];
    expect(
      scan(
        matchersFor({ owner: 'a', severity: 'warning', pattern }),
        'NOTICE|n',
        '|w',
        'info|skipped'
      )
    ).toEqual(['notice n', 'warning w']);
    expect(scan(matchersFor({ owner: 'a', pattern }), '|e')).toEqual([
      'error e'
    ]);
  });

  it('leaves out missing parts and roots the file at fromPath', () => {
    const set = matchersFor({
      owner: 'msbuild',
      fromPath: 'lib/lib.csproj',
      pattern: [
        {
          regexp: '^(\\S*) ?L(\\d*) C(\\d*) (.*)$',
          file: 1,
          line: 2,
          column: 3,
          message: 4
        }
      ]
    });
    expect(
      scan(set, 'A.cs L4 C m', 'L C9 only column', '/abs/B.cs L C x', 'L C ')
    ).toEqual([
      'error lib/A.cs:4: m',
      'error only column',
      'error /abs/B.cs: x'
    ]);
  });

  it('lets the newest matcher win and replaces an owner case-insensitively', () => {
    const fixed = (owner: string, message: string) => ({
      owner,
      pattern: [{ regexp: `^(?:go)()$|${message}`, message: 0 }]
    });
    const set = matchersFor(fixed('a', 'old'));
    set.add(parseMatchers(file(fixed('b', 'other'))));
    expect(scan(set, 'go')).toEqual(['error go']);
    set.add(parseMatchers(file(fixed('A', 'new'))));
    expect(scan(set, 'old', 'new', 'other')).toEqual([
      'error new',
      'error other'
    ]);
    set.remove(['a', 'B']);
    expect(scan(set, 'go', 'new', 'other')).toEqual([]);
  });

  it('drops a catastrophic matcher with one warning and keeps the others', () => {
    const logs = captureLogs();
    const set = new ProblemMatchers(50);
    set.add(
      parseMatchers(
        file(
          { owner: 'evil', pattern: [{ regexp: '^(a+)+$', message: 0 }] },
          GCC
        )
      )
    );
    const bad = 'a'.repeat(60) + '!';
    const started = Date.now();
    expect(scan(set, 'aaa', 'x.c:1:2: error: boom', bad, bad)).toEqual([
      'error aaa',
      'error x.c:1:2: boom'
    ]);
    expect(scan(set, bad, 'aaa')).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(logs).toEqual([
      "[WARN] Removing problem matcher 'evil': its regexp timed out 3 times."
    ]);
  });

  it('drops a matcher whose regexp fails only when run, without quoting it', () => {
    const logs = captureLogs();
    const set = new ProblemMatchers();
    // V8 compiles lazily, so this throws on the first line, not here.
    const regexp = new RegExp('('.repeat(30_000) + 'a' + ')'.repeat(30_000));
    set.add([
      {
        owner: 'deep',
        patterns: [{ regexp, groups: { message: 0 }, loop: false }]
      },
      ...parseMatchers(file(GCC))
    ]);
    expect(scan(set, 'x.c:1:2: error: boom', 'a')).toEqual([
      'error x.c:1:2: boom'
    ]);
    expect(logs).toEqual([
      "[WARN] Removing problem matcher 'deep': its regexp failed (Stack overflow)."
    ]);
  });

  it('gives stderr every matcher the step had, with each owner once', () => {
    const fixed = (owner: string, message: string) =>
      parseMatchers(
        file({ owner, pattern: [{ regexp: `^${message}$`, message: 0 }] })
      );
    const set = new ProblemMatchers();
    const stderr = () =>
      set.scanStderr(['before', 'old', 'new', 'gone']).map((m) => m.message);
    set.add(fixed('a', 'before'));
    set.beginStep();
    set.add(fixed('b', 'old'));
    set.add(fixed('B', 'new'));
    set.add(fixed('c', 'gone'));
    set.remove(['a', 'b', 'c']);
    expect(stderr()).toEqual(['before', 'new', 'gone']);
    // The removals still count for stdout and for later steps.
    expect(scan(set, 'before', 'new', 'gone')).toEqual([]);
    set.beginStep();
    expect(stderr()).toEqual([]);
  });

  it('keeps a matcher that timed out on either stream dropped', () => {
    const evil = {
      owner: 'evil',
      pattern: [{ regexp: '^(a+)+$', message: 0 }]
    };
    const bad = 'a'.repeat(60) + '!';
    for (const first of ['scan', 'scanStderr'] as const) {
      const logs = captureLogs();
      const set = new ProblemMatchers(50);
      set.beginStep();
      set.add(parseMatchers(file(evil)));
      set[first]([bad]);
      expect(set.scan(['aaa'])).toEqual([]);
      expect(set.scanStderr(['aaa'])).toEqual([]);
      expect(logs).toHaveLength(1);
      vi.restoreAllMocks();
    }
  });

  it('keeps a matcher whose batch takes longer than one timeout', () => {
    const logs = captureLogs();
    const set = new ProblemMatchers(20);
    set.add(parseMatchers(file(GCC)));
    const lines = Array.from(
      { length: 200_000 },
      (_, i) => `x.c:${i}:1: error: boom`
    );
    expect(set.scan(lines)).toHaveLength(lines.length);
    expect(logs).toEqual([]);
  });
});

describe('readMatcherFile', () => {
  let workspace: string;
  let exchange: string;
  beforeEach(() => {
    workspace = path.join(tmp, 'workspace');
    exchange = path.join(tmp, 'exchange');
    write('workspace/sub/m.json', 'in-workspace');
    write('exchange/actions/abc/m.json', 'in-action');
    write('secret.json', 'hunter2');
    write('workspace-evil/m.json', 'sibling');
  });

  const inContainer = (matcherPath: string) =>
    readMatcherFile(
      matcherPath,
      workspace,
      containerMounts(workspace, exchange)
    );

  it('reads any path for a host step, relative to the workspace', () => {
    expect(readMatcherFile('sub/m.json', workspace)).toBe('in-workspace');
    expect(readMatcherFile('../secret.json', workspace)).toBe('hunter2');
  });

  it('maps container paths under the two mounts to the host', () => {
    expect(inContainer('/secureci-workspace/sub/m.json')).toBe('in-workspace');
    expect(inContainer('sub/m.json')).toBe('in-workspace');
    expect(inContainer('/secureci-exchange/actions/abc/m.json')).toBe(
      'in-action'
    );
    fs.symlinkSync('sub/m.json', path.join(workspace, 'link.json'));
    expect(inContainer('link.json')).toBe('in-workspace');
  });

  it.each([
    '/etc/passwd',
    '../secret.json',
    '/secureci-workspace/../secret.json',
    '/secureci-workspace-evil/m.json',
    '/secureci-exchange/../secret.json'
  ])('refuses %s from a container', (matcherPath) => {
    expect(() => inContainer(matcherPath)).toThrow(
      'it is outside the directories mounted into the container'
    );
  });

  it('refuses a symlink that leaves its mount', () => {
    fs.symlinkSync(
      path.join(tmp, 'secret.json'),
      path.join(workspace, 'file.json')
    );
    fs.symlinkSync(tmp, path.join(workspace, 'dir'));
    fs.symlinkSync(
      path.join(workspace, 'sub/m.json'),
      path.join(exchange, 'cross.json')
    );
    for (const matcherPath of [
      'file.json',
      'dir/secret.json',
      '/secureci-exchange/cross.json'
    ]) {
      expect(() => inContainer(matcherPath)).toThrow(
        'it is outside the directories mounted into the container'
      );
    }
  });

  it('checks the file it opened where /proc is not available', () => {
    noProc.on = true;
    expect(inContainer('sub/m.json')).toBe('in-workspace');
    // The path now names another file than the one that was opened.
    noProc.swapped = path.join(tmp, 'secret.json');
    expect(() => inContainer('sub/m.json')).toThrow(
      'it is outside the directories mounted into the container'
    );
  });

  it('requires a regular file of at most 1 MiB', () => {
    expect(() => readMatcherFile('missing.json', workspace)).toThrow(
      'it does not exist'
    );
    expect(() => readMatcherFile('sub', workspace)).toThrow(
      'it is not a regular file'
    );
    execFileSync('mkfifo', [path.join(workspace, 'fifo')]);
    expect(() => inContainer('fifo')).toThrow('it is not a regular file');
    write('workspace/big.json', 'x'.repeat(1024 * 1024 + 1));
    expect(() => inContainer('big.json')).toThrow('it is larger than 1 MiB');
    write('workspace/max.json', 'x'.repeat(1024 * 1024));
    expect(inContainer('max.json')).toHaveLength(1024 * 1024);
  });
});

describe('problem matchers in a run', () => {
  function workflow(steps: string): string {
    return write(
      'workflow.yml',
      `name: M\non: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`
    );
  }

  const run = (steps: string) => executeWorkflow(workflow(steps));

  const annotations = (logs: string[]) =>
    // Not the tools' own lines, as printed or logged from stderr.
    logs.filter(
      (l) =>
        /^\[(ERROR|WARN|INFO)\] \S+:\d+:\d+: /.test(l) &&
        !/\n|: (error|warning): |\): error TS/.test(l)
    );

  const tscLine = (n: number) => `a.ts(${n},1): error TS1: bad ${n}`;

  beforeEach(() => {
    vi.spyOn(process, 'cwd').mockReturnValue(tmp);
    resolveContainerRuntimeMock.mockReset().mockResolvedValue(null);
    fetchActionMock.mockReset();
  });

  it('applies matchers from where they are added, across steps, until removed', async () => {
    const tsc = write('tsc.json', file(TSC));
    const logs = captureLogs();

    const result = await run(`
      - run: |
          echo '${tscLine(1)}'
          echo '::add-matcher::${tsc}'
          echo '${tscLine(2)}'
      - run: |
          echo '${tscLine(3)}'
      - run: |
          echo '::stop-commands::t0'
          echo '::remove-matcher owner=tsc::'
          echo '${tscLine(4)}'
          echo '::t0::'
          echo '::remove-matcher owner=TSC::'
          echo '${tscLine(5)}'
`);

    expect(result.success).toBe(true);
    expect(annotations(logs)).toEqual([
      '[ERROR] a.ts:2:1: bad 2 (TS1)',
      '[ERROR] a.ts:3:1: bad 3 (TS1)',
      '[ERROR] a.ts:4:1: bad 4 (TS1)'
    ]);
    // The output itself is printed unchanged.
    expect(logs.join('\n')).toContain(tscLine(2));
  });

  it('matches stderr after stdout, without carrying state between them', async () => {
    write('m.json', file(ESLINT, GCC));
    const logs = captureLogs();

    const result = await run(`
      - run: |
          echo '::add-matcher::m.json'
          echo 'main.c:4:2: warning: unused' >&2
          echo '  7:7  error  from stderr   rule' >&2
          echo 'src/a.js'
      - run: |
          echo 'main.c:5:1: error: in a failing step' >&2
          exit 1
      - if: always()
        run: |
          echo '::remove-matcher::m.json'
      - if: always()
        run: |
          echo 'main.c:6:1: error: removed' >&2
`);

    expect(result.success).toBe(false);
    expect(annotations(logs)).toEqual([
      '[WARN] main.c:4:2: unused',
      '[ERROR] main.c:5:1: in a failing step'
    ]);
  });

  it('matches stderr when the same step adds and then removes the matcher', async () => {
    write('gcc.json', file(GCC));
    const logs = captureLogs();

    const result = await run(`
      - run: |
          echo '::add-matcher::gcc.json'
          echo 'main.c:1:1: error: compiling' >&2
          echo '::remove-matcher owner=gcc::'
      - run: |
          echo 'main.c:2:1: error: a later step' >&2
`);

    expect(result.success).toBe(true);
    expect(annotations(logs)).toEqual(['[ERROR] main.c:1:1: compiling']);
  });

  it('logs no warning for a step that prints a group', async () => {
    const logs = captureLogs();

    await run(`
      - run: |
          echo '::group::Build'
          echo '::endgroup::'
`);

    expect(logs.filter((l) => l.startsWith('[WARN]'))).toEqual([]);
  });

  it('logs a notice as info, and masks secrets in matches', async () => {
    write(
      'm.json',
      file({
        owner: 'n',
        severity: 'notice',
        pattern: [
          {
            regexp: '^(f):(1):(2) key=([^-]+)',
            file: 1,
            line: 2,
            column: 3,
            message: 4
          }
        ]
      })
    );
    const logs = captureLogs();

    await run(`
      - run: |
          echo '::add-matcher::m.json'
          echo 'f:1:2 key=topsecret-value'
          echo '::add-mask::topsecret-value'
`);

    expect(annotations(logs)).toEqual(['[INFO] f:1:2: ***']);
    expect(logs.join('\n')).not.toContain('topsecret');
  });

  it('warns once about each bad matcher command and runs on', async () => {
    write('bad.json', 'hunter2');
    const logs = captureLogs();

    const result = await run(`
      - run: |
          echo '::add-matcher::bad.json'
          echo '::add-matcher::none.json'
          echo '::add-matcher::'
          echo '::remove-matcher owner=a::b.json'
          echo '::remove-matcher::'
          echo '::remove-matcher::none.json'
`);

    expect(result.success).toBe(true);
    expect(logs.filter((l) => l.startsWith('[WARN]'))).toEqual([
      '[WARN] Problem matcher bad.json not added: it is not valid JSON.',
      '[WARN] Problem matcher none.json not added: it does not exist.',
      '[WARN] ::add-matcher:: needs a file path.',
      '[WARN] ::remove-matcher:: takes an owner or a file path, not both.',
      '[WARN] ::remove-matcher:: needs an owner or a file path.',
      '[WARN] Problem matcher none.json not removed: it does not exist.'
    ]);
    expect(logs.join('\n')).not.toMatch(/\[WARN\].*hunter2/);
  });

  it('keeps each job to its own matchers', async () => {
    write('tsc.json', file(TSC));
    const logs = captureLogs();

    await executeWorkflow(
      write(
        'two.yml',
        `name: M
on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo '::add-matcher::tsc.json'
  b:
    needs: a
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo '${tscLine(1)}'
`
      )
    );

    expect(annotations(logs)).toEqual([]);
  });

  it('matches a JavaScript action on the host, both streams', async () => {
    write('action/m.json', file(GCC));
    write(
      'action/index.js',
      `console.log('::add-matcher::' + __dirname + '/m.json');
       console.log('x.c:1:1: error: out');
       console.error('x.c:2:1: error: err');`
    );
    fetchActionMock.mockResolvedValue(
      write(
        'action/action.yml',
        'name: A\ndescription: d\nruns:\n  using: node20\n  main: index.js\n'
      )
    );
    const logs = captureLogs();

    const result = await run('      - uses: owner/action@v1\n');

    expect(result.jobs[0].steps[0].error).toBeUndefined();
    expect(annotations(logs)).toEqual([
      '[ERROR] x.c:1:1: out',
      '[ERROR] x.c:2:1: err'
    ]);
  });

  it('reads only mounted files for a job container', async () => {
    write('tsc.json', file(TSC));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-out-'));
    fs.writeFileSync(path.join(outside, 'gcc.json'), file(GCC));
    const ok = { success: true, stderr: '', exitCode: 0, timedOut: false };
    resolveContainerRuntimeMock.mockResolvedValue({
      name: 'docker',
      start: vi.fn().mockResolvedValue({ success: true, id: 'c' }),
      stop: vi.fn().mockResolvedValue(undefined),
      stopSync: vi.fn(),
      exec: vi.fn().mockImplementation(async (_id, opts) => ({
        ...ok,
        stdout: opts.command?.includes('/script.')
          ? [
              '::add-matcher::/secureci-workspace/tsc.json',
              `::add-matcher::${outside}/gcc.json`,
              tscLine(1),
              'x.c:1:1: error: host file not read'
            ].join('\n')
          : '',
        stderr: opts.command?.includes('/script.') ? tscLine(2) : ''
      }))
    });
    const logs = captureLogs();

    try {
      await executeWorkflow(workflow('      - run: make\n'), {
        containerRuntime: 'docker'
      });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }

    expect(annotations(logs)).toEqual([
      '[ERROR] a.ts:1:1: bad 1 (TS1)',
      '[ERROR] a.ts:2:1: bad 2 (TS1)'
    ]);
    expect(logs).toContain(
      `[WARN] Problem matcher ${outside}/gcc.json not added: it is outside the directories mounted into the container.`
    );
  });

  it("applies the container rule, with its own mounts, to a Docker action's output from a host job", async () => {
    write('tsc.json', file(TSC));
    fetchActionMock.mockResolvedValue(
      write(
        'docker/action.yml',
        'name: D\ndescription: d\nruns:\n  using: docker\n  image: docker://alpine\n'
      )
    );
    const hostFile = write('docker/gcc.json', file(GCC));
    resolveContainerRuntimeMock.mockResolvedValue({
      name: 'docker',
      execute: vi.fn().mockImplementation(async ({ exchangeDir }) => {
        fs.writeFileSync(path.join(exchangeDir, 'eslint.json'), file(ESLINT));
        return {
          success: true,
          exitCode: 0,
          timedOut: false,
          stdout: [
            `::add-matcher::${hostFile}`,
            '::add-matcher::tsc.json',
            '::add-matcher::/secureci-exchange/eslint.json',
            'src/a.js',
            '  1:5  error  from the action   rule'
          ].join('\n'),
          stderr: tscLine(3)
        };
      })
    });
    const logs = captureLogs();

    await executeWorkflow(workflow('      - uses: owner/docker@v1\n'), {
      containerRuntime: 'host'
    });

    expect(annotations(logs)).toEqual([
      '[ERROR] src/a.js:1:5: from the action (rule)',
      '[ERROR] a.ts:3:1: bad 3 (TS1)'
    ]);
    expect(logs).toContain(
      `[WARN] Problem matcher ${hostFile} not added: it is outside the directories mounted into the container.`
    );
  });
});
