import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ROOT = path.join(__dirname, '..');
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

interface PackageJson {
  types?: string;
  exports: Record<string, string | Record<string, string>>;
}

let dir: string;
let packed: Set<string>;
let pkg: PackageJson;

/**
 * Compile src/ into a scratch copy of the package, add a stale test build
 * (as an old dist/ could hold), and list what `npm pack` would publish.
 */
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-pack-'));
  pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  // npm 10 runs `prepare` on pack even with --ignore-scripts; the scripts
  // don't change the file list, so leave them out of the copy.
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ ...pkg, scripts: {} })
  );
  for (const file of ['README.md', 'LICENSE']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  }
  const dist = path.join(dir, 'dist');
  execFileSync(process.execPath, [
    TSC,
    '-p',
    path.join(ROOT, 'tsconfig.json'),
    '--outDir',
    dist
  ]);
  for (const stale of [
    'index.test.js',
    'index.test.d.ts',
    'core/index.test.js',
    'core/index.test.d.ts'
  ]) {
    fs.writeFileSync(path.join(dist, stale), '');
  }
  const out = execFileSync(
    'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: dir, encoding: 'utf8' }
  );
  const [result] = JSON.parse(out) as { files: { path: string }[] }[];
  packed = new Set(result.files.map((f) => f.path));
}, 120_000);

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** The .d.ts files `entry` needs: itself and every relative import, transitively. */
function declarationsOf(entry: string): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [, spec] of text.matchAll(
      /(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g
    )) {
      const base = path.posix.join(path.posix.dirname(file), spec);
      const candidates = [`${base}.d.ts`, `${base}/index.d.ts`];
      const found = candidates.find((c) => fs.existsSync(path.join(dir, c)));
      expect(found, `${file} imports ${spec}`).toBeDefined();
      visit(found as string);
    }
  };
  visit(entry);
  return [...seen];
}

describe('published package', () => {
  it.each([
    ['.', 'dist/index.d.ts'],
    ['./core', 'dist/core/index.d.ts']
  ])(
    'exports %s with a types condition, and ships its declarations',
    (entry, types) => {
      const target = pkg.exports[entry];
      expect(typeof target).toBe('object');
      const conditions = target as Record<string, string>;
      expect(Object.keys(conditions)[0]).toBe('types');
      expect(conditions.types).toBe(`./${types}`);
      expect(packed.has(conditions.default.replace(/^\.\//, ''))).toBe(true);

      const needed = declarationsOf(types);
      expect(needed.length).toBeGreaterThan(1);
      expect(needed.filter((file) => !packed.has(file))).toEqual([]);
    }
  );

  it('points the top-level types field at the main entry', () => {
    expect(pkg.types).toBe('dist/index.d.ts');
  });

  it('references no source maps that are not packed', () => {
    const dangling: string[] = [];
    for (const file of packed) {
      if (!/\.(?:js|d\.ts)$/.test(file)) continue;
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      for (const [, url] of text.matchAll(/[#@] sourceMappingURL=(\S+)/g)) {
        if (url.startsWith('data:')) continue;
        const map = path.posix.join(path.posix.dirname(file), url);
        if (!packed.has(map)) dangling.push(`${file} -> ${map}`);
      }
    }
    expect(dangling).toEqual([]);
  });

  it('needs no `npm pkg fix` corrections', () => {
    const fixDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secureci-pkgfix-'));
    try {
      const file = path.join(fixDir, 'package.json');
      fs.copyFileSync(path.join(ROOT, 'package.json'), file);
      execFileSync('npm', ['pkg', 'fix', '--ignore-scripts'], {
        cwd: fixDir,
        stdio: 'pipe'
      });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(pkg);
    } finally {
      fs.rmSync(fixDir, { recursive: true, force: true });
    }
  });

  it('ships no tests or test declarations', () => {
    expect([...packed].filter((file) => /\.test\./.test(file))).toEqual([]);
    expect([...packed].filter((file) => file.startsWith('src/'))).toEqual([]);
  });
});
