import * as fs from 'fs';
import * as path from 'path';
import * as core from './core/advisories';
import type {
  AdvisoryCache,
  AdvisoryCheckerOptions,
  AdvisoryLookup,
  AdvisoryReport,
  FailOn,
  HttpGet
} from './core/advisories';
import {
  apiUrl,
  getResponse,
  githubToken,
  lsRemoteTags,
  serverUrl
} from './runner/action-fetcher';
import type { ParsedFile, ValidationError } from './types';
import { diskFiles, FileSource } from './utils/files';

// Matching advisories is pure (src/core/advisories.ts). The CLI looks
// them up over Node's https with the discovered token, lists tags with
// git, and caches them under ~/.secureci/advisories.
export * from './core/advisories';

const ADVISORY_TIMEOUT_MS = 15000;

/**
 * The CLI's options: each defaults to the CLI's own (see nodeOptions), and
 * `cacheDir` replaces `cache`.
 */
export interface AdvisoryOptions extends Partial<
  Omit<AdvisoryCheckerOptions, 'cache' | 'token'>
> {
  /** Token for the API; null for none. Default: githubToken(). */
  token?: string | null;
  /** Default: ~/.secureci/advisories. */
  cacheDir?: string;
}

/** Where advisory responses are cached. */
export function getAdvisoryCacheDir(): string {
  const homeDir = process.env.HOME || process.env.USERPROFILE || '/tmp';
  return path.join(homeDir, '.secureci', 'advisories');
}

/** Advisories cached as `<dir>/<owner>/<repo>.json`. */
export function diskAdvisoryCache(dir: string): AdvisoryCache {
  const file = (owner: string, repo: string) =>
    path.join(dir, owner, `${repo}.json`);
  return {
    get: (owner, repo) =>
      JSON.parse(fs.readFileSync(file(owner, repo), 'utf8')),
    set: (owner, repo, entry) => {
      fs.mkdirSync(path.dirname(file(owner, repo)), { recursive: true });
      fs.writeFileSync(file(owner, repo), JSON.stringify(entry, null, 2));
    }
  };
}

const nodeHttpGet: HttpGet = (url, headers) =>
  getResponse(url, headers, ADVISORY_TIMEOUT_MS).then((r) => ({
    body: r.body,
    link: [r.headers.link].flat()[0]
  }));

/**
 * The CLI's defaults: Node's https, `git ls-remote` for tags, the disk
 * cache, githubToken() (read on first use) and $GITHUB_API_URL.
 */
function nodeOptions(options: AdvisoryOptions): AdvisoryCheckerOptions {
  const { cacheDir, token, ...rest } = options;
  return {
    ...rest,
    httpGet: options.httpGet ?? nodeHttpGet,
    listTags:
      options.listTags ??
      ((owner, repo) => lsRemoteTags(`${serverUrl()}/${owner}/${repo}.git`)),
    cache: diskAdvisoryCache(cacheDir ?? getAdvisoryCacheDir()),
    token: token === undefined ? githubToken : token,
    apiUrl: options.apiUrl ?? apiUrl()
  };
}

/** core fetchRepoAdvisories with the CLI's defaults (see nodeOptions). */
export function fetchRepoAdvisories(
  owner: string,
  repo: string,
  options: AdvisoryOptions = {}
): Promise<AdvisoryLookup> {
  return core.fetchRepoAdvisories(owner, repo, nodeOptions(options));
}

/**
 * Checks references against the advisory database with the CLI's defaults
 * (see nodeOptions); `@secureci/cli/core` has the one that takes them all.
 */
export class AdvisoryChecker extends core.AdvisoryChecker {
  constructor(options: AdvisoryOptions = {}) {
    super(nodeOptions(options));
  }
}

/** core checkFileAdvisories, reading local files from disk by default. */
export function checkFileAdvisories(
  parsed: ParsedFile,
  checker: Pick<core.AdvisoryChecker, 'check'>,
  failOn?: FailOn,
  files: FileSource = diskFiles
): Promise<{ errors: ValidationError[]; report: AdvisoryReport }> {
  return core.checkFileAdvisories(parsed, checker, failOn, files);
}
