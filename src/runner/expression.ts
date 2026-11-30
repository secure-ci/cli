import * as core from '../core/expression';
import type { ExpressionContext, ExpressionHost } from '../core/expression';
import { logger } from '../utils/logger';
import { hashFiles } from './hash-files';

// The evaluator is pure (src/core/expression.ts); the runner's host hashes
// workspace files on disk and logs expressions that can't be resolved.
export * from '../core/expression';

/** hashFiles() on disk (default: the current directory) and logger warnings. */
const runnerHost: ExpressionHost = {
  hashFiles: (workspace, patterns) =>
    hashFiles(workspace ?? process.cwd(), patterns),
  warn: (message) => logger.warn(message)
};

/** core resolveExpressionValue, with the runner's host. */
export function resolveExpressionValue(
  expr: string | undefined,
  ctx: ExpressionContext
): unknown {
  return core.resolveExpressionValue(expr, ctx, runnerHost);
}

/** core substituteExpressions, with the runner's host. */
export function substituteExpressions(
  input: string,
  ctx: ExpressionContext
): string {
  return core.substituteExpressions(input, ctx, runnerHost);
}

/** core substituteRecord, with the runner's host. */
export function substituteRecord(
  record: Record<string, unknown> | undefined,
  ctx: ExpressionContext
): Record<string, string> {
  return core.substituteRecord(record, ctx, runnerHost);
}

/** core evaluateCondition, with the runner's host. */
export function evaluateCondition(
  expr: string | boolean | undefined,
  ctx: ExpressionContext
): boolean {
  return core.evaluateCondition(expr, ctx, runnerHost);
}
