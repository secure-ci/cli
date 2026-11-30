import * as path from 'path';
import { dirname, join, normalize } from './path';

// Workflow paths always use `/`, so these must agree with path.posix.
const SAMPLES = [
  '',
  '.',
  '..',
  '/',
  '//',
  'a',
  'a/',
  '/a',
  'a/b/c.yml',
  './a/./b',
  'a/../b',
  'a/b/../../..',
  '../a',
  '../../a/b',
  '/../a',
  'a//b///c',
  '.github/workflows/ci.yml',
  './.github/actions/build/../build/action.yml',
  'a/b/c/../../../../x'
];

describe('normalize', () => {
  it.each(SAMPLES)('agrees with path.posix.normalize for %j', (sample) => {
    expect(normalize(sample)).toBe(path.posix.normalize(sample));
  });
});

describe('join', () => {
  it.each([
    [[]],
    [['']],
    [['', '']],
    [['a', 'b']],
    [['', '.github/workflows/ci.yml']],
    [['.github/actions/x', 'action.yml']],
    [['a/b', '../c']],
    [['a', '/b']],
    [['/', 'a']],
    [['a', '..', '..', 'b']],
    [['.', './x']]
  ])('agrees with path.posix.join for %j', (parts) => {
    expect(join(...parts)).toBe(path.posix.join(...parts));
  });
});

describe('dirname', () => {
  it.each([...SAMPLES, 'a/b/', '/a/b', '///a'])(
    'agrees with path.posix.dirname for %j',
    (sample) => {
      expect(dirname(sample)).toBe(path.posix.dirname(sample));
    }
  );
});
