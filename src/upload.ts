/**
 * `secureci upload` (internal, unreleased): send this repository's results
 * to the SecureCI GitHub App when it runs scans on the customer's own
 * runners. Runs `secureci validate --format json` over the workflows and
 * `secureci inventory --dry-run` per workflow, exactly as printed, and
 * POSTs them as upload contract v1 to `<App origin>/runner/uploads` with a
 * GitHub Actions OIDC token (audience = the App's origin). The App reads
 * the repository and branch from the token, never from the body, and
 * accepts uploads only from the default branch.
 */

/** The upload contract version the App reads (gh-app src/runner/payload.ts). */
export const UPLOAD_CONTRACT_VERSION = 1;

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The environment the upload reads: ACTIONS_ID_TOKEN_REQUEST_URL,
 * ACTIONS_ID_TOKEN_REQUEST_TOKEN and GITHUB_SHA.
 */
export type UploadEnv = Readonly<Record<string, string | undefined>>;

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Run `secureci <args>` and return its exit code and stdout. */
export type RunCli = (
  args: string[]
) => Promise<{ code: number; stdout: string }>;

/**
 * The upload endpoint on the App's origin. Only https, or http on
 * localhost for a local App, so the token never crosses the network in
 * clear text.
 */
export function uploadUrl(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error(`Not a URL: ${origin}`);
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error(`The SecureCI URL must use https: ${origin}`);
  }
  return `${url.origin}/runner/uploads`;
}

export interface UploadParts {
  commit: string;
  cliVersion: string;
  /** `secureci validate --format json` output. */
  validate: unknown;
  /** Workflow path → `secureci inventory --dry-run` output. */
  inventory: Record<string, unknown>;
}

/** Upload contract v1. */
export function buildUpload(parts: UploadParts): Record<string, unknown> {
  if (!FULL_SHA.test(parts.commit)) {
    throw new Error(`The commit must be a full SHA: ${parts.commit}`);
  }
  return {
    version: UPLOAD_CONTRACT_VERSION,
    commit: parts.commit,
    cliVersion: parts.cliVersion,
    workflows: Object.keys(parts.inventory).sort(),
    validate: parts.validate,
    inventory: parts.inventory
  };
}

/**
 * A GitHub Actions OIDC token for `audience`. GitHub sets the two request
 * variables only in a job with `permissions: id-token: write`.
 */
export async function requestOidcToken(
  audience: string,
  env: UploadEnv,
  fetchFn: FetchFn
): Promise<string> {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !token) {
    throw new Error(
      'No GitHub Actions OIDC token available. Run this in a GitHub Actions job with `permissions: id-token: write`.'
    );
  }
  const separator = url.includes('?') ? '&' : '?';
  const response = await fetchFn(
    `${url}${separator}audience=${encodeURIComponent(audience)}`,
    { headers: { authorization: `Bearer ${token}` } }
  );
  if (!response.ok) {
    throw new Error(
      `GitHub refused the OIDC token request (${response.status})`
    );
  }
  const body = (await response.json()) as { value?: unknown };
  if (typeof body.value !== 'string' || body.value === '') {
    throw new Error('GitHub returned no token for the OIDC request');
  }
  return body.value;
}

/** POST the upload. Rejects on any status but 2xx, with the App's reason. */
export async function sendUpload(
  origin: string,
  body: unknown,
  token: string,
  fetchFn: FetchFn
): Promise<{ status: number; body: string }> {
  const response = await fetchFn(uploadUrl(origin), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `SecureCI refused the upload (${response.status}): ${text.slice(0, 500)}`
    );
  }
  return { status: response.status, body: text };
}

/** Parse a command's stdout as JSON, or say which command failed. */
async function runJson(run: RunCli, args: string[]): Promise<unknown> {
  const { code, stdout } = await run(args);
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    throw new Error(
      `secureci ${args.join(' ')} printed no JSON (exit ${code}); see the log above`
    );
  }
}

export interface RunUploadOptions {
  /** The App's origin, e.g. https://app.secure-ci.dev. */
  url: string;
  /** Workflow paths, repository-relative (`.github/workflows/ci.yml`). */
  workflows: string[];
  cliVersion: string;
  env: UploadEnv;
  run: RunCli;
  fetch: FetchFn;
}

/** Collect the results, get a token and send them. */
export async function runUpload(
  options: RunUploadOptions
): Promise<{ status: number; body: string }> {
  const commit = options.env.GITHUB_SHA ?? '';
  if (!FULL_SHA.test(commit)) {
    throw new Error(
      'GITHUB_SHA is not set to a commit; run this in a GitHub Actions job.'
    );
  }
  if (options.workflows.length === 0) {
    throw new Error('No workflow files found in .github/workflows');
  }
  // Checked before any work, so a bad URL fails fast.
  uploadUrl(options.url);

  // validate exits 1 when a workflow fails a check: that report is still
  // the result to send. Only output that isn't JSON stops the upload.
  const validate = await runJson(options.run, [
    'validate',
    ...options.workflows,
    '--format',
    'json'
  ]);
  const inventory: Record<string, unknown> = {};
  for (const workflow of options.workflows) {
    inventory[workflow] = await runJson(options.run, [
      'inventory',
      workflow,
      '--dry-run'
    ]);
  }
  const body = buildUpload({
    commit,
    cliVersion: options.cliVersion,
    validate,
    inventory
  });
  const token = await requestOidcToken(
    new URL(options.url).origin,
    options.env,
    options.fetch
  );
  return sendUpload(options.url, body, token, options.fetch);
}
