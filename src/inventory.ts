import * as core from './core/inventory';
import type {
  Inventory,
  InventoryAction,
  Reference,
  ShaResolver,
  TransitiveDeps
} from './core/inventory';
import type { ParsedFile, ParsedWorkflow } from './types';
import { diskFiles, FileSource } from './utils/files';

// The inventory logic is pure (src/core/inventory.ts); these read local
// files from disk unless given a FileSource.
export * from './core/inventory';

/** core collectReferences, reading local files from disk by default. */
export function collectReferences(
  parsed: ParsedFile,
  options: { localActions?: boolean; files?: FileSource } = {}
): Reference[] {
  return core.collectReferences(parsed, {
    ...options,
    files: options.files ?? diskFiles
  });
}

/** core workflowInventory, reading local files from disk by default. */
export function workflowInventory(
  parsed: ParsedWorkflow,
  resolveSha?: ShaResolver,
  files: FileSource = diskFiles
): Promise<Inventory> {
  return core.workflowInventory(parsed, resolveSha, files);
}

/** core directActions, reading the workflows from disk by default. */
export function directActions(
  workflows: string[],
  files: FileSource = diskFiles
): Promise<InventoryAction[]> {
  return core.directActions(workflows, files);
}

/** core addTransitive, reading fetched files from disk by default. */
export function addTransitive(
  direct: InventoryAction[],
  deps: Omit<TransitiveDeps, 'files'> & { files?: FileSource }
): Promise<InventoryAction[]> {
  return core.addTransitive(direct, {
    ...deps,
    files: deps.files ?? diskFiles
  });
}
