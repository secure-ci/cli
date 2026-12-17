import * as fs from 'fs';
import * as path from 'path';

/**
 * The CLI's version, read from the package.json next to `dist/`, else
 * `0.0.0`.
 */
export function readVersion({
  packageDir = path.join(__dirname, '..')
}: { packageDir?: string } = {}): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(packageDir, 'package.json'), 'utf-8')
    );
    return String(pkg.version);
  } catch {
    return '0.0.0';
  }
}
