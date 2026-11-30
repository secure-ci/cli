import * as core from '../core/injection';
import type { ActionFile, ValidationError, WorkflowFile } from '../types';
import { diskFiles, FileSource } from '../utils/files';

export * from '../core/injection';

/** core workflowInjectionErrors, reading from disk by default. */
export function workflowInjectionErrors(
  workflow: WorkflowFile,
  workflowPath: string,
  files: FileSource = diskFiles
): ValidationError[] {
  return core.workflowInjectionErrors(workflow, workflowPath, files);
}

/** core actionInjectionErrors, reading from disk by default. */
export function actionInjectionErrors(
  action: ActionFile,
  actionPath: string,
  files: FileSource = diskFiles
): ValidationError[] {
  return core.actionInjectionErrors(action, actionPath, files);
}
