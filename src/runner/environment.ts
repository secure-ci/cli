import type { Job, RunEnvironment, RunOptions } from '../types';
import type { ResolvedEnvironment } from '../project-config';
import { readEnvFiles } from '../utils/env-file';
import { logger } from '../utils/logger';
import { ExpressionContext, substituteExpressions } from './expression';

/**
 * `top` over `base`. Secret and variable names are case-insensitive, so a
 * `base` entry spelled differently is replaced too.
 */
function overlay(
  base: Record<string, string> = {},
  top: Record<string, string>
): Record<string, string> {
  const replaced = new Set(Object.keys(top).map((key) => key.toLowerCase()));
  return {
    ...Object.fromEntries(
      Object.entries(base).filter(([key]) => !replaced.has(key.toLowerCase()))
    ),
    ...top
  };
}

/** The keys of `file`, with the command line's value where it gives one. */
function commandLineWins(
  file: Record<string, string>,
  commandLine: Record<string, string>
): Record<string, string> {
  const given = new Map(
    Object.entries(commandLine).map(([k, v]) => [k.toLowerCase(), v])
  );
  return Object.fromEntries(
    Object.entries(file).map(([key, value]) => [
      key,
      given.get(key.toLowerCase()) ?? value
    ])
  );
}

/**
 * Read a `--environment` entry's files. `commandLine` holds the `--secret`
 * and `--var` values, which win over the files'.
 */
export function loadEnvironment(
  environment: ResolvedEnvironment,
  commandLine: {
    secrets: Record<string, string>;
    vars: Record<string, string>;
  }
): RunEnvironment {
  const { name } = environment;
  const secrets = readEnvFiles(environment.secretFiles, {
    flagName: `environments.${name}.secret-file`,
    secret: true
  });
  // Masked even where --secret replaces the value.
  logger.registerSecrets(secrets);
  const vars = readEnvFiles(environment.varFiles, {
    flagName: `environments.${name}.var-file`
  });
  return {
    name,
    secrets: commandLineWins(secrets, commandLine.secrets),
    vars: commandLineWins(vars, commandLine.vars)
  };
}

/**
 * The options one job runs with: the selected environment's secrets and
 * vars are added only if the job's `environment:`, evaluated in `ctx`, names
 * it. No other job may see them.
 */
export function optionsForJob(
  job: Job,
  ctx: ExpressionContext,
  options: RunOptions
): { selected: boolean; options: RunOptions } {
  const { environment } = options;
  const declared =
    typeof job.environment === 'object'
      ? job.environment?.name
      : job.environment;
  if (!environment || !declared) return { selected: false, options };

  // An expression that can't be resolved warns and names no environment.
  const name = substituteExpressions(String(declared), ctx);
  if (name.toLowerCase() !== environment.name.toLowerCase()) {
    return { selected: false, options };
  }
  return {
    selected: true,
    options: {
      ...options,
      secrets: overlay(options.secrets, environment.secrets),
      vars: overlay(options.vars, environment.vars)
    }
  };
}
