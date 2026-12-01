import * as fs from 'fs';
import * as path from 'path';
import { findUsesSites } from './core/pin';
import type { UsesSite } from './core/pin';
import { repositoryRoot } from './utils/repository';

// Pinning a file's text is pure (src/core/pin.ts); finding the files to
// pin on disk is the CLI's.
export * from './core/pin';

/**
 * The given files plus the local composite actions (`./path`) and local
 * reusable workflows they use, recursively, so a whole repository is
 * pinned in one go. `./` resolves against the repository root, as on
 * GitHub. Files are listed once; one that can't be read is kept (for the
 * caller to report) but not followed.
 */
export function localPinTargets(files: string[]): string[] {
  const seen = new Set(files.map((f) => path.resolve(f)));
  const result = [...files];

  const follow = (file: string, root: string): void => {
    let sites: UsesSite[];
    try {
      sites = findUsesSites(fs.readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    for (const { uses } of sites) {
      if (!uses.startsWith('./') && !uses.startsWith('../')) continue;
      const target = path.resolve(root, uses);
      const local = [
        target,
        ...['action.yml', 'action.yaml'].map((n) => path.join(target, n))
      ].find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
      if (!local || seen.has(local)) continue;
      seen.add(local);
      result.push(local);
      follow(local, root);
    }
  };

  for (const file of files) follow(file, repositoryRoot(file));
  return result;
}
