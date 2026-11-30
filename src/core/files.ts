import * as posix from './path';

/**
 * Where the parser reads workflow, action and lock files from, and how
 * `./` references between them resolve: the disk (the CLI), or an
 * in-memory map of a repository's files (the library). The checks never
 * touch `fs` directly, so a map can't make them read the host's disk.
 * `diskFiles` (utils/files.ts) is the CLI's.
 */
export interface FileSource {
  /** The file's text, or undefined when there is no such file. */
  read(file: string): string | undefined;
  /** Whether `file` is a file (not a directory, not missing). */
  isFile(file: string): boolean;
  /** The repository root that `./` references in `file` resolve against. */
  root(file: string): string;
  /** `segments` joined and resolved into one path, as `path.resolve`. */
  resolve(...segments: string[]): string;
  /** `file` relative to `root`, for messages. */
  relative(root: string, file: string): string;
}

/** A repository-relative POSIX path: no leading `./` or `/`. */
function normalize(file: string): string {
  const normalized = posix.normalize(file.replace(/\\/g, '/'));
  return normalized.replace(/^\/+/, '').replace(/^(\.\/)+/, '');
}

/**
 * A repository's files, keyed by repository-relative path
 * (`.github/workflows/ci.yml`). Every `./` reference resolves against the
 * repository root, and a path that leaves it (`../x`) is never a file.
 */
export function memoryFiles(
  files: Readonly<Record<string, string>>
): FileSource {
  const byPath = new Map(
    Object.entries(files).map(([file, text]) => [normalize(file), text])
  );
  const lookup = (file: string): string | undefined => {
    const key = normalize(file);
    return key.startsWith('../') ? undefined : byPath.get(key);
  };
  return {
    read: lookup,
    isFile: (file) => lookup(file) !== undefined,
    root: () => '',
    resolve: (...segments) => normalize(posix.join(...segments)),
    relative: (_root, file) => file
  };
}
