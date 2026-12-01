import * as core from './core/validate';
import type { ReportEntry } from './report';
import type { AdvisoryReport } from './advisories';
import {
  cachedFetcher,
  warnOnCycle
} from './parser/pipeline-contract-validator';

// What `validate` checks is pure (src/core/validate.ts, shared with the
// library); the CLI also downloads remote files for `--contract-recurse
// all` and logs warnings.
export * from './core/validate';

export interface ValidateFileOptions extends Omit<
  core.ValidateFileOptions,
  'fetchRemote' | 'warn'
> {
  /** Remote files only from the actions cache. */
  offline?: boolean;
}

/** core validateFiles, as the CLI runs it. */
export function validateFiles(
  paths: string[],
  options: ValidateFileOptions
): Promise<{ entries: ReportEntry[]; advisories: AdvisoryReport[] }> {
  const { offline, ...rest } = options;
  return core.validateFiles(paths, {
    ...rest,
    fetchRemote: cachedFetcher(offline ?? false),
    warn: warnOnCycle
  });
}
