// `@secureci/cli/core`: the library API with no Node built-ins, for Workers,
// edge runtimes and browsers. It works on file contents (RepoFiles or a
// FileSource) and reaches the network only through the functions passed
// in. No runner, no disk, no child processes; src/core/index.test.ts
// bundles it for the browser and fails on any Node built-in. See DOCS.md
// "Library use".

export { validate, buildInventory, lockEntries } from './library';
export type {
  RepoFiles,
  ValidateOptions,
  InventoryOptions,
  RepoInventory,
  AdvisorySource
} from './library';
export { parseFile, parseWorkflow, parseAction } from './workflow-parser';
export { memoryFiles } from './files';
export type { FileSource } from './files';
export type { ValidationReport, FileReport, ContractInfo } from '../report';
export { AdvisoryChecker } from './advisories';
export type {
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
export { parsePipelineContractText } from './pipeline-contract-parser';
export {
  setContract,
  secureciSteps,
  sameContractReference
} from './contract-wiring';
export type { SetContractResult } from './contract-wiring';
export { renderInitWorkflow } from '../init';
export type { InitWorkflowOptions } from '../init';
export { pinContent, applyEdits } from './pin';
export type { PinResult, PinChange, PinProblem, Edit } from './pin';
export { parseActionSpec, updateContent, latestTag } from '../update';
export type {
  ActionSpec,
  UpdateTarget,
  UpdateResult,
  UpdateChange
} from '../update';
export type {
  ParsedAction,
  ParsedFile,
  ParsedWorkflow,
  ValidationError,
  ValidationResult
} from '../types';
