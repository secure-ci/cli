import * as path from 'path';
import * as core from './core/github-lockfile';
import type { LockSource } from './core/github-lockfile';
import type { Lockfile } from './core/inventory';
import { diskFiles, FileSource } from './utils/files';

// Parsing and comparing lockfiles is pure (src/core/github-lockfile.ts);
// these find and read them on disk unless given a FileSource.
export * from './core/github-lockfile';

/** GitHub's lockfile, relative to the repository root, in this OS's form. */
export const GITHUB_LOCKFILE = path.join(core.GITHUB_LOCKFILE);

/** core findLockfile, on disk by default. */
export function findLockfile(
  repoRoot: string,
  files: FileSource = diskFiles
): LockSource | undefined {
  return core.findLockfile(repoRoot, files);
}

/** core readLockfile, from disk by default. */
export function readLockfile(
  source: LockSource,
  files: FileSource = diskFiles
): Lockfile {
  return core.readLockfile(source, files);
}
