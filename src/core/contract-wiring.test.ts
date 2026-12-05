import { describe, expect, it } from 'vitest';
import {
  sameContractReference,
  secureciSteps,
  setContract
} from './contract-wiring';

const CONTRACT_PATH = '.github/secureci/contract.yml';
const SHA = 'd'.repeat(40);
const REF = `example-org/.github/${CONTRACT_PATH}@${SHA}`;
const OLD = `example-org/.github/${CONTRACT_PATH}@${'e'.repeat(40)}`;

const workflow = (step: string): string =>
  [
    'on: pull_request',
    'jobs:',
    '  secureci:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    step,
    '      - run: echo done',
    ''
  ].join('\n');

describe('sameContractReference', () => {
  it('ignores the case of owner and repo only', () => {
    expect(
      sameContractReference(REF, `Example-Org/.GitHub/${CONTRACT_PATH}@${SHA}`)
    ).toBe(true);
    expect(sameContractReference(REF, OLD)).toBe(false);
    expect(sameContractReference(REF, null)).toBe(false);
  });
});

describe('setContract', () => {
  it('adds a with: block under a step without one', () => {
    const before = workflow('      - uses: secure-ci/cli@v1.6.1');
    const result = setContract(before, REF);
    expect(result.content).toBe(
      workflow(
        `      - uses: secure-ci/cli@v1.6.1\n        with:\n          contract: ${REF}`
      )
    );
    expect(result.changes).toEqual([{ line: 7, from: null }]);
    expect(result.skipped).toEqual([]);
  });

  it('adds contract: to an existing with:, keeping its other inputs', () => {
    const before = workflow(
      `      - name: SecureCI\n        uses: "Secure-CI/CLI@${'a'.repeat(40)}" # v1.6.1\n        with:\n          upload-sarif: false`
    );
    const result = setContract(before, REF);
    expect(result.content).toContain(
      `        with:\n          contract: ${REF}\n          upload-sarif: false\n`
    );
    expect(result.changes).toEqual([{ line: 8, from: null }]);
  });

  it('replaces an older contract reference, and leaves a current one', () => {
    const before = workflow(
      `      - uses: secure-ci/cli@v1\n        with:\n          contract: '${OLD}' # old\n          upload-sarif: false`
    );
    const result = setContract(before, REF);
    expect(result.content).toContain(`          contract: ${REF}\n`);
    expect(result.content).not.toContain(OLD);
    expect(result.changes).toEqual([{ line: 7, from: OLD }]);
    expect(setContract(result.content, REF).changes).toEqual([]);
    expect(setContract(result.content, REF).content).toBe(result.content);
  });

  it('handles with: before uses:, and a step whose first key is with:', () => {
    const before = workflow(
      `      - with:\n          upload-sarif: false\n        uses: secure-ci/cli@v1`
    );
    const result = setContract(before, REF);
    expect(result.content).toContain(
      `      - with:\n          contract: ${REF}\n          upload-sarif: false\n        uses: secure-ci/cli@v1\n`
    );
  });

  it('wires every SecureCI step, bottom up', () => {
    const before = workflow(
      '      - uses: secure-ci/cli@v1\n      - uses: secure-ci/cli@v1'
    );
    const result = setContract(before, REF);
    expect(result.changes.map((c) => c.line)).toEqual([7, 8]);
    expect(result.content.match(/contract: /g)).toHaveLength(2);
  });

  it('skips what it can’t edit safely, saying why', () => {
    const flow = workflow(
      '      - uses: secure-ci/cli@v1\n        with: { upload-sarif: false }'
    );
    expect(setContract(flow, REF)).toMatchObject({
      content: flow,
      changes: [],
      skipped: [{ line: 7, reason: expect.stringContaining('with:') }]
    });
    const block = workflow(
      '      - uses: secure-ci/cli@v1\n        with:\n          contract: |\n            x'
    );
    expect(setContract(block, REF).skipped).toEqual([
      { line: 7, reason: expect.stringContaining('contract:') }
    ]);
  });

  it('ignores other actions and uses: inside a script', () => {
    const before = workflow(
      '      - run: |\n          echo "uses: secure-ci/cli@v1"\n      - uses: secure-ci/cli-other@v1'
    );
    expect(setContract(before, REF)).toEqual({
      content: before,
      changes: [],
      skipped: []
    });
  });
});

describe('secureciSteps', () => {
  it('reads each step’s contract input', () => {
    const wired = workflow(
      `      - uses: secure-ci/cli@v1\n        with:\n          contract: ${REF}`
    );
    expect(secureciSteps(wired)).toEqual([{ line: 7, contract: REF }]);
    expect(secureciSteps(workflow('      - uses: secure-ci/cli@v1'))).toEqual([
      { line: 7, contract: null }
    ]);
  });

  it('skips a uses: line it cannot place in a step', () => {
    expect(secureciSteps('uses: secure-ci/cli@v1\n')).toEqual([]);
  });
});

describe('reading a contract value', () => {
  it('drops a trailing comment and quotes', () => {
    const wf = (value: string) =>
      workflow(
        `      - uses: secure-ci/cli@v1\n        with:\n          contract: ${value}`
      );
    expect(secureciSteps(wf(`'${REF}' # pinned`))[0]?.contract).toBe(REF);
    expect(secureciSteps(wf(`"${REF}"`))[0]?.contract).toBe(REF);
    // A # not after whitespace is part of the value.
    expect(secureciSteps(wf('a#b # note'))[0]?.contract).toBe('a#b');
  });

  it('stays fast on long runs of spaces and comment markers', () => {
    const long = `x${' '.repeat(50_000)}y${' #'.repeat(20_000)}`;
    const wf = workflow(
      `      - uses: secure-ci/cli@v1\n        with:\n          contract: ${long}`
    );
    const start = Date.now();
    expect(secureciSteps(wf)[0]?.contract).toBe(`x${' '.repeat(50_000)}y`);
    expect(Date.now() - start).toBeLessThan(500);
  });
});
