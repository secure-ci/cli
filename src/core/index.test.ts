import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isBuiltin } from 'module';
import { pathToFileURL } from 'url';
import { rolldown } from 'rolldown';
import { parseAst } from 'rolldown/parseAst';
import * as core from './index';

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src') + path.sep;
const ENTRY = path.join(__dirname, 'index.ts');

/** Node globals a Worker doesn't have (without nodejs_compat). */
const NODE_GLOBALS = new Set([
  'process',
  'Buffer',
  'require',
  'module',
  '__dirname',
  '__filename',
  'global',
  'setImmediate'
]);

/**
 * The Node globals `code` refers to: identifiers by those names, other
 * than property names (`x.process`, `{ process: 1 }`). Strings and
 * comments that mention them don't count.
 */
function nodeGlobalsIn(code: string): string[] {
  const found = new Set<string>();
  const visit = (node: unknown, parent?: Record<string, unknown>): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    const isPropertyName =
      parent &&
      ((parent.type === 'MemberExpression' &&
        parent.property === n &&
        !parent.computed) ||
        (parent.type === 'Property' && parent.key === n && !parent.computed));
    if (
      n.type === 'Identifier' &&
      NODE_GLOBALS.has(n.name as string) &&
      !isPropertyName
    ) {
      found.add(n.name as string);
    }
    for (const [key, value] of Object.entries(n)) {
      if (key !== 'type' && value && typeof value === 'object') visit(value, n);
    }
  };
  visit(parseAst(code));
  return [...found];
}

interface Bundle {
  /** Node built-ins imported, as `<specifier> (<importer>)`. */
  builtins: string[];
  /** Node globals our modules (under src/) use, as `<name> (<module>)`. */
  nodeGlobals: string[];
  code: string;
}

/**
 * Bundle `entry` for the browser, as a Worker bundler would, recording
 * every Node built-in (fs, path, os, child_process, http, https, crypto,
 * util, stream, node:*, ...) it imports instead of failing on the first.
 */
async function bundle(entry: string): Promise<Bundle> {
  const builtins: string[] = [];
  const build = await rolldown({
    input: entry,
    platform: 'browser',
    logLevel: 'silent',
    plugins: [
      {
        name: 'record-node-builtins',
        resolveId(source, importer) {
          if (!isBuiltin(source)) return null;
          builtins.push(`${source} (${path.relative(ROOT, importer ?? '')})`);
          return { id: source, external: true };
        }
      }
    ]
  });
  try {
    const { output } = await build.generate({ format: 'esm' });
    const chunk = output[0];
    const nodeGlobals = Object.entries(chunk.modules)
      .filter(([id]) => id.startsWith(SRC))
      .flatMap(([id, m]) =>
        nodeGlobalsIn(m.code ?? '').map(
          (name) => `${name} (${path.relative(ROOT, id)})`
        )
      );
    return { builtins, nodeGlobals, code: chunk.code };
  } finally {
    await build.close();
  }
}

describe('@secureci/cli/core', () => {
  let built: Bundle;
  let tmp: string;

  beforeAll(async () => {
    built = await bundle(ENTRY);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-core-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('imports no Node built-in when bundled for a Worker', () => {
    expect(built.builtins).toEqual([]);
  });

  it('uses no Node globals (process, Buffer, require, __dirname)', () => {
    expect(built.nodeGlobals).toEqual([]);
  });

  it('finds Node globals in code, not in strings or property names', () => {
    expect(
      nodeGlobalsIn(
        [
          'const a = `process.env.${x}`, b = "require(x)", c = o.process;',
          'const d = { Buffer: 1 };',
          'export const e = process.env.HOME, f = require("fs");'
        ].join('\n')
      ).sort()
    ).toEqual(['process', 'require']);
  });

  it('would catch a module that imports a Node built-in', async () => {
    const entry = path.join(tmp, 'leaky.ts');
    fs.writeFileSync(
      entry,
      [
        "import { readFileSync } from 'node:fs';",
        "import * as p from 'path';",
        "import { createHash } from 'crypto';",
        'export const x = [readFileSync, p.sep, createHash];'
      ].join('\n')
    );
    const leaky = await bundle(entry);
    expect(leaky.builtins.map((b) => b.split(' ')[0]).sort()).toEqual([
      'crypto',
      'node:fs',
      'path'
    ]);
  });

  it('runs from the browser bundle, giving the same report', async () => {
    const out = path.join(tmp, 'core.mjs');
    fs.writeFileSync(out, built.code);
    const bundled = (await import(pathToFileURL(out).href)) as typeof core;
    const files = {
      '.github/workflows/ci.yml': [
        'name: CI',
        'on: pull_request_target',
        'jobs:',
        '  build:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '        with:',
        '          ref: ${{ github.event.pull_request.head.sha }}',
        '      - run: echo "${{ github.event.pull_request.title }}"',
        ''
      ].join('\n')
    };
    const report = await bundled.validate(files);
    expect(report.valid).toBe(false);
    expect(report).toEqual(await core.validate(files));
  });

  it('exports only the pure library API', () => {
    expect(Object.keys(core).sort()).toEqual([
      'AdvisoryChecker',
      'applyEdits',
      'buildInventory',
      'compareLockfiles',
      'diffLock',
      'latestTag',
      'lockEntries',
      'memoryFiles',
      'mergeLock',
      'parseAction',
      'parseActionSpec',
      'parseFile',
      'parseGitHubLockfile',
      'parsePipelineContractText',
      'parseSecureciLockfile',
      'parseWorkflow',
      'pinContent',
      'renderInitWorkflow',
      'sameContractReference',
      'secureciSteps',
      'serializeSecureciLockfile',
      'setContract',
      'updateContent',
      'validate'
    ]);
  });

  it('parses from a file source, never the disk', () => {
    const files = core.memoryFiles({
      '.github/workflows/ci.yml':
        'name: CI\non: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo\n'
    });
    expect(core.parseFile('.github/workflows/ci.yml', files).type).toBe(
      'workflow'
    );
    expect(() => core.parseFile('package.json', files)).toThrow(
      'File not found: package.json'
    );
  });
});
