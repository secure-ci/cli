import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { renderInitWorkflow } from './init';
import { validateWorkflow } from './parser/validator';

describe('renderInitWorkflow', () => {
  it('produces a valid workflow using the SecureCI action', () => {
    const yml = renderInitWorkflow({ version: '1.2.3' });
    const doc = YAML.parse(yml);
    expect(doc.name).toBe('SecureCI');
    expect(doc.on).toEqual(['pull_request']);
    const steps = doc.jobs.secureci.steps;
    expect(steps[0].uses).toBe('actions/checkout@v4');
    // Pinned to the release tag of the CLI that generated it: the action has
    // no moving major tag, so `@v1`-style refs would not resolve.
    expect(steps[1].uses).toBe('secure-ci/cli@v1.2.3');
  });

  it('requests actions: read and security-events: write on the job and uploads SARIF by default', () => {
    const doc = YAML.parse(renderInitWorkflow({ version: '1.2.3' }));
    // Write scopes go on the job, not the workflow (#45). Job-level
    // permissions replace the top-level ones, so contents: read is repeated.
    expect(doc.permissions).toEqual({ contents: 'read' });
    // upload-sarif needs actions: read (workflow run info, private repos)
    // and security-events: write (the upload itself).
    expect(doc.jobs.secureci.permissions).toEqual({
      contents: 'read',
      actions: 'read',
      'security-events': 'write'
    });
    expect(doc.jobs.secureci.steps[1].with?.['upload-sarif']).toBeUndefined();
  });

  it('notes in a comment that code scanning must be enabled for the SARIF upload', () => {
    const yml = renderInitWorkflow({ version: '1.2.3' });
    const comments = yml
      .split('\n')
      .filter((line) => line.trimStart().startsWith('#'))
      .join('\n');
    expect(comments).toMatch(/code scanning/i);
    expect(comments).toMatch(/enabled/i);
    expect(comments).toContain('upload-sarif: false');
  });

  it('omits the code scanning comment when upload is off', () => {
    const yml = renderInitWorkflow({ version: '1.2.3', upload: false });
    expect(yml).not.toMatch(/code scanning/i);
  });

  it('drops the SARIF permission and upload when upload is off', () => {
    const doc = YAML.parse(
      renderInitWorkflow({ version: '1.2.3', upload: false })
    );
    expect(doc.permissions).toEqual({ contents: 'read' });
    expect(doc.jobs.secureci.permissions).toBeUndefined();
    expect(doc.jobs.secureci.steps[1].with['upload-sarif']).toBe(false);
  });

  it('wires a contract path into the action inputs', () => {
    const doc = YAML.parse(
      renderInitWorkflow({
        version: '1.2.3',
        contract: 'contracts/standard.yml'
      })
    );
    expect(doc.jobs.secureci.steps[1].with.contract).toBe(
      'contracts/standard.yml'
    );
  });

  it('is deterministic', () => {
    expect(renderInitWorkflow({ version: '1.2.3', contract: 'c.yml' })).toBe(
      renderInitWorkflow({ version: '1.2.3', contract: 'c.yml' })
    );
  });

  it.each([true, false])(
    'passes secureci validate with no findings (upload: %s)',
    (upload) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-init-'));
      const file = path.join(dir, 'secureci.yml');
      try {
        fs.writeFileSync(
          file,
          renderInitWorkflow({ version: '1.2.3', upload })
        );
        expect(validateWorkflow(file)).toEqual({ valid: true, errors: [] });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

describe('renderInitWorkflow internal options', () => {
  it('turns on the lockfile check with inventoryCheck', () => {
    const doc = YAML.parse(
      renderInitWorkflow({ version: '1.2.3', inventoryCheck: true })
    );
    expect(doc.jobs.secureci.steps[1].with.inventory).toBe('check');
    expect(
      YAML.parse(renderInitWorkflow({ version: '1.2.3' })).jobs.secureci
        .steps[1].with
    ).toBeUndefined();
  });

  it('adds a default-branch upload job with id-token: write for runner mode', () => {
    const yml = renderInitWorkflow({
      version: '1.2.3',
      runnerUpload: 'https://app.example'
    });
    const doc = YAML.parse(yml);
    // Push and a daily run, so results reach the App without a PR.
    expect(doc.on).toEqual({
      pull_request: null,
      push: null,
      schedule: [{ cron: '17 6 * * *' }],
      workflow_dispatch: null
    });
    // The PR check runs on pull requests only.
    expect(doc.jobs.secureci.if).toBe("github.event_name == 'pull_request'");
    const upload = doc.jobs['secureci-upload'];
    expect(upload.if).toBe(
      "github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"
    );
    expect(upload.permissions).toEqual({
      contents: 'read',
      'id-token': 'write'
    });
    expect(upload.steps[0].uses).toBe('actions/checkout@v4');
    // The action sends the results (its app-url input), at the same release.
    expect(upload.steps[1]).toEqual({
      name: 'Send results to SecureCI',
      uses: 'secure-ci/cli@v1.2.3',
      with: { 'app-url': 'https://app.example' }
    });
    // The workflow itself passes SecureCI's own checks.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-init-'));
    const file = path.join(dir, 'secureci.yml');
    try {
      fs.writeFileSync(file, yml);
      expect(validateWorkflow(file)).toEqual({ valid: true, errors: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders only the upload workflow with uploadOnly, for a repo that already runs SecureCI', () => {
    const yml = renderInitWorkflow({
      version: '1.2.3',
      runnerUpload: 'https://app.example',
      uploadOnly: true
    });
    const doc = YAML.parse(yml);
    expect(doc.name).toBe('SecureCI upload');
    // No pull request trigger and no PR check job.
    expect(doc.on).toEqual({
      push: null,
      schedule: [{ cron: '17 6 * * *' }],
      workflow_dispatch: null
    });
    expect(Object.keys(doc.jobs)).toEqual(['secureci-upload']);
    expect(doc.jobs['secureci-upload'].if).toBe(
      "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"
    );
    expect(doc.jobs['secureci-upload'].steps[1].with).toEqual({
      'app-url': 'https://app.example'
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-init-'));
    const file = path.join(dir, 'secureci-upload.yml');
    try {
      fs.writeFileSync(file, yml);
      expect(validateWorkflow(file)).toEqual({ valid: true, errors: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses uploadOnly without runnerUpload', () => {
    expect(() =>
      renderInitWorkflow({ version: '1.2.3', uploadOnly: true })
    ).toThrow(/runnerUpload/);
  });

  it('refuses an upload URL that would need quoting', () => {
    expect(() =>
      renderInitWorkflow({ version: '1.2.3', runnerUpload: 'https://x y' })
    ).toThrow(/URL/);
  });
});
