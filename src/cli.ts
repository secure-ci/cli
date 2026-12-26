#!/usr/bin/env node

import { Command, Option } from 'commander';
import { dryRun } from './runner/dry-run';
import { MatrixFilter, parseMatrixFilter } from './runner/job-plan';
import { executeWorkflow } from './runner/executor';
import {
  clearActionCache,
  fetchAction,
  fetchRepoFile,
  cachedActionSha,
  getActionCacheDir,
  githubToken,
  lsRemoteTags,
  repoExists,
  resolveActionSha,
  resolveRepoIdentity,
  serverUrl
} from './runner/action-fetcher';
import { Progress } from './utils/progress';
import { resolveContractSource } from './contract-source';
import { parseFile } from './parser/workflow-parser';
import { parsePipelineContract } from './parser/pipeline-contract-parser';
import { ContractRecurse } from './parser/pipeline-contract-validator';
import { ContractInfo, formatReport, ReportFormat } from './report';
import { failedEntry, validateFiles } from './validate';
import { diskFiles } from './utils/files';
import { renderInitWorkflow } from './init';
import { findUsesSites, localPinTargets, pinContent } from './pin';
import {
  latestTag,
  matchesAction,
  parseActionSpec,
  remoteActionRepos,
  updateContent,
  UpdateTarget
} from './update';
import {
  AdvisoryChecker,
  AdvisoryReport,
  describeReport,
  mergeReports,
  targetsFromInventory
} from './advisories';
import {
  addTransitive,
  diffLock,
  directActions,
  lockEntries,
  mergeLock,
  InventoryAction,
  LockEntry,
  Lockfile
} from './inventory';
import {
  GITHUB_LOCKFILE,
  compareLockfiles,
  findLockfile,
  readLockfile,
  serializeSecureciLockfile
} from './github-lockfile';
import { logger, LogLevel } from './utils/logger';
import { loadKeyValues } from './utils/env-file';
import { parseKeyValuePairs } from './utils/key-value';
import {
  loadConfig,
  getConfigFilePath,
  getDefaultContainerRuntime,
  DEFAULT_CONFIG,
  isValidConfigKey,
  getConfigValue,
  resolveIsolateWorkspace,
  resolveConcurrency,
  resolveNetworkDisabled,
  getDefaultParallel,
  CONFIG_KEYS,
  CONFIG_KEY_FORMS,
  profileEntries,
  environmentEntries,
  updateConfigFile,
  SecureciConfig
} from './config';
import {
  findRepoRoot,
  loadRepoConfig,
  resolveEnvironment,
  resolveRunConfig,
  REPO_CONFIG_FILE,
  ResolvedEnvironment,
  ResolvedRunConfig
} from './project-config';
import { loadEnvironment } from './runner/environment';
import { parseParallel } from './runner/scheduler';
import { readVersion } from './version';
import { runUpload } from './upload';
import { runOrgScan } from './org-scan';
import { ORG_SCAN_SCRIPT } from './org-scan-script';
import { spawn } from 'child_process';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';

/** Committed at the repo root, like package-lock.json / yarn.lock. */
const LOCKFILE_NAME = 'secureci.lock';

const program = new Command();
const globalConfig = loadConfig();

/**
 * The effective settings for `run`: the active profile (`--profile`, else
 * $SECURECI_PROFILE) over the repository's secureci.yml (or package.json
 * `secureci` key) over ~/.secureci/config.yml. Exits on an invalid config,
 * so other commands (and `secureci config set`) still work while it's
 * broken.
 */
function resolveRunSettings(profile: string | undefined): ResolvedRunConfig & {
  containerRuntime: ReturnType<typeof getDefaultContainerRuntime>;
  parallel: number;
} {
  try {
    const resolved = resolveRunConfig({
      global: globalConfig,
      repo: loadRepoConfig(findRepoRoot()),
      profile
    });
    return {
      ...resolved,
      containerRuntime: getDefaultContainerRuntime(resolved.config),
      parallel: getDefaultParallel(resolved.config)
    };
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

program
  .name('secureci')
  .description(
    'SecureCI: validate, check and run GitHub Actions workflows locally'
  )
  .version(readVersion(), '-V, --version', 'Print the version')
  .helpOption('-h, --help', 'Show help')
  .addHelpCommand('help [command]', 'Show help for a command')
  .option('--verbose', 'Log debug output')
  .showHelpAfterError()
  .hook('preAction', (thisCommand) => {
    if (thisCommand.opts().verbose) {
      logger.setLevel(LogLevel.DEBUG);
    }
  });

function requireFile(file: string): void {
  if (!fs.existsSync(file)) {
    logger.error(`File not found: ${file}`);
    process.exit(1);
  }
}

program
  .command('run')
  .description(
    'Run a workflow (or composite action) on this machine, each job in a container'
  )
  .argument('<file>', 'Path to a workflow or action YAML file')
  .option('-d, --dry-run', 'Show what would run, without executing anything')
  .option(
    '-i, --input <key=value...>',
    'Set an input for the inputs context. Repeatable'
  )
  .option(
    '-s, --secret <key=value|NAME...>',
    'Set a secret for the secrets context. A bare NAME reads $NAME from your shell, keeping the value off the command line. Repeatable'
  )
  .option(
    '--env <key=value|NAME...>',
    'Set an env var for every step, below workflow/job/step env:. A bare NAME passes $NAME from your shell (steps get nothing else from it). Repeatable'
  )
  .option(
    '--var <key=value...>',
    'Set a configuration variable for the vars context. Repeatable'
  )
  .option(
    '--env-file <file...>',
    'Read --env values from a .env-style file. Repeatable; later files win, --env wins over files. Config: env-file'
  )
  .option(
    '--secret-file <file...>',
    'Read --secret values from a .env-style file; every value is masked. Repeatable; later files win, --secret wins over files. Config: secret-file'
  )
  .option(
    '--input-file <file...>',
    'Read --input values from a .env-style file. Repeatable; later files win, --input wins over files. Config: input-file'
  )
  .option(
    '--var-file <file...>',
    'Read --var values from a .env-style file. Repeatable; later files win, --var wins over files. Config: var-file'
  )
  .option(
    '--event-path <file>',
    'Read the event payload (github.event, $GITHUB_EVENT_PATH) from a JSON file'
  )
  .option(
    '--event-name <name>',
    'Set github.event_name. Default: $GITHUB_EVENT_NAME, else workflow_dispatch if declared, else the first trigger'
  )
  .option('-j, --job <name>', 'Run only this job')
  .option(
    '--matrix <key:value...>',
    'Run only the matrix combinations whose key has this value (as shown in the job name). Repeat for more keys (all must match) or values (any matches)'
  )
  .option(
    '--offline',
    'Use only cached remote actions and workflows; never download'
  )
  .option(
    '--no-local-checkout',
    'Run the real actions/checkout for this repository instead of using the working copy'
  )
  .option(
    '--fetch-refs',
    "Fetch an actions/checkout ref: the local repository doesn't have (e.g. refs/pull/N/merge) from origin into its path: copy. Uses your git credentials, or GITHUB_TOKEN for the server's own host. Off by default: a run doesn't touch the network for checkouts"
  )
  .option(
    '--registry-login',
    'Pull job and service container images that set credentials: with them: a temporary login, removed right after the pull, with the password on stdin and masked in logs. Off by default: credentials: are warned about and your own docker login is used'
  )
  .option(
    '--profile <name>',
    `Apply a profile from ${REPO_CONFIG_FILE} or ~/.secureci/config.yml: its settings, env, vars and workflow rewrites (runs-on, container and service images). Default: $SECURECI_PROFILE`
  )
  .option(
    '--environment <name>',
    "Give jobs that declare this deployment environment: its secrets and vars, from environments.<name> in ~/.secureci/config.yml. Protection rules aren't applied"
  )
  .addOption(
    new Option(
      '--container-runtime <name>',
      'Container engine for jobs. "host" runs steps directly on this machine, without a container. Default: docker. Config: container-runtime'
    ).choices(['auto', 'docker', 'podman', 'containerd', 'host'])
  )
  .option(
    '--container-image <image>',
    'Use this image for every job without jobs.<id>.container, instead of the image for its runs-on (config: runner-images, container-image)'
  )
  .option(
    '--container-timeout <ms>',
    'Fail a step that runs longer than this, in milliseconds (container mode). Config: container-timeout'
  )
  .option(
    '--container-memory <limit>',
    'Limit job container memory, e.g. 512m. Config: container-memory'
  )
  .option('--no-network', 'Turn off container network access (on by default)')
  .option(
    '--allow-network',
    'Turn on container network access, overriding allow-network: false in the config'
  )
  .option(
    '--isolate-workspace',
    "Run each job in its own copy of the working copy, removed when the job ends, so parallel jobs can't overwrite each other's files. Config: isolate-workspace"
  )
  .option(
    '--no-isolate-workspace',
    'Share the working copy between jobs, overriding isolate-workspace: true in the config'
  )
  .option(
    '--parallel <n>',
    'Run up to this many jobs (and matrix combinations) at once; 1 runs them one after another. Default: the number of CPUs. Config: parallel'
  )
  .option(
    '--concurrency <mode>',
    'How jobs sharing a concurrency: group run: serialize (one at a time, all of them) or github (also cancel as GitHub does: one pending per group, newer pending replaces older, cancel-in-progress). Default: serialize. Config: concurrency'
  )
  .action(async (file: string, options) => {
    const profile: string | undefined =
      options.profile ?? (process.env.SECURECI_PROFILE || undefined);
    const settings = resolveRunSettings(profile);
    const config = settings.config;
    requireFile(file);

    // Before anything runs, a dry run included.
    let selectedEnvironment: ResolvedEnvironment | undefined;
    if (options.environment !== undefined) {
      try {
        selectedEnvironment = resolveEnvironment(
          globalConfig,
          options.environment
        );
      } catch (error) {
        logger.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    }

    let matrix: MatrixFilter;
    try {
      matrix = parseMatrixFilter(options.matrix);
    } catch (error) {
      logger.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }

    if (options.dryRun) {
      const result = dryRun(file, {
        job: options.job,
        matrix,
        profile,
        workflowOverrides: settings.workflow
      });
      if (!result.success) {
        process.exit(1);
      }
      return;
    }

    logger.info(
      "Running the workflow for real (not a dry run). Use --dry-run to simulate without executing, or 'secureci validate' to only check for errors."
    );

    try {
      const inputs = loadKeyValues({
        flagName: '--input',
        fileFlagName: '--input-file',
        pairs: options.input,
        files: options.inputFile,
        configFiles: config['input-file']
      });
      const secrets = loadKeyValues({
        flagName: '--secret',
        fileFlagName: '--secret-file',
        pairs: options.secret,
        files: options.secretFile,
        configFiles: config['secret-file'],
        secret: true,
        fromEnv: process.env
      });
      // A profile's env and vars sit below files and flags.
      const vars = {
        ...settings.vars,
        ...loadKeyValues({
          flagName: '--var',
          fileFlagName: '--var-file',
          pairs: options.var,
          files: options.varFile,
          configFiles: config['var-file']
        })
      };
      const environment =
        selectedEnvironment &&
        loadEnvironment(selectedEnvironment, {
          secrets: parseKeyValuePairs(options.secret, '--secret', {
            redact: true,
            fromEnv: process.env
          }),
          vars: parseKeyValuePairs(options.var, '--var')
        });
      const env = {
        ...settings.env,
        ...loadKeyValues({
          flagName: '--env',
          fileFlagName: '--env-file',
          pairs: options.env,
          files: options.envFile,
          configFiles: config['env-file'],
          fromEnv: process.env
        })
      };
      const parallel =
        options.parallel !== undefined
          ? parseParallel(options.parallel)
          : settings.parallel;
      const concurrency = resolveConcurrency(options.concurrency, config);
      const containerTimeout =
        options.containerTimeout ?? config['container-timeout'];

      const result = await executeWorkflow(file, {
        dryRun: false,
        inputs,
        secrets,
        vars,
        environment,
        env,
        eventPath: options.eventPath,
        eventName: options.eventName,
        job: options.job,
        matrix,
        localCheckout: options.localCheckout,
        fetchRefs: options.fetchRefs === true,
        registryLogin: options.registryLogin === true,
        offline: options.offline,
        verbose: program.opts().verbose,
        containerRuntime: options.containerRuntime ?? settings.containerRuntime,
        containerImage: options.containerImage,
        runnerImages: config['runner-images'],
        defaultContainerImage: config['container-image'],
        containerTimeoutMs: containerTimeout
          ? Number(containerTimeout)
          : undefined,
        containerMemoryLimit:
          options.containerMemory ?? config['container-memory'],
        networkDisabled: resolveNetworkDisabled(
          { network: options.network, allowNetwork: options.allowNetwork },
          config
        ),
        parallel,
        concurrency,
        isolateWorkspace: resolveIsolateWorkspace(
          options.isolateWorkspace,
          config
        ),
        profile,
        workflowOverrides: settings.workflow
      });

      if (!result.success) {
        process.exit(1);
      }
    } catch (error) {
      logger.error(
        `Failed to process file: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
      process.exit(1);
    }
  });

program
  .command('validate')
  .description(
    'Validate one or more workflow or action files, optionally against a governance policy'
  )
  .argument('<file...>', 'Paths to workflow or action YAML files')
  .option(
    '-c, --contract <file>',
    'Also check the workflow against a governance policy (required/forbidden actions, minimum versions, ordering)'
  )
  .addOption(
    new Option(
      '--contract-recurse <scope>',
      'Composite actions / reusable workflows to look inside for --contract: none, local (./...) or all (also downloads remote ones)'
    )
      .choices(['none', 'local', 'all'])
      .default('local')
  )
  .addOption(
    new Option(
      '--format <format>',
      'Output format: text (default), or json / sarif for machine-readable results (sarif uploads to GitHub code scanning)'
    )
      .choices(['text', 'json', 'sarif'])
      .default('text')
  )
  .option(
    '--offline',
    'Do not use the network: skip the security advisory lookup (cached advisories are still used), and read remote governance policies and actions only from the cache'
  )
  .action(
    async (
      files: string[],
      options: {
        contract?: string;
        contractRecurse: ContractRecurse;
        format: ReportFormat;
        offline?: boolean;
      }
    ) => {
      files.forEach(requireFile);
      await runValidate(
        files,
        options.contract,
        options.contractRecurse,
        options.format,
        options.offline ?? false
      );
    }
  );

program
  .command('inventory')
  .description(
    'List the actions and reusable workflows a workflow uses (including the actions those actions use), with their commit SHAs; track supply-chain drift with a committed secureci.lock'
  )
  .argument(
    '[file...]',
    'Workflow files (default: every file in .github/workflows)'
  )
  .option(
    '--offline',
    'Do not resolve tags to commit SHAs or query security advisories over the network (already-pinned refs still resolve; cached advisories are used)'
  )
  .option(
    '--dry-run',
    `Print the resolved inventory as JSON without writing or checking ${LOCKFILE_NAME}`
  )
  .option(
    '--update-lock',
    `Write/update ./${LOCKFILE_NAME} with the current commit SHAs (commit it to your repo)`
  )
  .option('--update-lockfile', `Alias of --update-lock`)
  .option(
    '--check',
    `Compare the current commit SHAs against ./${LOCKFILE_NAME} (or GitHub's ${GITHUB_LOCKFILE} when that is the only lockfile) and fail on drift`
  )
  .option('--compare', `Alias of --check`)
  .action(async (files: string[], options) => {
    await runInventory(files, options);
  });

program
  .command('pin')
  .description(
    'Pin action and reusable-workflow tags to commit SHAs in place (`owner/repo@<sha> # v4`), keeping formatting and comments'
  )
  .argument(
    '[file...]',
    'Workflow or action files (default: every file in .github/workflows, plus the local actions and reusable workflows they use)'
  )
  .option(
    '--check',
    'Change nothing; exit non-zero if any reference would be pinned or cannot be resolved (for CI)'
  )
  .option(
    '-c, --contract <file>',
    "Leave the owners/actions in this governance policy's pins.allow on their tags"
  )
  .option(
    '--offline',
    'Do not use the network: only refs already in the action cache resolve; others are reported, not changed'
  )
  .option(
    '--update-lock',
    `Afterwards, write ./${LOCKFILE_NAME} from the pinned workflows (as \`inventory --update-lock\`)`
  )
  .action(async (files: string[], options) => {
    await runPin(files, options);
  });

program
  .command('update')
  .description(
    'Move an action to a version, or its latest release, pinned to its commit SHA (`owner/repo@<sha> # v7.0.1`), in every workflow that uses it'
  )
  .argument(
    '[action]',
    'owner/repo[@ref] or owner/repo/path[@ref]; without @ref, the latest release. owner/repo covers every path in the repository'
  )
  .argument(
    '[file...]',
    'Workflow or action files (default: every file in .github/workflows, plus the local actions and reusable workflows they use)'
  )
  .option(
    '--all',
    'Update every remote action to its latest release (every argument is then a file)'
  )
  .action(
    async (
      action: string | undefined,
      files: string[],
      options: { all?: boolean }
    ) => {
      await runUpdate(action, files, options);
    }
  );

program
  .command('list')
  .description('List workflows in .github/workflows/')
  .action(() => {
    listWorkflows();
  });

const initCommand = program
  .command('init')
  .description(
    'Scaffold SecureCI files (run a subcommand, e.g. `init workflow`)'
  )
  .action(() => {
    // Bare `secureci init` is ambiguous about what it creates, so show help
    // (and its subcommands) instead of generating anything.
    initCommand.help();
  });

initCommand
  .command('workflow')
  .description(
    'Generate a GitHub Actions workflow (.github/workflows/secureci.yml) that runs SecureCI on pull requests'
  )
  .option(
    '-c, --contract <file>',
    'Check workflows against this governance policy in the generated workflow'
  )
  .option(
    '--no-upload',
    'Do not upload SARIF to code scanning (keeps contents: read only)'
  )
  .option(
    '-o, --output <path>',
    'Where to write the workflow',
    '.github/workflows/secureci.yml'
  )
  .option('-f, --force', 'Overwrite the output file if it already exists')
  .option(
    '--no-pin',
    'Keep tag refs (e.g. actions/checkout@v4) instead of pinning them to commit SHAs'
  )
  .option(
    '--offline',
    'Pin only refs already in the action cache; others keep their tag'
  )
  .action(
    async (options: {
      contract?: string;
      upload: boolean;
      output: string;
      force?: boolean;
      pin: boolean;
      offline?: boolean;
    }) => {
      await runInit(options);
    }
  );

// Sends results to the SecureCI GitHub App from a customer's own runner
// (see src/upload.ts). Since v1.7.0.
program
  .command('upload')
  .description(
    'Send validate and inventory results to the SecureCI GitHub App (runner mode; needs a GitHub Actions OIDC token)'
  )
  .argument(
    '[file...]',
    'Workflow files (default: every file in .github/workflows)'
  )
  .requiredOption(
    '--url <origin>',
    'The SecureCI App origin to send results to'
  )
  .action(async (files: string[], options: { url: string }) => {
    const workflows = (files.length > 0 ? files : defaultWorkflowFiles()).map(
      (file) =>
        path
          .relative(process.cwd(), path.resolve(file))
          .split(path.sep)
          .join('/')
    );
    workflows.forEach(requireFile);
    try {
      const result = await runUpload({
        url: options.url,
        workflows,
        cliVersion: readVersion(),
        env: process.env,
        run: runSelf,
        fetch: (url, init) => fetch(url, init)
      });
      logger.success(
        `Sent results for ${workflows.length} workflow(s) to SecureCI (${result.status})`
      );
    } catch (error) {
      logger.error(error instanceof Error ? error.message : 'Unknown error');
      process.exit(1);
    }
  });

/** Run this CLI as a child process: stdout captured, stderr shown. */
function runSelf(args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [process.argv[1] as string, ...args],
      {
        stdio: ['ignore', 'pipe', 'inherit']
      }
    );
    let stdout = '';
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => (stdout += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout }));
  });
}

function defaultWorkflowFiles(): string[] {
  const dir = path.join(process.cwd(), '.github', 'workflows');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .map((f) => path.join('.github', 'workflows', f));
}

/** The workflows in .github/workflows that aren't among `targets`. */
function otherWorkflowFiles(targets: string[]): string[] {
  const given = new Set(targets.map((file) => path.resolve(file)));
  return defaultWorkflowFiles().filter(
    (file) => !given.has(path.resolve(file))
  );
}

/**
 * The remote references these workflows use, read locally (no network), or
 * undefined, with a warning, when one of them can't be read.
 */
async function workflowUses(
  files: string[],
  lockName: string
): Promise<Set<string> | undefined> {
  const uses = new Set<string>();
  for (const file of files) {
    try {
      (await directActions([file])).forEach((action) => uses.add(action.uses));
    } catch (error) {
      const cause = (error as Error).cause;
      logger.warn(
        `Could not read ${file} (${cause instanceof Error ? cause.message : 'Unknown error'}), so every entry in ${lockName} is kept.`
      );
      return undefined;
    }
  }
  return uses;
}

/**
 * When the repository also has GitHub's actions.lock, report where it
 * disagrees with these secureci.lock entries (the runner enforces one, CI
 * checks the other). Returns the number of disagreements; an actions.lock
 * that can't be read is a warning, not a disagreement.
 */
function crossCheckGitHubLockfile(
  secureci: Record<string, LockEntry>,
  report: (message: string) => void
): number {
  const file = path.join(process.cwd(), GITHUB_LOCKFILE);
  if (!fs.existsSync(file)) return 0;
  let github: Lockfile;
  try {
    github = readLockfile({ kind: 'github', file });
  } catch (error) {
    logger.warn(
      `Could not compare with actions.lock: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
    return 0;
  }
  const mismatches = compareLockfiles(secureci, github.actions);
  for (const m of mismatches) {
    const show = (v: string | number) =>
      typeof v === 'string' ? v.slice(0, 12) : String(v);
    report(
      `Lockfiles disagree: ${m.uses} ${m.field} is ${show(m.secureci)} in ${LOCKFILE_NAME} but ${show(m.github)} in actions.lock`
    );
  }
  return mismatches.length;
}

const LOCKFILES_DISAGREE_HINT = `Make both record the commit you trust: run \`gh actions-lock --relock\` to update actions.lock, or \`secureci inventory --update-lock\` to update ${LOCKFILE_NAME}.`;

async function runInventory(
  files: string[],
  options: {
    offline?: boolean;
    dryRun?: boolean;
    updateLock?: boolean;
    updateLockfile?: boolean;
    check?: boolean;
    compare?: boolean;
  }
): Promise<void> {
  const update = options.updateLock || options.updateLockfile;
  const check = options.check || options.compare;
  if (update && check) {
    logger.error('Use either --update-lock or --check, not both.');
    process.exit(1);
  }
  const targets = files.length > 0 ? files : defaultWorkflowFiles();
  if (targets.length === 0) {
    logger.error('No workflow files given and none found in .github/workflows');
    process.exit(1);
  }
  targets.forEach(requireFile);

  // Merge every file's remote actions by `uses`.
  let direct: InventoryAction[];
  try {
    direct = await directActions(targets);
  } catch (error) {
    logger.error((error as Error).message);
    process.exit(1);
  }

  const lockPath = path.join(process.cwd(), LOCKFILE_NAME);
  // secureci.lock is first-class; GitHub's actions.lock is used only when
  // it is the lockfile the repository provides.
  const source = findLockfile(process.cwd());
  // `--update-lock`, or bare `inventory` when no lockfile exists yet,
  // writes the lock; otherwise (`--check`, or bare `inventory` with a
  // lockfile) compares against it.
  const writing = update || (!check && !source);
  const comparing = !writing && !options.dryRun;
  let lock: Lockfile | undefined;
  const github = source?.kind === 'github';
  const lockName = github ? 'actions.lock' : LOCKFILE_NAME;
  if (comparing) {
    if (!source) {
      logger.error(
        `No ${LOCKFILE_NAME} found (or GitHub's ${GITHUB_LOCKFILE}). Create one with: secureci inventory --update-lock`
      );
      process.exit(1);
    }
    try {
      lock = readLockfile(source);
    } catch (error) {
      logger.error(
        `Could not read ${lockName}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
      process.exit(1);
    }
  }

  // Download messages would corrupt --dry-run's JSON on stdout and clash
  // with the progress lines; warnings and errors still go to stderr.
  const level = logger.getLevel();
  if (level === LogLevel.INFO) logger.setLevel(LogLevel.WARN);
  const online = !options.offline;
  if (online && direct.length > 0) {
    process.stderr.write(
      `Resolving ${direct.length} action(s) over the network, and reading the actions they use. This can take a while (--offline uses only what is cached).\n`
    );
  }

  // 1. Resolve each tag or branch to the commit it points at.
  const toResolve = online ? direct.filter((a) => !a.resolvedSha) : [];
  const resolving = new Progress('Resolving tags', toResolve.length);
  for (const action of toResolve) {
    resolving.tick(action.uses);
    action.resolvedSha = await resolveActionSha(action.uses);
  }
  resolving.done(`Resolved ${toResolve.length} tag(s)`);

  // 2. Follow remote composite actions and reusable workflows into the
  // actions they use, downloaded at the resolved commit.
  const reading = new Progress('Reading actions', online ? direct.length : 0);
  let read = 0;
  const actions = (
    await addTransitive(direct, {
      resolveSha: online ? (uses) => resolveActionSha(uses) : undefined,
      fetch: (uses, kind) => {
        if (online)
          reading.tick(uses.replace(/@([0-9a-f]{12})[0-9a-f]{28}$/, '@$1'));
        read++;
        return kind === 'action'
          ? fetchAction(uses, { offline: options.offline })
          : fetchRepoFile(uses, { offline: options.offline });
      },
      warn: (message) => logger.warn(message),
      onQueue: () => reading.grow()
    })
  ).sort((a, b) => a.uses.localeCompare(b.uses));
  reading.done(`Read ${read} action(s) for the actions they use`);

  // 3. Repositories: identity (recorded when writing; when comparing, only
  // where the lock has one), and whether a SHA-pinned action's repository
  // still exists, since resolving a pin needs no network.
  type RepoCheck = {
    owner: string;
    repo: string;
    identity: boolean;
    existence: boolean;
  };
  const repos = new Map<string, RepoCheck>();
  if (online) {
    for (const action of actions) {
      if (!action.resolvedSha) continue;
      const identity = !lock || lock.actions[action.uses]?.repoId !== undefined;
      const existence = comparing && action.pinned;
      if (!identity && !existence) continue;
      const key = `${action.owner}/${action.repo}`.toLowerCase();
      const entry = repos.get(key) ?? {
        owner: action.owner,
        repo: action.repo,
        identity: false,
        existence: false
      };
      entry.identity ||= identity;
      entry.existence ||= existence;
      repos.set(key, entry);
    }
  }
  const identities = new Map<string, { ownerId: number; repoId: number }>();
  const missingRepos = new Set<string>();
  const checking = new Progress('Checking repositories', repos.size);
  for (const [key, r] of repos) {
    checking.tick(`${r.owner}/${r.repo}`);
    const identity = r.identity
      ? await resolveRepoIdentity(r.owner, r.repo)
      : undefined;
    if (identity) identities.set(key, identity);
    else if (r.existence && !(await repoExists(r.owner, r.repo))) {
      missingRepos.add(key);
    }
  }
  checking.done(
    `Checked ${repos.size} repositor${repos.size === 1 ? 'y' : 'ies'}`
  );
  for (const action of actions) {
    const identity = identities.get(
      `${action.owner}/${action.repo}`.toLowerCase()
    );
    if (identity && action.resolvedSha) Object.assign(action, identity);
  }

  // 4. Known security advisories for every action, direct and transitive.
  const repoCount = new Set(
    actions.map((a) => `${a.owner}/${a.repo}`.toLowerCase())
  ).size;
  const advising = new Progress(
    'Checking security advisories',
    online ? repoCount : 0
  );
  const advisoryReport: AdvisoryReport = await new AdvisoryChecker({
    offline: !online,
    onLookup: (repo) => {
      if (online) advising.tick(repo);
    }
  }).check(targetsFromInventory(actions));
  advising.done(
    `Checked security advisories for ${repoCount} repositor${repoCount === 1 ? 'y' : 'ies'}`
  );
  logger.setLevel(level);

  const current = lockEntries(actions);

  // --dry-run: print the resolved inventory as JSON, touching nothing.
  if (options.dryRun) {
    console.log(
      JSON.stringify(
        {
          actions,
          advisories: advisoryReport.findings,
          advisoryUnknownVersions: advisoryReport.unknownVersions,
          // Repositories whose advisories couldn't be checked, so a clean
          // list isn't read as complete (`secureci upload` sends it).
          advisoryUnchecked: advisoryReport.unchecked
        },
        null,
        2
      )
    );
    // The findings are in the JSON; say on stderr what wasn't checked.
    describeReport(advisoryReport)
      .filter((line) => line.kind === 'note' && line.level === 'warn')
      .forEach((line) => logger.warn(line.text));
    return;
  }

  // Advisories are reported, but don't change the exit code here: gate on
  // them with `secureci validate` (rule secureci/vulnerable-action).
  for (const line of describeReport(advisoryReport)) {
    logger[line.level](line.text);
  }

  // Used references that couldn't be resolved to a commit now.
  const unresolved = actions.filter((a) => !a.resolvedSha);

  if (writing) {
    if (online) {
      unresolved.forEach((a) =>
        logger.warn(
          `Not locked: could not resolve ${a.uses} (repository deleted, renamed or private, or the network is unavailable?)`
        )
      );
    }
    // Given some of the workflows, lock what they use and keep the other
    // workflows' entries as locked, instead of dropping them.
    let entries = current;
    const others = source ? otherWorkflowFiles(targets) : [];
    if (source && others.length > 0) {
      let previous: Lockfile;
      try {
        previous = readLockfile(source);
      } catch (error) {
        logger.error(
          `Could not read ${lockName}: ${error instanceof Error ? error.message : 'Unknown error'}. Run without file arguments to rewrite it from every workflow.`
        );
        process.exit(1);
      }
      // actions.lock records no `via`, so its transitive entries can't be
      // told apart from unused ones: keep them all.
      const otherUses = github
        ? undefined
        : await workflowUses(others, lockName);
      const merged = mergeLock(previous.actions, current, otherUses);
      entries = merged.actions;
      if (merged.kept > 0) {
        logger.info(
          `Kept ${merged.kept} action(s) from ${lockName} for the other workflows.`
        );
      }
    }
    fs.writeFileSync(lockPath, serializeSecureciLockfile(entries));
    if (crossCheckGitHubLockfile(entries, (m) => logger.warn(m)) > 0) {
      logger.warn(LOCKFILES_DISAGREE_HINT);
    }
    const transitive = Object.values(entries).filter((e) => e.via).length;
    logger.success(
      `Wrote ${Object.keys(entries).length} action(s) to ${LOCKFILE_NAME}` +
        (transitive > 0 ? ` (${transitive} used by other actions)` : '') +
        '. Commit it to track supply-chain drift.'
    );
    return;
  }

  // Where the CLI stops: one repository, one run. The App does this across
  // an organisation, on a schedule, with history and alerts.
  const appHint = () =>
    logger.info(
      'The SecureCI GitHub App can run this check on every repository daily, keeps 90 days of drift history and alerts you when a locked action moves: https://secure-ci.dev'
    );
  const fixHint = github
    ? 'run `gh actions-lock` to update actions.lock'
    : 'run with --update-lock to accept it';
  logger.info(`Checking against ${github ? GITHUB_LOCKFILE : LOCKFILE_NAME}`);

  const diff = diffLock(current, lock as Lockfile);
  for (const d of diff.drifted) {
    logger.error(
      `Drift: ${d.uses} now resolves to ${d.to.slice(0, 12)} (was ${d.from.slice(0, 12)})`
    );
  }
  for (const d of diff.identity) {
    logger.error(
      `Repository changed: ${d.uses} ${d.field} is now ${d.to} (was ${d.from}). The name now points at a different ${d.field === 'repo_id' ? 'repository (deleted and re-created?)' : 'owner (transferred, or the account re-registered?)'}.`
    );
  }
  for (const a of actions) {
    if (missingRepos.has(`${a.owner}/${a.repo}`.toLowerCase())) {
      logger.error(
        `Repository gone: ${a.uses} can no longer be read (deleted, renamed or made private?). The locked commit can't be fetched, and the name could be re-registered by someone else.`
      );
    }
  }
  // Online, a used reference that doesn't resolve is a failure (its
  // repository may be gone); offline, tags can't resolve, so it's a warning.
  for (const a of unresolved) {
    const locked = lock?.actions[a.uses];
    const at = locked ? ` (locked at ${locked.commit.slice(0, 12)})` : '';
    if (online) {
      logger.error(
        `Could not resolve ${a.uses}${at}: the repository or ref may have been deleted, renamed or made private, or the network is unavailable.`
      );
    }
  }
  if (!online && unresolved.length > 0) {
    logger.warn(
      `Not checked offline (tags need the network): ${unresolved.map((a) => a.uses).join(', ')}`
    );
  }
  diff.added.forEach((u) => logger.warn(`New action not in ${lockName}: ${u}`));
  // With both lockfiles, they must pin the same commits (offline too: this
  // only reads the files).
  const bothLockfiles =
    !github && fs.existsSync(path.join(process.cwd(), GITHUB_LOCKFILE));
  const disagreements = github
    ? 0
    : crossCheckGitHubLockfile((lock as Lockfile).actions, (m) =>
        logger.error(m)
      );
  // actions.lock is written by `gh actions-lock`, which may record entries
  // SecureCI doesn't follow, so "no longer used" is only for secureci.lock.
  // A reference still in use but unresolved isn't "no longer used".
  if (!github) {
    const used = new Set(unresolved.map((a) => a.uses));
    diff.removed
      .filter((u) => !used.has(u))
      .forEach((u) => logger.info(`In ${lockName} but no longer used: ${u}`));
  }
  if (diff.identity.length > 0) {
    logger.error(
      `A locked repository is no longer the one that was locked. Verify it before trusting it, then ${fixHint}.`
    );
    appHint();
    process.exit(1);
  }
  if (missingRepos.size > 0 || (online && unresolved.length > 0)) {
    logger.error(
      `Locked actions could not be verified. Check that each repository and ref still exists and is readable${githubToken() ? '' : ' (set GITHUB_TOKEN for private repositories)'}.`
    );
    process.exit(1);
  }
  if (diff.drifted.length > 0) {
    logger.error(
      `Action commits drifted from ${lockName}. Review the change, then ${fixHint}.`
    );
    appHint();
    process.exit(1);
  }
  if (diff.added.length > 0) {
    logger.warn(`New actions are not yet in ${lockName} (${fixHint}).`);
    process.exit(1);
  }
  if (disagreements > 0) {
    logger.error(
      `${LOCKFILE_NAME} and actions.lock pin different code: the runner enforces actions.lock. ${LOCKFILES_DISAGREE_HINT}`
    );
    process.exit(1);
  }
  logger.success(`No action drift against ${lockName}.`);
  if (bothLockfiles) {
    logger.success(`${LOCKFILE_NAME} and actions.lock agree.`);
  }
}

async function runPin(
  files: string[],
  options: {
    check?: boolean;
    contract?: string;
    offline?: boolean;
    updateLock?: boolean;
  }
): Promise<void> {
  if (options.check && options.updateLock) {
    logger.error('Use either --update-lock or --check, not both.');
    process.exit(1);
  }
  const given = files.length > 0 ? files : defaultWorkflowFiles();
  if (given.length === 0) {
    logger.error('No workflow files given and none found in .github/workflows');
    process.exit(1);
  }
  given.forEach(requireFile);
  // Explicit files are pinned as given; the default run covers the whole
  // repository, including local actions the workflows use.
  const targets = files.length > 0 ? given : localPinTargets(given);

  let allow: string[] = [];
  if (options.contract) {
    try {
      const source = await resolveContractSource(options.contract, {
        fetchFile: (uses) => fetchRepoFile(uses, { offline: options.offline }),
        resolveSha: (uses) =>
          options.offline
            ? Promise.resolve(cachedActionSha(uses))
            : resolveActionSha(uses),
        warn: (message) => logger.warn(message)
      });
      allow = parsePipelineContract(source.file).pins?.allow ?? [];
    } catch (error) {
      logger.error(
        `Could not read governance policy ${options.contract}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
      process.exit(1);
    }
  }

  // Each distinct reference is resolved once, across all files.
  const resolving = new Progress('Resolving tags', 0);
  const resolved = new Map<string, Promise<string | undefined>>();
  const resolve = (uses: string): Promise<string | undefined> => {
    let sha = resolved.get(uses);
    if (!sha) {
      if (options.offline) {
        sha = Promise.resolve(cachedActionSha(uses));
      } else {
        resolving.grow();
        resolving.tick(uses);
        sha = resolveActionSha(uses);
      }
      resolved.set(uses, sha);
    }
    return sha;
  };

  const display = (file: string) =>
    path.relative(process.cwd(), path.resolve(file)) || file;
  let changes = 0;
  let changedFiles = 0;
  let unresolved = 0;
  let unreadable = false;
  const report = options.check
    ? (m: string) => logger.error(m)
    : (m: string) => logger.warn(m);
  for (const file of targets) {
    const name = display(file);
    let result;
    try {
      result = await pinContent(fs.readFileSync(file, 'utf-8'), resolve, {
        allow
      });
    } catch (error) {
      logger.error(
        `Could not read ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
      unreadable = true;
      continue;
    }
    for (const a of result.allowed) {
      logger.info(`${name}:${a.line} ${a.uses} left on its tag (pins.allow)`);
    }
    for (const c of result.changes) {
      logger.info(
        `${name}:${c.line} ${c.uses} -> ${c.sha.slice(0, 12)} (${c.ref})`
      );
    }
    for (const u of result.unresolved) {
      report(
        `${name}:${u.line} ${u.uses} ${u.reason}` +
          (options.offline && u.reason.startsWith('could not')
            ? ' (offline: only refs in the action cache resolve)'
            : '') +
          '; left unchanged'
      );
    }
    changes += result.changes.length;
    unresolved += result.unresolved.length;
    if (result.changes.length > 0) {
      changedFiles++;
      if (!options.check) fs.writeFileSync(file, result.content);
    }
  }
  resolving.done(`Resolved ${resolved.size} reference(s)`);

  const fileCount = `${changedFiles} file(s)`;
  const unresolvedHint = options.offline
    ? ''
    : ` (check that each repository and ref exists${githubToken() ? '' : '; set GITHUB_TOKEN for private repositories'})`;
  if (options.check) {
    if (changes > 0) {
      logger.error(
        `${changes} reference(s) would be pinned in ${fileCount}. Run \`secureci pin\` to pin them.`
      );
    }
    if (unresolved > 0) {
      logger.error(
        `${unresolved} reference(s) could not be resolved${unresolvedHint}.`
      );
    }
    if (changes > 0 || unresolved > 0 || unreadable) process.exit(1);
    logger.success('Nothing to pin: every remote reference is pinned.');
    return;
  }
  if (changes > 0) {
    logger.success(`Pinned ${changes} reference(s) in ${fileCount}.`);
  } else if (unresolved === 0) {
    logger.success('Nothing to pin: every remote reference is pinned.');
  }
  if (unresolved > 0) {
    logger.warn(
      `${unresolved} reference(s) could not be resolved and were left unchanged${unresolvedHint}.`
    );
  }
  if (unreadable) process.exit(1);
  if (options.updateLock) {
    await runInventory(files, { offline: options.offline, updateLock: true });
  }
}

/**
 * `secureci update`: move one action (or, with --all, every remote action)
 * to a ref, re-pinning it to that ref's commit, then refresh secureci.lock
 * when the repository has one.
 */
async function runUpdate(
  action: string | undefined,
  files: string[],
  options: { all?: boolean }
): Promise<void> {
  if (options.all && action !== undefined) files = [action, ...files];
  const spec = options.all ? undefined : action && parseActionSpec(action);
  if (!options.all && !spec) {
    logger.error(
      action
        ? `${action} is not an action reference (owner/repo[@ref] or owner/repo/path[@ref]).`
        : 'Name an action to update (e.g. `secureci update actions/checkout@v4.2.2`), or pass --all.'
    );
    process.exit(1);
  }
  const given = files.length > 0 ? files : defaultWorkflowFiles();
  if (given.length === 0) {
    logger.error('No workflow files given and none found in .github/workflows');
    process.exit(1);
  }
  given.forEach(requireFile);
  const targets = files.length > 0 ? given : localPinTargets(given);
  const display = (file: string) =>
    path.relative(process.cwd(), path.resolve(file)) || file;

  const contents = new Map<string, string>();
  let unreadable = false;
  for (const file of targets) {
    try {
      const content = fs.readFileSync(file, 'utf-8');
      findUsesSites(content); // throws on invalid YAML
      contents.set(file, content);
    } catch (error) {
      logger.error(
        `Could not read ${display(file)}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
      unreadable = true;
    }
  }

  // Naming an action no file uses is a mistake; say so before resolving.
  if (
    spec &&
    ![...contents.values()].some((content) =>
      findUsesSites(content).some((site) => matchesAction(site.uses, spec.name))
    )
  ) {
    logger.error(
      `${spec.name} is not used in ${files.length > 0 ? 'the given files' : '.github/workflows or the local actions they use'}; nothing to update.`
    );
    process.exit(1);
  }

  // What to move each action to: the ref asked for, else the latest release.
  const wanted: Array<{
    name: string;
    owner: string;
    repo: string;
    ref?: string;
  }> = spec
    ? [spec]
    : [...new Set([...contents.values()].flatMap(remoteActionRepos))].map(
        (name) => {
          const [owner, repo] = name.split('/');
          return { name, owner, repo };
        }
      );
  // A named action that can't be resolved is an error; under --all, one
  // repository without a release doesn't stop the others.
  const problem = (message: string) =>
    spec ? logger.error(message) : logger.warn(message);
  const resolving = new Progress('Resolving versions', wanted.length);
  const updates: UpdateTarget[] = [];
  let unresolved = 0;
  for (const want of wanted) {
    resolving.tick(want.name);
    let ref = want.ref;
    if (ref === undefined) {
      const tags = await lsRemoteTags(
        `${serverUrl()}/${want.owner}/${want.repo}.git`
      );
      ref = tags && latestTag(tags.keys());
      if (!ref) {
        problem(
          `${want.name}: no release found (${tags ? 'no version tags' : 'the repository could not be read'}); left unchanged`
        );
        unresolved++;
        continue;
      }
    }
    const sha = await resolveActionSha(`${want.owner}/${want.repo}@${ref}`);
    if (!sha) {
      problem(
        `${want.name}@${ref} could not be resolved to a commit (check that the repository and ref exist${githubToken() ? '' : '; set GITHUB_TOKEN for private repositories'}); left unchanged`
      );
      unresolved++;
      continue;
    }
    updates.push({ name: want.name, ref, sha });
  }
  resolving.done(`Resolved ${updates.length} version(s)`);
  if (spec && updates.length === 0) process.exit(1);

  let changes = 0;
  let changedFiles = 0;
  for (const [file, original] of contents) {
    let content = original;
    for (const target of updates) {
      const result = updateContent(content, target);
      for (const c of result.changes) {
        logger.info(
          `${display(file)}:${c.line} ${c.uses} -> ${c.sha.slice(0, 12)} (${c.ref})`
        );
      }
      for (const u of result.skipped) {
        logger.warn(`${display(file)}:${u.line} ${u.uses} ${u.reason}`);
      }
      changes += result.changes.length;
      content = result.content;
    }
    if (content !== original) {
      changedFiles++;
      fs.writeFileSync(file, content);
    }
  }

  if (changes > 0) {
    logger.success(
      `Updated ${changes} reference(s) in ${changedFiles} file(s).`
    );
  } else if (spec) {
    logger.success(`${spec.name} is already at ${updates[0].ref}.`);
  } else {
    logger.success('Nothing to update: every action is at its latest release.');
  }
  if (unresolved > 0 && !spec) {
    logger.warn(`${unresolved} action(s) could not be updated.`);
  }

  if (changes > 0) {
    // Keep a committed lockfile in step with the workflows.
    const lock = findLockfile(process.cwd());
    if (lock?.kind === 'secureci') {
      await runInventory(files, { updateLock: true });
    } else if (lock?.kind === 'github') {
      logger.warn(
        `${GITHUB_LOCKFILE} is GitHub's lockfile and SecureCI doesn't write it: run \`gh actions-lock\` to update it.`
      );
    }
  }
  if (unreadable) process.exit(1);
}

async function runValidate(
  files: string[],
  contractFile: string | undefined,
  recurse: ContractRecurse,
  format: ReportFormat,
  offline: boolean
): Promise<void> {
  // Only text mode narrates; json/sarif write nothing but the report to
  // stdout, so the output is pipeable.
  const quiet = format !== 'text';
  const say = (fn: () => void) => {
    if (!quiet) fn();
  };

  // A contract may be a local file or `owner/repo/path@ref` in another
  // repository; resolve it once and record which version was enforced.
  let contractPath = contractFile;
  let contract: ContractInfo | undefined;
  let contractError: string | undefined;
  if (contractFile) {
    try {
      const source = await resolveContractSource(contractFile, {
        fetchFile: (uses) => fetchRepoFile(uses, { offline }),
        resolveSha: async (uses) =>
          offline ? undefined : resolveActionSha(uses),
        warn: (message) => logger.warn(message)
      });
      contractPath = source.file;
      const remote = source.remote;
      contract = remote
        ? {
            source: remote.uses,
            ref: remote.ref,
            commit: remote.commit,
            pinned: remote.pinned
          }
        : { source: contractFile };
      if (remote) {
        say(() =>
          logger.info(
            `Using governance policy ${remote.uses}${remote.commit ? ` at commit ${remote.commit.slice(0, 12)}` : ''}`
          )
        );
      }
    } catch (error) {
      contractError = error instanceof Error ? error.message : 'Unknown error';
    }
  }

  // Distinct across all files, for one warning per run (text mode only).
  const uninspected = new Set<string>();

  // One lookup per repository across all files (and a 24h disk cache).
  const { entries, advisories } = contractError
    ? {
        entries: files.map((file) =>
          failedEntry(file, new Error(contractError))
        ),
        advisories: [] as AdvisoryReport[]
      }
    : await validateFiles(files, {
        files: diskFiles,
        contract: contractPath
          ? () => parsePipelineContract(contractPath as string)
          : undefined,
        recurse,
        offline,
        onUninspected: (uses) => uninspected.add(uses),
        advisories: new AdvisoryChecker({ offline }),
        onStage: (stage, file) =>
          say(() =>
            logger.info(
              stage === 'contract'
                ? `Validating against governance policy: ${contractPath}`
                : `Validating ${stage}: ${file}`
            )
          )
      });

  const allValid = entries.every((e) => e.result.valid);

  // What couldn't be checked, once for all files: warnings on stderr, and
  // (text mode only) unknown versions as info. Findings are in the results.
  for (const line of describeReport(mergeReports(advisories))) {
    if (line.kind !== 'note') continue;
    if (line.level === 'warn') logger.warn(line.text);
    else say(() => logger.info(line.text));
  }

  if (quiet) {
    console.log(formatReport(entries, format, { contract }));
    if (!allValid) process.exit(1);
    return;
  }

  for (const { file, result } of entries) {
    if (result.valid) logger.success(`Validation passed: ${file}`);
    else logger.error(`Validation failed: ${file}`);
    for (const error of result.errors) {
      const line = `  [${error.severity.toUpperCase()}] ${error.path}: ${error.message}`;
      if (error.severity === 'warning') logger.warn(line);
      else logger.error(line);
    }
  }
  // A wrapper that wasn't looked inside can hide a forbidden action.
  if (uninspected.size > 0) {
    logger.warn(uninspectedWarning(uninspected.size, recurse));
  }
  if (!allValid) process.exit(1);
}

/** What the policy check didn't look inside, and how to make it. */
function uninspectedWarning(count: number, recurse: ContractRecurse): string {
  const one = count === 1;
  // With none, local references are skipped too.
  const remote = recurse === 'none' ? '' : 'remote ';
  const what = one
    ? `${remote}action or reusable workflow wasn't`
    : `${remote}actions or reusable workflows weren't`;
  const why =
    recurse === 'none'
      ? ', local ones included (--contract-recurse none)'
      : `, only the ${one ? 'reference itself' : 'references themselves'}`;
  return `Governance policy: ${count} ${what} inspected${why}; pass --contract-recurse all to check inside ${one ? 'it' : 'them'}`;
}

async function runInit(options: {
  contract?: string;
  upload: boolean;
  output: string;
  force?: boolean;
  pin: boolean;
  offline?: boolean;
}): Promise<void> {
  const output = path.resolve(process.cwd(), options.output);
  if (fs.existsSync(output) && !options.force) {
    logger.error(
      `${options.output} already exists; pass --force to overwrite it.`
    );
    process.exit(1);
  }

  let unpinned: Array<{ uses: string; reason: string }> = [];
  let content = renderInitWorkflow({
    version: readVersion(),
    contract: options.contract,
    upload: options.upload
  });

  // Pin action tags to commit SHAs (`owner/repo@<sha> # v4`), as
  // `secureci pin` would. A ref that can't be resolved keeps its tag.
  if (options.pin) {
    const result = await pinContent(content, (uses) =>
      options.offline
        ? Promise.resolve(cachedActionSha(uses))
        : resolveActionSha(uses)
    );
    content = result.content;
    unpinned = result.unresolved;
  }

  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, content);

  logger.success(`Wrote ${options.output}`);
  for (const problem of unpinned) {
    logger.warn(
      `${problem.uses} ${problem.reason}; left on its tag. Run \`secureci pin ${options.output}\` to pin it later.`
    );
  }
  if (options.upload) {
    logger.info(
      'The workflow uploads SARIF to code scanning (needs actions: read and security-events: write).'
    );
    logger.info(
      'Code scanning must be enabled for the repository (Settings > Code security) for the SARIF upload to work; otherwise regenerate with --no-upload.'
    );
  }
  logger.info('Commit it and open a pull request to see SecureCI run.');
}

function listWorkflows(): void {
  const workflowsDir = path.join(process.cwd(), '.github', 'workflows');

  if (!fs.existsSync(workflowsDir)) {
    logger.warn('No .github/workflows directory found in current directory');
    return;
  }

  const files = fs
    .readdirSync(workflowsDir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));

  if (files.length === 0) {
    logger.info('No workflow files found');
    return;
  }

  logger.info('Available workflows:');
  files.forEach((file) => {
    const filePath = path.join(workflowsDir, file);
    try {
      const parsed = parseFile(filePath);
      if (parsed.type === 'workflow') {
        logger.info(`  - ${file}: ${parsed.file.name}`);
      }
    } catch {
      logger.warn(`  - ${file}: (failed to parse)`);
    }
  });
}

const configCmd = program
  .command('config')
  .description(
    `Manage configuration: ~/.secureci/config.yml, or with --local the repository's ${REPO_CONFIG_FILE}`
  );

const LOCAL_HELP = `Use the repository's ${REPO_CONFIG_FILE} (at the git root) instead of ~/.secureci/config.yml`;

/** The file `config` reads and writes: global, or with --local the repo's. */
function configFile(local: boolean | undefined): string {
  if (!local) return getConfigFilePath();
  const root = findRepoRoot();
  const file = path.join(root, REPO_CONFIG_FILE);
  if (!fs.existsSync(file)) {
    let fromPackage = false;
    try {
      fromPackage = loadRepoConfig(root) !== undefined;
    } catch {
      // Reported when the config is read.
    }
    if (fromPackage) {
      logger.error(
        `This repository's SecureCI config is the "secureci" key of package.json; edit it there (config --local only edits ${REPO_CONFIG_FILE})`
      );
      process.exit(1);
    }
  }
  return file;
}

/** The config `config get|list` shows; the repository's is checked. */
function readConfig(local: boolean | undefined): SecureciConfig {
  if (!local) return loadConfig();
  try {
    return loadRepoConfig(findRepoRoot())?.config ?? {};
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

function requireConfigKey(key: string): void {
  if (!isValidConfigKey(key)) {
    logger.error(
      `Unknown config key "${key}". Valid keys: ${CONFIG_KEY_FORMS.join(', ')}`
    );
    process.exit(1);
  }
}

function showValue(value: unknown): string {
  if (value === undefined) return '(unset)';
  return typeof value === 'object' && !Array.isArray(value)
    ? JSON.stringify(value)
    : String(value);
}

configCmd
  .command('path')
  .description('Print the config file path')
  .option('--local', LOCAL_HELP)
  .action((options: { local?: boolean }) => {
    logger.info(configFile(options.local));
  });

configCmd
  .command('list')
  .description(
    'List config values (globally, including built-in defaults), environments and profiles'
  )
  .option('--local', LOCAL_HELP)
  .action((options: { local?: boolean }) => {
    const config = readConfig(options.local);
    for (const key of CONFIG_KEYS) {
      const value = config[key];
      if (options.local && value === undefined) continue;
      const fallback = DEFAULT_CONFIG[key as keyof typeof DEFAULT_CONFIG];
      logger.info(
        `${key}=${
          value !== undefined
            ? value
            : fallback !== undefined
              ? `${fallback} (default)`
              : '(unset)'
        }`
      );
    }
    for (const [label, image] of Object.entries(
      config['runner-images'] ?? {}
    )) {
      logger.info(`runner-images.${label}=${image}`);
    }
    for (const [key, value] of [
      ...environmentEntries(config),
      ...profileEntries(config)
    ]) {
      logger.info(`${key}=${value}`);
    }
  });

configCmd
  .command('get <key>')
  .description('Print a config value')
  .option('--local', LOCAL_HELP)
  .action((key: string, options: { local?: boolean }) => {
    requireConfigKey(key);
    logger.info(showValue(getConfigValue(readConfig(options.local), key)));
  });

configCmd
  .command('set <key> <value>')
  .description(
    'Set a config value, e.g. profiles.dev.workflow.runs-on ubuntu-latest'
  )
  .option('--local', LOCAL_HELP)
  .action((key: string, value: string, options: { local?: boolean }) => {
    requireConfigKey(key);
    const file = configFile(options.local);
    const before = fs.existsSync(file)
      ? fs.readFileSync(file, 'utf-8')
      : undefined;
    try {
      const parsedValue = updateConfigFile(file, key, value);
      if (options.local) {
        try {
          // Refuse what a repository's config can't hold.
          loadRepoConfig(path.dirname(file));
        } catch (error) {
          if (before === undefined) fs.rmSync(file, { force: true });
          else fs.writeFileSync(file, before);
          throw error;
        }
      }
      logger.success(`Set ${key}=${showValue(parsedValue)} in ${file}`);
    } catch (error) {
      logger.error(error instanceof Error ? error.message : 'Invalid value');
      process.exit(1);
    }
  });

configCmd
  .command('unset <key>')
  .description('Remove a config value, reverting to the built-in default')
  .option('--local', LOCAL_HELP)
  .action((key: string, options: { local?: boolean }) => {
    requireConfigKey(key);
    const file = configFile(options.local);
    try {
      updateConfigFile(file, key, undefined);
    } catch (error) {
      logger.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    logger.success(`Unset ${key} in ${file}`);
  });

const orgCmd = program.command('org').description('Organisation-wide commands');

orgCmd
  .command('scan')
  .description(
    'Scan the GitHub Actions workflows of every repository in an organisation and pack the JSON results into one archive (runs org-scan.sh; source code is never downloaded)'
  )
  .argument('[org]', 'GitHub organisation (or user) to scan')
  .option(
    '--repos <file>',
    'Scan only the repositories in this file (one "name" or "owner/name" per line)'
  )
  .option(
    '--out <dir>',
    'Output directory (default: ./secureci-org-scan-<org>)'
  )
  .option(
    '-c, --contract <file>',
    'Also check workflows against this governance policy (local file or owner/repo/path@ref)'
  )
  .option('--include-forks', 'Also scan forked repositories')
  .option(
    '--print-script',
    'Print the script this command runs, to review it, and exit'
  )
  .action(
    async (
      org: string | undefined,
      options: {
        repos?: string;
        out?: string;
        contract?: string;
        includeForks?: boolean;
        printScript?: boolean;
      }
    ) => {
      if (options.printScript) {
        process.stdout.write(ORG_SCAN_SCRIPT);
        return;
      }
      if (!org) {
        logger.error('Missing <org>: secureci org scan <org>');
        process.exit(2);
      }
      try {
        const code = await runOrgScan(org, options, {
          spawn: (command, args, spawnOptions) =>
            spawn(command, args, spawnOptions),
          tmpdir: os.tmpdir,
          execPath: process.execPath,
          entry: process.argv[1],
          env: process.env
        });
        process.exit(code);
      } catch (error) {
        logger.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      }
    }
  );

const cacheCmd = program
  .command('cache')
  .description('Manage the cache of downloaded remote actions');

cacheCmd
  .command('path')
  .description('Print the action cache directory')
  .action(() => {
    logger.info(getActionCacheDir());
  });

cacheCmd
  .command('clear')
  .description('Delete all cached remote actions')
  .action(() => {
    clearActionCache();
  });

// With no command, show help and fail, like other vendor CLIs.
if (process.argv.length <= 2) {
  program.outputHelp({ error: true });
  process.exit(1);
}

program.parse();
