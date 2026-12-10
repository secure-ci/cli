export * from './types';
export * from './parser/workflow-parser';
export * from './parser/validator';
export * from './runner/dry-run';
export * from './runner/executor';
export * from './utils/logger';

// Library API: the CLI's checks and fixes on file contents (no disk, and
// network only through the resolvers and fetchers passed in). See DOCS.md
// "Library use". `@secureci/cli/core` (src/core/index.ts) is the same API
// without Node built-ins, for Workers and edge runtimes.
export { validate, buildInventory, lockEntries } from './core/library';
export type {
  RepoFiles,
  ValidateOptions,
  InventoryOptions,
  RepoInventory,
  AdvisorySource
} from './core/library';
export { memoryFiles } from './utils/files';
export type { FileSource } from './utils/files';
export type { ValidationReport, FileReport, ContractInfo } from './report';
// The CLI's AdvisoryChecker: Node's https, git tags and the disk cache by
// default. The core one takes httpGet and listTags.
export { AdvisoryChecker } from './advisories';
export type {
  AdvisoryOptions,
  AdvisoryCheckerOptions,
  AdvisoryCache,
  AdvisoryCacheEntry,
  Advisory,
  AdvisoryReport,
  AdvisoryTarget,
  AdvisoryFinding,
  AdvisorySeverity,
  HttpGet,
  ListTags,
  TokenSource
} from './advisories';
export { diffLock, mergeLock } from './inventory';
export type {
  InventoryAction,
  LockEntry,
  Lockfile,
  LockDiff,
  ShaResolver
} from './inventory';
export {
  parseSecureciLockfile,
  parseGitHubLockfile,
  serializeSecureciLockfile,
  compareLockfiles
} from './github-lockfile';
export type { LockMismatch } from './github-lockfile';
// Since v1.7.0, with compareLockfiles above: the contract parser, contract wiring
// and the init workflow.
export { parsePipelineContractText } from './core/pipeline-contract-parser';
export {
  setContract,
  secureciSteps,
  sameContractReference
} from './core/contract-wiring';
export type { SetContractResult } from './core/contract-wiring';
export { renderInitWorkflow } from './init';
export type { InitWorkflowOptions } from './init';
export { pinContent, applyEdits } from './pin';
export type { PinResult, PinChange, PinProblem, Edit } from './pin';
export { parseActionSpec, updateContent, latestTag } from './update';
export type {
  ActionSpec,
  UpdateTarget,
  UpdateResult,
  UpdateChange
} from './update';
