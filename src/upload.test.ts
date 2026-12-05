import { describe, expect, it, vi } from 'vitest';
import {
  buildUpload,
  requestOidcToken,
  runUpload,
  sendUpload,
  uploadUrl,
  UPLOAD_CONTRACT_VERSION
} from './upload';

const SHA = 'a'.repeat(40);
const ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example/req?api-version=2.0',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
  GITHUB_SHA: SHA
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });

describe('uploadUrl', () => {
  it('posts to /runner/uploads on the App origin', () => {
    expect(uploadUrl('https://app.example')).toBe(
      'https://app.example/runner/uploads'
    );
    expect(uploadUrl('https://app.example/some/path?q=1')).toBe(
      'https://app.example/runner/uploads'
    );
  });

  it('refuses anything but https, and localhost over http', () => {
    expect(uploadUrl('http://localhost:8787')).toBe(
      'http://localhost:8787/runner/uploads'
    );
    expect(() => uploadUrl('http://app.example')).toThrow(/https/);
    expect(() => uploadUrl('not a url')).toThrow(/URL/);
  });
});

describe('buildUpload', () => {
  it('builds contract v1 with the workflows in path order', () => {
    const body = buildUpload({
      commit: SHA,
      cliVersion: '1.6.1',
      validate: { valid: true, files: [] },
      inventory: {
        '.github/workflows/z.yml': { actions: [] },
        '.github/workflows/a.yaml': { actions: [] }
      }
    });
    expect(body).toEqual({
      version: UPLOAD_CONTRACT_VERSION,
      commit: SHA,
      cliVersion: '1.6.1',
      workflows: ['.github/workflows/a.yaml', '.github/workflows/z.yml'],
      validate: { valid: true, files: [] },
      inventory: {
        '.github/workflows/z.yml': { actions: [] },
        '.github/workflows/a.yaml': { actions: [] }
      }
    });
  });

  it('rejects a commit that is not a full SHA', () => {
    expect(() =>
      buildUpload({
        commit: 'main',
        cliVersion: '1.6.1',
        validate: {},
        inventory: {}
      })
    ).toThrow(/commit/);
  });
});

describe('requestOidcToken', () => {
  it('asks GitHub for a token with the App origin as audience', async () => {
    const fetchFn = vi.fn(async () => json({ value: 'oidc' }));
    await expect(
      requestOidcToken('https://app.example', ENV, fetchFn)
    ).resolves.toBe('oidc');
    expect(fetchFn).toHaveBeenCalledWith(
      'https://token.example/req?api-version=2.0&audience=https%3A%2F%2Fapp.example',
      { headers: { authorization: 'Bearer request-token' } }
    );
  });

  it('says what permission is missing when the job has no id-token', async () => {
    await expect(
      requestOidcToken('https://app.example', {}, vi.fn())
    ).rejects.toThrow(/id-token: write/);
  });

  it('fails on a bad answer from GitHub', async () => {
    await expect(
      requestOidcToken(
        'https://app.example',
        ENV,
        vi.fn(async () => json({}, 500))
      )
    ).rejects.toThrow(/500/);
    await expect(
      requestOidcToken(
        'https://app.example',
        ENV,
        vi.fn(async () => json({}))
      )
    ).rejects.toThrow(/no token/);
  });
});

describe('sendUpload', () => {
  it('POSTs the body as JSON with the token', async () => {
    const fetchFn = vi.fn(async () => json({ scanId: 's1' }, 202));
    await expect(
      sendUpload('https://app.example', { version: 1 }, 'oidc', fetchFn)
    ).resolves.toEqual({ status: 202, body: '{"scanId":"s1"}' });
    expect(fetchFn).toHaveBeenCalledWith('https://app.example/runner/uploads', {
      method: 'POST',
      headers: {
        authorization: 'Bearer oidc',
        'content-type': 'application/json'
      },
      body: '{"version":1}'
    });
  });

  it('fails with the status and the App’s reason', async () => {
    await expect(
      sendUpload(
        'https://app.example',
        {},
        'oidc',
        vi.fn(async () => json({ error: 'not-runner-mode' }, 403))
      )
    ).rejects.toThrow(
      'SecureCI refused the upload (403): {"error":"not-runner-mode"}'
    );
  });
});

describe('runUpload', () => {
  const workflows = ['.github/workflows/ci.yml', '.github/workflows/b.yaml'];

  it('runs validate once and inventory per workflow, then sends', async () => {
    const calls: string[][] = [];
    const run = vi.fn(async (args: string[]) => {
      calls.push(args);
      if (args[0] === 'validate') {
        // validate exits 1 when a workflow fails; the report still counts.
        return { code: 1, stdout: '{"valid":false,"files":[]}' };
      }
      return { code: 0, stdout: `{"actions":[],"for":"${args[1]}"}` };
    });
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(json({ value: 'oidc' }))
      .mockResolvedValueOnce(json({ ok: true }, 202));

    const result = await runUpload({
      url: 'https://app.example',
      workflows,
      cliVersion: '1.7.0',
      env: ENV,
      run,
      fetch: fetchFn
    });

    expect(result.status).toBe(202);
    expect(calls).toEqual([
      ['validate', ...workflows, '--format', 'json'],
      ['inventory', '.github/workflows/ci.yml', '--dry-run'],
      ['inventory', '.github/workflows/b.yaml', '--dry-run']
    ]);
    const sent = JSON.parse(fetchFn.mock.calls[1][1].body as string);
    expect(sent.commit).toBe(SHA);
    expect(sent.cliVersion).toBe('1.7.0');
    expect(sent.validate).toEqual({ valid: false, files: [] });
    expect(sent.inventory['.github/workflows/b.yaml']).toEqual({
      actions: [],
      for: '.github/workflows/b.yaml'
    });
  });

  it('stops before sending when a command prints no JSON', async () => {
    const fetchFn = vi.fn();
    await expect(
      runUpload({
        url: 'https://app.example',
        workflows,
        cliVersion: '1.7.0',
        env: ENV,
        run: async () => ({ code: 2, stdout: '' }),
        fetch: fetchFn
      })
    ).rejects.toThrow(/secureci validate .*\(exit 2\)/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('needs GITHUB_SHA and at least one workflow', async () => {
    const base = {
      url: 'https://app.example',
      cliVersion: '1.7.0',
      run: vi.fn(),
      fetch: vi.fn()
    };
    await expect(
      runUpload({ ...base, workflows, env: { ...ENV, GITHUB_SHA: '' } })
    ).rejects.toThrow(/GITHUB_SHA/);
    await expect(
      runUpload({ ...base, workflows: [], env: ENV })
    ).rejects.toThrow(/No workflow/);
  });
});
