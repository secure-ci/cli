import * as fs from 'fs';
import { parsePipelineContractText } from '../core/pipeline-contract-parser';
import type { PipelineContractSpec } from '../types';

export * from '../core/pipeline-contract-parser';

/**
 * Parse a pipeline contract file (`secureci validate --contract <file>`);
 * see parsePipelineContractText for its shape.
 */
export function parsePipelineContract(filePath: string): PipelineContractSpec {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Contract file not found: ${filePath}`);
  }
  return parsePipelineContractText(fs.readFileSync(filePath, 'utf-8'));
}
