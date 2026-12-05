/**
 * The pipeline contract as the SecureCI Action takes it: the `contract:`
 * input of each `secure-ci/cli` step. Reading and setting it is
 * line-based on the YAML text, so comments and formatting survive: a step
 * is found by its `uses:` line, and anything not in plain block style is
 * left alone with a reason.
 */

/** Two contract references, equal but for the case of owner and repo. */
export function sameContractReference(a: string, b: string | null): boolean {
  if (b === null) return false;
  const norm = (ref: string): string => {
    const [owner = '', repo = '', ...rest] = ref.split('/');
    return [owner.toLowerCase(), repo.toLowerCase(), ...rest].join('/');
  };
  return norm(a) === norm(b);
}

const USES =
  /^(\s*)(-\s+)?uses:\s*(["']?)secure-ci\/cli@[^\s"'#]+\3\s*(?:#.*)?$/i;
const DASH = /^(\s*)(-\s+)/;

const indentOf = (line: string): number => /^\s*/.exec(line)![0].length;
const isFiller = (line: string): boolean => /^\s*(#.*)?$/.test(line);
/**
 * The value without a trailing YAML comment (a `#` after whitespace).
 * A linear scan: a regex such as /\s+#.*$/ backtracks on long runs of
 * spaces, and workflow text is untrusted.
 */
function stripComment(value: string): string {
  for (let i = 1; i < value.length; i++) {
    if (value[i] === '#' && /\s/.test(value[i - 1] ?? '')) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value;
}
const unquote = (value: string): string =>
  stripComment(value).replace(/^(["'])(.*)\1$/, '$2');

interface Step {
  /** 0-based line of `uses:`. */
  uses: number;
  /** The column of the step's keys. */
  keyIndent: number;
  /** First and (exclusive) last line of the step. */
  start: number;
  end: number;
  /** The `with:` line, if any, and whether it is a block mapping. */
  with: number | null;
  withBlock: boolean;
  /** The `contract:` line under `with:`, if any. */
  contract: number | null;
  /** The column of `with:`'s children (when it has any). */
  childIndent: number | null;
}

/** The key at `keyIndent` on line `i` of a step (after a `- `), or null. */
function keyAt(lines: string[], i: number, keyIndent: number): string | null {
  const line = lines[i]!;
  const dash = DASH.exec(line);
  const at = dash ? dash[0].length : indentOf(line);
  if (at !== keyIndent) return null;
  return line.slice(at);
}

function findSteps(lines: string[]): Step[] {
  const steps: Step[] = [];
  for (const [i, line] of lines.entries()) {
    const m = USES.exec(line);
    if (m === null) continue;
    const keyIndent = (m[1]?.length ?? 0) + (m[2]?.length ?? 0);
    let start = i;
    if (m[2] === undefined) {
      // Walk up to the step's `- ` line, past its other keys.
      start = -1;
      for (let j = i - 1; j >= 0; j--) {
        const up = lines[j]!;
        if (isFiller(up)) continue;
        const dash = DASH.exec(up);
        if (dash && dash[0].length === keyIndent) {
          start = j;
          break;
        }
        if (indentOf(up) < keyIndent) break;
      }
      if (start === -1) continue;
    }
    let end = lines.length;
    for (let j = start + 1; j < lines.length; j++) {
      if (!isFiller(lines[j]!) && indentOf(lines[j]!) < keyIndent) {
        end = j;
        break;
      }
    }
    const step: Step = {
      uses: i,
      keyIndent,
      start,
      end,
      with: null,
      withBlock: false,
      contract: null,
      childIndent: null
    };
    for (let j = start; j < end; j++) {
      const key = keyAt(lines, j, keyIndent);
      if (key === null || !/^with:/.test(key)) continue;
      step.with = j;
      step.withBlock = /^with:\s*(#.*)?$/.test(key);
      for (let k = j + 1; k < end; k++) {
        const child = lines[k]!;
        if (isFiller(child)) continue;
        const indent = indentOf(child);
        if (indent <= keyIndent) break;
        step.childIndent ??= indent;
        if (indent === step.childIndent && /^\s*contract:/.test(child)) {
          step.contract = k;
        }
      }
    }
    steps.push(step);
  }
  return steps;
}

function contractValue(lines: string[], step: Step): string | null {
  if (step.contract === null) return null;
  const value = lines[step.contract]!.replace(/^\s*contract:\s*/, '');
  return unquote(value.trim());
}

/** Each `secure-ci/cli` step (1-based `uses:` line) and its contract. */
export function secureciSteps(
  content: string
): Array<{ line: number; contract: string | null }> {
  const lines = content.split('\n');
  return findSteps(lines).map((step) => ({
    line: step.uses + 1,
    contract: contractValue(lines, step)
  }));
}

export interface SetContractResult {
  content: string;
  /** Steps changed (1-based `uses:` line) and the reference they had. */
  changes: Array<{ line: number; from: string | null }>;
  /** Steps left alone, and why. */
  skipped: Array<{ line: number; reason: string }>;
}

/**
 * Set `contract: <reference>` on every `secure-ci/cli` step of a workflow
 * or composite action, keeping the rest of the text as it is. A step that
 * already passes the same reference (the repo's case aside) is left as
 * is; one whose `with:` is a flow mapping, or whose `contract:` is a block
 * scalar, is skipped with a reason.
 */
export function setContract(
  content: string,
  reference: string
): SetContractResult {
  const lines = content.split('\n');
  const changes: SetContractResult['changes'] = [];
  const skipped: SetContractResult['skipped'] = [];
  // Bottom up, so earlier steps' line numbers stay put.
  for (const step of findSteps(lines).reverse()) {
    const line = step.uses + 1;
    if (step.with !== null && !step.withBlock) {
      skipped.push({
        line,
        reason: 'its with: is not a block mapping; set contract: by hand'
      });
      continue;
    }
    const current = contractValue(lines, step);
    if (current !== null && sameContractReference(reference, current)) continue;
    if (current !== null && /^[|>]/.test(current)) {
      skipped.push({
        line,
        reason: 'its contract: is a block scalar; set it by hand'
      });
      continue;
    }
    const child = ' '.repeat(step.childIndent ?? step.keyIndent + 2);
    const entry = `${child}contract: ${reference}`;
    if (step.contract !== null) {
      lines[step.contract] = entry;
    } else if (step.with !== null) {
      lines.splice(step.with + 1, 0, entry);
    } else {
      lines.splice(
        step.uses + 1,
        0,
        `${' '.repeat(step.keyIndent)}with:`,
        entry
      );
    }
    changes.push({ line, from: current });
  }
  return {
    content: lines.join('\n'),
    changes: changes.reverse(),
    skipped: skipped.reverse()
  };
}
