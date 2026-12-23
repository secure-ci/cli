import * as core from '../core/pipeline-contract-validator';
import type {
  ContractFetcher,
  ContractRecurse
} from '../core/pipeline-contract-validator';
import { fetchAction, fetchRepoFile } from '../runner/action-fetcher';
import type {
  ParsedWorkflow,
  PipelineContractSpec,
  ValidationResult
} from '../types';
import { diskFiles, FileSource } from '../utils/files';
import { logger } from '../utils/logger';

// The contract check is pure (src/core/pipeline-contract-validator.ts);
// the CLI reads local files from disk and downloads remote ones.
export * from '../core/pipeline-contract-validator';

/**
 * Remote actions and reusable workflows for `recurse: 'all'`, downloaded
 * into the actions cache (offline: only what is already cached).
 */
export function cachedFetcher(offline: boolean): ContractFetcher {
  return (uses, kind) =>
    kind === 'action'
      ? fetchAction(uses, { offline })
      : fetchRepoFile(uses, { offline });
}

/** A `needs:` cycle, as a CLI warning. */
export function warnOnCycle(message: string): void {
  logger.warn(message);
}

/**
 * core validatePipelineContract, as the CLI runs it: local files from disk
 * (by default), remote ones downloaded (`offline`: only from the cache).
 */
export function validatePipelineContract(
  parsed: ParsedWorkflow,
  spec: PipelineContractSpec,
  options: {
    recurse?: ContractRecurse;
    offline?: boolean;
    files?: FileSource;
    onUninspected?: (uses: string) => void;
  } = {}
): Promise<ValidationResult> {
  return core.validatePipelineContract(parsed, spec, {
    recurse: options.recurse,
    files: options.files ?? diskFiles,
    fetchRemote: cachedFetcher(options.offline ?? false),
    warn: warnOnCycle,
    onUninspected: options.onUninspected
  });
}
