import * as fs from 'fs';
import * as path from 'path';
import { AdvisoryChecker } from './advisories';
import type {
  AdvisoryCache,
  AdvisoryCacheEntry,
  AdvisoryTarget,
  HttpGet
} from './advisories';

const fixture = (name: string): string =>
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'test', 'fixtures', 'advisories', name),
    'utf8'
  );

const TOKEN = 'ghs_installation-token-0123456789';
const TJ_SHA = '1'.repeat(40);
const TAGS = new Map([
  ['v45', TJ_SHA],
  ['v45.0.7', TJ_SHA]
]);

function target(uses: string): AdvisoryTarget {
  const at = uses.lastIndexOf('@');
  const [owner, repo] = uses.slice(0, at).split('/');
  return { uses, owner, repo, ref: uses.slice(at + 1), path: 'jobs.a' };
}

/** An HttpGet serving fixtures by `affects=`, recording each call. */
function fakeHttp(byRepo: Record<string, string>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const httpGet: HttpGet = async (url, headers) => {
    calls.push({ url, headers });
    const affects = new URL(url).searchParams.get('affects') ?? '';
    const body = byRepo[affects.toLowerCase()];
    if (body === undefined) {
      throw Object.assign(new Error('HTTP 404'), { status: 404 });
    }
    return body;
  };
  return { httpGet, calls };
}

/** An AdvisoryCache over a Map, as a KV namespace would be. */
function mapCache() {
  const entries = new Map<string, AdvisoryCacheEntry>();
  const cache: AdvisoryCache = {
    get: async (owner, repo) => entries.get(`${owner}/${repo}`),
    set: async (owner, repo, entry) => {
      entries.set(`${owner}/${repo}`, entry);
    }
  };
  return { cache, entries };
}

describe('AdvisoryChecker (core)', () => {
  it('looks advisories up through the injected httpGet, with the token', async () => {
    const { httpGet, calls } = fakeHttp({
      'tj-actions/changed-files': fixture('tj-actions-changed-files.json')
    });
    const checker = new AdvisoryChecker({
      httpGet,
      listTags: async () => TAGS,
      token: TOKEN
    });
    const report = await checker.check([
      target('tj-actions/changed-files@v45')
    ]);
    expect(report.findings.map((f) => [f.ghsaId, f.version])).toEqual([
      ['GHSA-mrrh-fwg8-r2c3', 'v45.0.7']
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(
      /^https:\/\/api\.github\.com\/advisories\?ecosystem=actions&affects=tj-actions%2Fchanged-files/
    );
    expect(calls[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('works out a moving tag through the injected listTags', async () => {
    const listTags = vi.fn(async () => TAGS);
    const checker = new AdvisoryChecker({
      httpGet: fakeHttp({
        'tj-actions/changed-files': fixture('tj-actions-changed-files.json')
      }).httpGet,
      listTags
    });
    await checker.check([target('tj-actions/changed-files@v45')]);
    expect(listTags).toHaveBeenCalledWith('tj-actions', 'changed-files');
  });

  it('caches in memory by default, for that checker only', async () => {
    const { httpGet, calls } = fakeHttp({ 'actions/checkout': '[]' });
    const options = { httpGet, listTags: async () => undefined };
    const checker = new AdvisoryChecker(options);
    await checker.check([target('actions/checkout@v4')]);
    await checker.check([target('actions/checkout@v4')]);
    expect(calls).toHaveLength(1);
    await new AdvisoryChecker(options).check([target('actions/checkout@v4')]);
    expect(calls).toHaveLength(2);
  });

  it('reads and writes an injected cache, shared between checkers', async () => {
    const { cache, entries } = mapCache();
    const { httpGet, calls } = fakeHttp({ 'actions/checkout': '[]' });
    let now = 1000;
    const options = {
      httpGet,
      listTags: async () => undefined,
      cache,
      now: () => now
    };
    await new AdvisoryChecker(options).check([target('Actions/Checkout@v4')]);
    expect([...entries.keys()]).toEqual(['actions/checkout']);
    expect(entries.get('actions/checkout')).toEqual({
      api: 'https://api.github.com',
      fetchedAt: 1000,
      advisories: []
    });

    await new AdvisoryChecker(options).check([target('actions/checkout@v4')]);
    expect(calls).toHaveLength(1);

    // Past the TTL it asks again; if that fails, the stale entry answers.
    now += 25 * 60 * 60 * 1000;
    const failing = new AdvisoryChecker({
      ...options,
      httpGet: async () => {
        throw new Error('network down');
      }
    });
    const report = await failing.check([target('actions/checkout@v4')]);
    expect(report.stale).toEqual(['actions/checkout']);
    expect(report.unchecked).toEqual([]);
  });

  it('offline: answers from the cache only, without a token or tags', async () => {
    const token = vi.fn(() => TOKEN);
    const listTags = vi.fn(async () => TAGS);
    const { httpGet, calls } = fakeHttp({});
    const report = await new AdvisoryChecker({
      httpGet,
      listTags,
      token,
      offline: true
    }).check([target('actions/checkout@v4')]);
    expect(report.unchecked).toEqual([
      { repo: 'actions/checkout', reason: 'offline and not cached' }
    ]);
    expect(calls).toHaveLength(0);
    expect(token).not.toHaveBeenCalled();
    expect(listTags).not.toHaveBeenCalled();
  });

  it('reads a token function once, on the first request', async () => {
    const token = vi.fn(async () => TOKEN);
    const { httpGet, calls } = fakeHttp({
      'actions/checkout': '[]',
      'actions/setup-node': '[]'
    });
    await new AdvisoryChecker({
      httpGet,
      listTags: async () => undefined,
      token
    }).check([target('actions/checkout@v4'), target('actions/setup-node@v4')]);
    expect(token).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.headers.Authorization)).toEqual([
      `Bearer ${TOKEN}`,
      `Bearer ${TOKEN}`
    ]);
  });

  it('never logs the token or puts it in the report', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => {})
    );
    try {
      const report = await new AdvisoryChecker({
        httpGet: async () => {
          throw Object.assign(new Error('HTTP 403'), { status: 403 });
        },
        listTags: async () => undefined,
        token: TOKEN,
        apiUrl: 'https://ghe.example.com/api/v3/'
      }).check([target('actions/checkout@v4')]);
      expect(report.unchecked).toEqual([
        {
          repo: 'actions/checkout',
          reason: 'HTTP 403: rate-limited or forbidden'
        }
      ]);
      expect(JSON.stringify(report)).not.toContain(TOKEN);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
