/**
 * POSIX path helpers for repository-relative workflow paths, which always
 * use `/`. They behave as Node's `path.posix` does, without importing
 * `path`, so the core runs where Node's built-ins don't (Workers, edge).
 */

/** Resolve `.` and `..` segments and repeated `/`, as path.posix.normalize. */
export function normalize(path: string): string {
  if (path === '') return '.';
  const absolute = path.startsWith('/');
  const trailing = path.endsWith('/');
  const out: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(segment);
  }
  let result = out.join('/');
  if (result === '' && !absolute) result = '.';
  else if (result !== '' && trailing) result += '/';
  return absolute ? `/${result}` : result;
}

/** Join the non-empty `parts` with `/` and normalize, as path.posix.join. */
export function join(...parts: string[]): string {
  const joined = parts.filter((part) => part !== '').join('/');
  return joined === '' ? '.' : normalize(joined);
}

/** Everything before the last segment, as path.posix.dirname. */
export function dirname(path: string): string {
  if (path === '') return '.';
  const hasRoot = path.startsWith('/');
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; i--) {
    if (path[i] === '/') {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }
  if (end === -1) return hasRoot ? '/' : '.';
  if (hasRoot && end === 1) return '//';
  return path.slice(0, end);
}

/** `value` without trailing `/`s, in linear time (no backtracking regex). */
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}
