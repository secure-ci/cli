import * as core from '../core/validator';
import type { ValidationResult } from '../types';
import { diskFiles, FileSource } from '../utils/files';

export * from '../core/validator';

/** Validate a workflow file (core validateWorkflow), from disk by default. */
export function validateWorkflow(
  filePath: string,
  files: FileSource = diskFiles
): ValidationResult {
  return core.validateWorkflow(filePath, files);
}

/** Validate an action file (core validateAction), from disk by default. */
export function validateAction(
  filePath: string,
  files: FileSource = diskFiles
): ValidationResult {
  return core.validateAction(filePath, files);
}
