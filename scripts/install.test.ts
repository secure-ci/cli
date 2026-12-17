import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import * as path from 'path';

// secure-ci.dev/install.sh redirects to install.sh on main. Standalone
// binaries are no longer published, so the script only says how to install
// with npm, and fails so a `curl ... | sh` pipe doesn't look like it worked.
const SCRIPT = path.resolve(__dirname, '..', 'install.sh');

describe.skipIf(process.platform === 'win32')('install.sh', () => {
  it('prints the npm install command and exits 1', () => {
    const r = spawnSync('sh', [SCRIPT], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('npm install -g @secureci/cli');
    expect(r.stderr).toContain('npx @secureci/cli');
    expect(r.stderr).toContain('no longer published');
  });

  it('downloads and installs nothing', () => {
    const r = spawnSync('sh', ['-c', `PATH=/nonexistent; . "${SCRIPT}"`], {
      encoding: 'utf8'
    });
    // No curl, uname or mkdir on PATH: a script that still tried to
    // download would fail with "not found" before its message.
    expect(r.stderr).not.toMatch(/not found/);
    expect(r.stderr).toContain('npm install -g @secureci/cli');
  });
});
