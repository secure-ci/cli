/**
 * GitHub Actions problem matchers: `::add-matcher::` files whose regexps
 * turn a tool's output lines into error, warning and notice annotations.
 * Follows the runner's IssueMatcher and OutputManager. Matcher files and
 * their regexps come from a step's output, so both are treated as untrusted.
 * https://github.com/actions/runner/blob/main/docs/adrs/0276-problem-matchers.md
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { logger } from '../utils/logger';
import { CONTAINER_EXCHANGE_DIR, CONTAINER_WORKDIR } from './container-runtime';

const FIELDS = [
  'file',
  'fromPath',
  'line',
  'column',
  'severity',
  'code',
  'message'
] as const;
type Field = (typeof FIELDS)[number];
type Captures = Partial<Record<Field, string>>;

interface Pattern {
  regexp: RegExp;
  /** Field -> the regexp group that holds it. */
  groups: Partial<Record<Field, number>>;
  loop: boolean;
}

export interface MatcherConfig {
  owner: string;
  severity?: string;
  fromPath?: string;
  patterns: Pattern[];
}

export interface ProblemMatch {
  severity: 'error' | 'warning' | 'notice';
  message: string;
  file?: string;
  line?: string;
  column?: string;
  code?: string;
}

/** An `::add-matcher::` / `::remove-matcher::` command in a step's output. */
export interface MatcherCommand {
  action: 'add' | 'remove';
  /** The number of output lines printed before it. */
  at: number;
  file: string;
  owner?: string;
}

/** A directory mounted into a container, and where it is on this machine. */
export interface ContainerMount {
  container: string;
  host: string;
}

const SEVERITIES = ['error', 'warning', 'notice'] as const;
const MAX_FILE_BYTES = 1024 * 1024;
/** The runner's per-match time limit and number of attempts. */
const TIMEOUT_MS = 1000;
const MAX_ATTEMPTS = 3;
const OUTSIDE = 'it is outside the directories mounted into the container';

// eslint-disable-next-line no-control-regex
const COLOR_CODES = /\x1b\[[0-9;]*m?/g;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

/** The entries of a matcher file. Errors never quote the file. */
function matcherList(content: string): Record<string, unknown>[] {
  let data: unknown;
  try {
    data = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    // JSON.parse's own message quotes the text
    throw new Error('it is not valid JSON');
  }
  const list = asRecord(data).problemMatcher;
  if (!Array.isArray(list)) {
    throw new Error('it has no "problemMatcher" list');
  }
  return list.map(asRecord);
}

/** V8's message is "...: /<source>/: <reason>"; only the reason is safe. */
function regexpReason(error: unknown): string {
  const { message } = error as Error;
  return message.slice(message.lastIndexOf(': ') + 2);
}

/** The regexp and the size of its match array (its groups, plus one). */
function compile(
  source: unknown,
  label: string
): { regexp: RegExp; size: number } {
  try {
    const regexp = new RegExp(typeof source === 'string' ? source : '');
    // An extra empty alternative always matches, exposing the group count.
    const size = new RegExp(`${regexp.source}|`).exec('')!.length;
    return { regexp, size };
  } catch (error) {
    throw new Error(
      `${label} is not a valid JavaScript regular expression (${regexpReason(error)})`,
      { cause: error }
    );
  }
}

function parseMatcher(raw: Record<string, unknown>): MatcherConfig {
  const { owner, severity, fromPath, pattern } = raw;
  if (typeof owner !== 'string' || !owner) {
    throw new Error('a matcher has no owner');
  }
  const name = `matcher '${owner}'`;
  if (
    severity !== undefined &&
    severity !== '' &&
    !SEVERITIES.some((s) => s === String(severity).toLowerCase())
  ) {
    throw new Error(`${name} has an unsupported severity`);
  }
  if (!Array.isArray(pattern) || pattern.length === 0) {
    throw new Error(`${name} has no patterns`);
  }

  const seen = new Set<Field>();
  const patterns = pattern.map((entry: unknown, i): Pattern => {
    const config = asRecord(entry);
    const { regexp, size } = compile(
      config.regexp,
      `${name}: pattern ${i + 1}`
    );
    const groups: Pattern['groups'] = {};
    for (const field of FIELDS) {
      const group = config[field];
      if (group === undefined || group === null) continue;
      if (seen.has(field)) {
        throw new Error(`${name}: '${field}' is set twice`);
      }
      if (
        typeof group !== 'number' ||
        !Number.isInteger(group) ||
        group < 0 ||
        group >= size
      ) {
        throw new Error(
          `${name}: '${field}' is not a group of pattern ${i + 1}`
        );
      }
      seen.add(field);
      groups[field] = group;
    }
    const loop = config.loop === true;
    if (loop && (i === 0 || i !== pattern.length - 1)) {
      throw new Error(
        `${name}: only the last of several patterns may set 'loop'`
      );
    }
    if (loop && groups.message === undefined) {
      throw new Error(`${name}: the 'loop' pattern must set 'message'`);
    }
    return { regexp, groups, loop };
  });
  if (!seen.has('message')) throw new Error(`${name} never sets 'message'`);

  return {
    owner,
    severity: typeof severity === 'string' ? severity : undefined,
    fromPath: typeof fromPath === 'string' ? fromPath : undefined,
    patterns
  };
}

/** Parse and validate a matcher file, by the runner's rules. */
export function parseMatchers(content: string): MatcherConfig[] {
  const configs = matcherList(content).map(parseMatcher);
  const owners = new Set<string>();
  for (const { owner } of configs) {
    if (owners.has(owner.toLowerCase())) {
      throw new Error(`owner '${owner}' is used twice`);
    }
    owners.add(owner.toLowerCase());
  }
  return configs;
}

/** Directories mounted into a step's container, as docker run sets them up. */
export function containerMounts(
  workspace: string,
  exchangeDir: string
): ContainerMount[] {
  return [
    { container: CONTAINER_WORKDIR, host: workspace },
    { container: CONTAINER_EXCHANGE_DIR, host: exchangeDir }
  ];
}

/**
 * The real path of the file behind `fd`. Asking about the open file (not the
 * path again) means a symlink swapped by a still-running container process
 * can't pass the check for a file other than the one that will be read.
 */
function openedPath(fd: number, hostPath: string): string {
  try {
    return fs.readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    // No /proc (macOS, Windows): resolve the path and confirm it's this file.
    const real = fs.realpathSync(hostPath);
    const opened = fs.fstatSync(fd);
    const resolved = fs.statSync(real);
    if (opened.dev !== resolved.dev || opened.ino !== resolved.ino) {
      throw new Error(OUTSIDE);
    }
    return real;
  }
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * The content of the matcher file a step named. For a host step any path goes
 * (the step has that access already). For container output (`mounts`), the
 * path is a container path: it must lie in a mounted directory, and still do
 * so once symlinks are resolved, so it can't be used to read host files.
 */
export function readMatcherFile(
  file: string,
  workspace: string,
  mounts?: ContainerMount[]
): string {
  let hostPath = path.resolve(workspace, file);
  let root: string | undefined;
  if (mounts) {
    const wanted = path.posix.resolve(CONTAINER_WORKDIR, file);
    const mount = mounts.find((m) => wanted.startsWith(`${m.container}/`));
    if (!mount) throw new Error(OUTSIDE);
    root = mount.host;
    hostPath = path.join(
      root,
      ...path.posix.relative(mount.container, wanted).split('/')
    );
  }

  let fd: number;
  try {
    // Non-blocking, so opening a FIFO doesn't wait for a writer.
    fd = fs.openSync(
      hostPath,
      fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)
    );
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    throw new Error(
      code === 'ENOENT' ? 'it does not exist' : `it can't be opened (${code})`,
      { cause: error }
    );
  }
  try {
    if (root && !isInside(fs.realpathSync(root), openedPath(fd, hostPath))) {
      throw new Error(OUTSIDE);
    }
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error('it is not a regular file');
    }
    // One byte over the limit tells a too-large file, even one still growing.
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    let read: number;
    do {
      read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      length += read;
    } while (read > 0 && length < buffer.length);
    if (length > MAX_FILE_BYTES) throw new Error('it is larger than 1 MiB');
    return buffer.toString('utf-8', 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

interface ExecJob {
  regexp: RegExp;
  lines: string[];
  results: (RegExpExecArray | null)[];
  next: number;
}

const execScript = new vm.Script(
  'for (; job.next < job.lines.length; job.next++) job.results[job.next] = job.regexp.exec(job.lines[job.next]);'
);
const sandbox: { job?: ExecJob } = {};
const execContext = vm.createContext(sandbox);

/**
 * Run `regexp` over `lines` under a time limit, which is what interrupts a
 * catastrophically backtracking pattern. One VM call covers many lines (a
 * call per line costs ~100µs). On `failure`, `results` stops short of the
 * line that timed out MAX_ATTEMPTS times, or that the regexp threw on.
 */
function execLines(
  regexp: RegExp,
  lines: string[],
  timeoutMs: number
): { results: (RegExpExecArray | null)[]; failure?: string } {
  const job: ExecJob = { regexp, lines, results: [], next: 0 };
  sandbox.job = job;
  let attempts = 0;
  let failure: string | undefined;
  while (job.next < lines.length && !failure) {
    const start = job.next;
    try {
      execScript.runInContext(execContext, { timeout: timeoutMs });
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
        // V8 compiles lazily: some patterns only fail once they run.
        failure = `failed (${regexpReason(error)})`;
        break;
      }
      // A long batch that made progress is not a slow line.
      attempts = job.next === start ? attempts + 1 : 0;
      if (attempts === MAX_ATTEMPTS) {
        failure = `timed out ${MAX_ATTEMPTS} times`;
      }
    }
  }
  sandbox.job = undefined;
  return { results: job.results.slice(0, job.next), failure };
}

function capture(
  running: Captures | undefined,
  pattern: Pattern,
  groups: RegExpExecArray
): Captures {
  const values: Captures = {};
  for (const field of FIELDS) {
    const group = pattern.groups[field];
    // Values from earlier patterns win, as in the runner.
    values[field] =
      running?.[field] ??
      (group === undefined ? undefined : (groups[group] ?? ''));
  }
  return values;
}

/** One registered matcher and, for multi-line ones, its partial match. */
class Matcher {
  /** What patterns 0..n-2 have captured so far. */
  private state: (Captures | undefined)[] = [];

  constructor(readonly config: MatcherConfig) {}

  get owner(): string {
    return this.config.owner.toLowerCase();
  }

  reset(): void {
    this.state = [];
  }

  /** Feed one line: `groups` is each pattern's regexp result for it. */
  match(groups: (RegExpExecArray | null)[]): Captures | undefined {
    const { patterns } = this.config;
    const last = patterns.length - 1;
    for (let i = last; i >= 0; i--) {
      const running = i > 0 ? this.state[i - 1] : undefined;
      if (i > 0 && !running) continue;
      const found = groups[i];
      if (i < last) {
        this.state[i] = found
          ? capture(running, patterns[i], found)
          : undefined;
      } else if (found) {
        this.reset();
        if (patterns[i].loop) this.state[i - 1] = running;
        return capture(running, patterns[i], found);
      } else if (i > 0) {
        this.state[i - 1] = undefined;
      }
    }
    return undefined;
  }

  /** The annotation for a completed match, if it makes one. */
  annotation(values: Captures): ProblemMatch | undefined {
    const severity = (
      values.severity ||
      this.config.severity ||
      'error'
    ).toLowerCase();
    const level = SEVERITIES.find((s) => s === severity);
    const message = values.message?.trim();
    if (!level || !message) return undefined;

    const number = (value: string | undefined) =>
      value && /^\d+$/.test(value) ? String(Number(value)) : undefined;
    let file = values.file?.trim() || undefined;
    const fromPath = values.fromPath || this.config.fromPath;
    if (file && fromPath && !path.posix.isAbsolute(file)) {
      file = path.posix.join(path.posix.dirname(fromPath), file);
    }
    return {
      severity: level,
      message,
      file,
      line: number(values.line),
      column: number(values.column),
      code: values.code?.trim() || undefined
    };
  }
}

function without(matchers: Matcher[], owners: string[]): Matcher[] {
  const gone = new Set(owners.map((owner) => owner.toLowerCase()));
  return matchers.filter((m) => !gone.has(m.owner));
}

/** A job's registered problem matchers. */
export class ProblemMatchers {
  /** In priority order: the newest first. */
  private matchers: Matcher[] = [];
  /** Those registered at any point of the current step, for its stderr. */
  private step: Matcher[] = [];

  constructor(private readonly timeoutMs: number = TIMEOUT_MS) {}

  /** Register matchers, replacing any with the same owner. */
  add(configs: MatcherConfig[]): void {
    const added = configs.map((c) => new Matcher(c));
    const owners = configs.map((c) => c.owner);
    this.matchers = [...added, ...without(this.matchers, owners)];
    this.step = [...added, ...without(this.step, owners)];
  }

  remove(owners: string[]): void {
    this.matchers = without(this.matchers, owners);
  }

  /** A new step: its stderr starts with the matchers registered now. */
  beginStep(): void {
    this.step = [...this.matchers];
  }

  /** Forget partial multi-line matches (a new step or stream). */
  reset(): void {
    [...this.matchers, ...this.step].forEach((matcher) => matcher.reset());
  }

  /** The annotations in `output`, the next lines of stdout. */
  scan(output: string[]): ProblemMatch[] {
    return this.scanWith(this.matchers, output);
  }

  /**
   * The annotations in a step's stderr. It isn't interleaved with stdout, so
   * a matcher added and removed around a command would never see what that
   * command wrote there: use every matcher the step had.
   */
  scanStderr(output: string[]): ProblemMatch[] {
    this.reset();
    return this.scanWith(this.step, output);
  }

  private scanWith(matchers: Matcher[], output: string[]): ProblemMatch[] {
    if (matchers.length === 0) return [];
    // Masked first, so a regexp can't cut a secret into an unmasked part.
    const lines = output.map((line) =>
      logger.mask(line.replace(COLOR_CODES, ''))
    );
    const runs = matchers.map((matcher) => {
      const patterns = matcher.config.patterns.map((pattern) =>
        execLines(pattern.regexp, lines, this.timeoutMs)
      );
      const results = patterns.map((p) => p.results);
      const end = Math.min(...results.map((r) => r.length));
      const failure = patterns.find((p) => p.failure)?.failure;
      return { matcher, results, end, failure };
    });

    const found: ProblemMatch[] = [];
    for (let i = 0; i < lines.length; i++) {
      for (const run of runs) {
        if (i >= run.end) continue;
        const values = run.matcher.match(run.results.map((r) => r[i]));
        if (!values) continue;
        runs.forEach((other) => {
          if (other !== run) other.matcher.reset();
        });
        const annotation = run.matcher.annotation(values);
        if (annotation) {
          found.push(annotation);
          break;
        }
      }
    }

    for (const { matcher, failure } of runs) {
      if (!failure) continue;
      logger.warn(
        `Removing problem matcher '${matcher.config.owner}': its regexp ${failure}.`
      );
      this.matchers = this.matchers.filter((m) => m !== matcher);
      this.step = this.step.filter((m) => m !== matcher);
    }
    return found;
  }
}

/** `file:line:column: message (code)`, without the parts a match lacks. */
export function formatMatch(match: ProblemMatch): string {
  const { file, line, column, message, code } = match;
  const location = [file, line, line && column].filter(Boolean).join(':');
  return `${location ? `${location}: ` : ''}${message}${code ? ` (${code})` : ''}`;
}

/** Log matches like `::error::` annotations. */
export function logProblemMatches(matches: ProblemMatch[]): void {
  for (const match of matches) {
    const level = { error: 'error', warning: 'warn', notice: 'info' } as const;
    logger[level[match.severity]](formatMatch(match));
  }
}

function applyCommand(
  matchers: ProblemMatchers,
  { action, file, owner }: MatcherCommand,
  workspace: string,
  mounts?: ContainerMount[]
): void {
  if (action === 'add' && !file) {
    logger.warn('::add-matcher:: needs a file path.');
    return;
  }
  if (action === 'remove') {
    if (owner && file) {
      logger.warn(
        '::remove-matcher:: takes an owner or a file path, not both.'
      );
      return;
    }
    if (owner) return matchers.remove([owner]);
    if (!file) {
      logger.warn('::remove-matcher:: needs an owner or a file path.');
      return;
    }
  }

  try {
    const content = readMatcherFile(file, workspace, mounts);
    if (action === 'add') matchers.add(parseMatchers(content));
    else matchers.remove(matcherList(content).map((m) => String(m.owner)));
  } catch (error) {
    logger.warn(
      `Problem matcher ${file} not ${action === 'add' ? 'added' : 'removed'}: ${(error as Error).message}.`
    );
  }
}

/**
 * Log the matches in a step's stdout `lines`, adding and removing matchers
 * where its commands were, so each one applies to the lines after it.
 */
export function matchStepOutput(
  matchers: ProblemMatchers,
  lines: string[],
  commands: MatcherCommand[],
  workspace: string,
  mounts?: ContainerMount[]
): void {
  matchers.reset();
  matchers.beginStep();
  let done = 0;
  for (const command of commands) {
    logProblemMatches(matchers.scan(lines.slice(done, command.at)));
    applyCommand(matchers, command, workspace, mounts);
    done = command.at;
  }
  logProblemMatches(matchers.scan(lines.slice(done)));
}
