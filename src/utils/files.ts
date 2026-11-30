import * as fs from 'fs';
import * as path from 'path';
import type { FileSource } from '../core/files';
import { repositoryRoot } from './repository';

export type { FileSource } from '../core/files';
export { memoryFiles } from '../core/files';

/** Files on disk; `./` resolves as on GitHub (see repositoryRoot). */
export const diskFiles: FileSource = {
  read: (file) =>
    fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : undefined,
  isFile: (file) => fs.existsSync(file) && fs.statSync(file).isFile(),
  root: repositoryRoot,
  resolve: (...segments) => path.resolve(...segments),
  relative: (root, file) => path.relative(root, file)
};
