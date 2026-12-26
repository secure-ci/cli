import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from '../utils/logger';
import { loadEnvironment, optionsForJob } from './environment';
import { createContext } from './expression';
import type { Job } from '../types';

describe('deployment environments', () => {
  let dir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-env-'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    logger.clearSecrets();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(name: string, content: string, mode = 0o600): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    fs.chmodSync(file, mode);
    return file;
  }

  describe('loadEnvironment', () => {
    it('reads the files in order; command line values replace theirs, whatever the case', () => {
      const environment = loadEnvironment(
        {
          name: 'production',
          secretFiles: [
            write('a.env', 'TOKEN=fake-first\nKEY=fake-key'),
            write('b.env', 'TOKEN=fake-second')
          ],
          varFiles: [write('a.vars', 'REGION=eu\nSIZE=small')]
        },
        { secrets: { key: 'fake-cli', OTHER: 'x' }, vars: { Size: 'big' } }
      );

      expect(environment).toEqual({
        name: 'production',
        secrets: { TOKEN: 'fake-second', KEY: 'fake-cli' },
        vars: { REGION: 'eu', SIZE: 'big' }
      });
    });

    it('masks every value of the secret files, overridden ones included', () => {
      loadEnvironment(
        {
          name: 'p',
          secretFiles: [write('a.env', 'TOKEN=fake-from-file')],
          varFiles: []
        },
        { secrets: { TOKEN: 'fake-from-cli' }, vars: {} }
      );
      logger.info('value: fake-from-file');

      expect(String(logSpy.mock.calls[0][0])).toContain('value: ***');
    });

    it.skipIf(process.platform === 'win32')(
      'warns about a secret file others can read, not a vars file',
      () => {
        const secret = write('a.env', 'T=fake-value', 0o644);
        const vars = write('a.vars', 'V=1', 0o644);
        loadEnvironment(
          { name: 'p', secretFiles: [secret], varFiles: [vars] },
          { secrets: {}, vars: {} }
        );

        expect(warnSpy.mock.calls).toHaveLength(1);
        expect(String(warnSpy.mock.calls[0][0])).toContain(
          `Secret file ${secret} is readable by other users`
        );
      }
    );

    it('names the config key of a missing file', () => {
      const missing = path.join(dir, 'none');
      expect(() =>
        loadEnvironment(
          { name: 'prod', secretFiles: [], varFiles: [missing] },
          { secrets: {}, vars: {} }
        )
      ).toThrow(`environments.prod.var-file: file not found: ${missing}`);
    });
  });

  describe('optionsForJob', () => {
    const options = {
      secrets: { token: 'fake-repo', OTHER: 'fake-other' },
      vars: { REGION: 'us' },
      environment: {
        name: 'Production',
        secrets: { TOKEN: 'fake-env' },
        vars: { REGION: 'eu' }
      }
    };
    const ctx = createContext({}, {}, {}, {}, { env: 'production' });
    const job = (environment?: Job['environment']): Job => ({ environment });

    it.each<Job['environment']>([
      'production',
      'PRODUCTION',
      { name: 'production', url: 'https://example.com' },
      '${{ matrix.env }}'
    ])('overlays the values for environment: %j', (environment) => {
      const result = optionsForJob(job(environment), ctx, options);

      expect(result.selected).toBe(true);
      // The environment's spelling replaces the repository's.
      expect(result.options.secrets).toEqual({
        TOKEN: 'fake-env',
        OTHER: 'fake-other'
      });
      expect(result.options.vars).toEqual({ REGION: 'eu' });
      expect(options.secrets.token).toBe('fake-repo');
    });

    it.each<Job['environment']>([
      undefined,
      'staging',
      'production-eu',
      '${{ matrix.other }}',
      { name: 'staging' }
    ])('leaves the options alone for environment: %j', (environment) => {
      const result = optionsForJob(job(environment), ctx, options);

      expect(result).toEqual({ selected: false, options });
    });

    it('gives nothing when the name cannot be resolved', () => {
      const result = optionsForJob(job('${{ nope( }}'), ctx, options);

      expect(result).toEqual({ selected: false, options });
      expect(String(warnSpy.mock.calls[0][0])).toContain(
        'Failed to resolve expression'
      );
    });

    it('does nothing without --environment', () => {
      const plain = { secrets: {} };
      expect(optionsForJob(job('production'), ctx, plain)).toEqual({
        selected: false,
        options: plain
      });
    });
  });
});
