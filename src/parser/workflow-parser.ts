import * as core from '../core/workflow-parser';
import type { ParsedAction, ParsedWorkflow } from '../types';
import { diskFiles, FileSource } from '../utils/files';

/** Parse a GitHub workflow YAML file (default: from disk). */
export function parseWorkflow(
  filePath: string,
  files: FileSource = diskFiles
): ParsedWorkflow {
  return core.parseWorkflow(filePath, files);
}

/** Parse a GitHub action YAML file (default: from disk). */
export function parseAction(
  filePath: string,
  files: FileSource = diskFiles
): ParsedAction {
  return core.parseAction(filePath, files);
}

/** Auto-detect and parse either workflow or action file (default: from disk). */
export function parseFile(
  filePath: string,
  files: FileSource = diskFiles
): ParsedWorkflow | ParsedAction {
  return core.parseFile(filePath, files);
}
