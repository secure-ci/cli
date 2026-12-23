import type { Job, Step, WorkflowFile } from '../types';

/**
 * Of the jobs about to run, those declaring something a local run silently
 * leaves out: deployment `environment:`, and an explicit `id-token: write`
 * (`write-all` is too broad to mean the job asks for an OIDC token).
 */
export function unsupportedFeatures(
  workflow: WorkflowFile,
  jobIds: string[]
): { environment: string[]; idToken: string[] } {
  return {
    environment: jobIds.filter((id) => workflow.jobs[id].environment),
    idToken: jobIds.filter((id) => {
      const permissions = workflow.jobs[id].permissions ?? workflow.permissions;
      return (
        typeof permissions === 'object' && permissions?.['id-token'] === 'write'
      );
    })
  };
}

/**
 * The note for jobs whose `environment:` isn't loaded: all of them without
 * `--environment`, else those naming another one. A name that is an
 * expression is only known when the job runs, so the note says so.
 */
export function environmentNote(
  workflow: WorkflowFile,
  jobIds: string[],
  selected: string | undefined,
  named: (ids: string[]) => string
): string | undefined {
  const literal: string[] = [];
  const dynamic: string[] = [];
  for (const id of unsupportedFeatures(workflow, jobIds).environment) {
    const environment = workflow.jobs[id].environment;
    const name = String(
      typeof environment === 'object' ? environment.name : environment
    );
    if (selected === undefined) literal.push(id);
    else if (name.includes('${{')) dynamic.push(id);
    else if (name.toLowerCase() !== selected.toLowerCase()) literal.push(id);
  }
  if (literal.length === 0 && dynamic.length === 0) return undefined;
  if (selected === undefined) {
    return `environment: isn't applied in a local run (${named(literal)}): environment secrets and vars aren't loaded (load them with --environment <name>, or pass them with --secret/--var) and protection rules aren't applied`;
  }
  const jobs = [
    ...(literal.length > 0 ? [named(literal)] : []),
    ...(dynamic.length > 0
      ? [`${named(dynamic)} where environment: evaluates to another one`]
      : [])
  ].join(', and ');
  return `environment: only "${selected}" is loaded (--environment): other environments' secrets and vars aren't (${jobs}) and protection rules aren't applied`;
}

/** Paths that only exist on GitHub's Windows and macOS runners. */
const PLATFORM_PATH = /\b[A-Za-z]:\\|\/Users\/runner\b|\/Applications\//;

/** A step as a warning names it: its name, id, or position. */
function label(step: Step, index: number): string {
  const name = step.name ?? step.id;
  return name ? `"${name}"` : `steps[${index}]`;
}

/**
 * What a job written for Windows or macOS shells and paths will trip over
 * in a Linux container. Only meaningful in container mode: on a Windows
 * host, `cmd` does exist.
 */
export function platformWarnings(
  jobId: string,
  job: Job,
  runsOn: string[],
  workflowShell?: string
): string[] {
  const windows = runsOn.some((l) => /windows/i.test(l));
  const foreign = windows || runsOn.some((l) => /macos/i.test(l));
  const missing = new Map<string, string[]>();
  const pwsh: string[] = [];
  const noShell: string[] = [];
  const paths: string[] = [];

  (job.steps ?? []).forEach((step, index) => {
    if (!step.run) return;
    const name = label(step, index);
    const declared = step.shell ?? job.defaults?.run?.shell ?? workflowShell;
    // A custom shell is a command line: `cmd /C {0}`.
    const shell = String(declared ?? '')
      .trim()
      .split(/\s+/)[0];
    if (shell === 'cmd' || shell === 'powershell') {
      missing.set(shell, [...(missing.get(shell) ?? []), name]);
    } else if (shell === 'pwsh' && foreign) {
      pwsh.push(name);
    } else if (!shell && windows) {
      noShell.push(name);
    }
    if (foreign && PLATFORM_PATH.test(String(step.run))) paths.push(name);
  });

  const warnings: string[] = [];
  const add = (message: string, steps: string[]): void => {
    if (steps.length > 0) {
      warnings.push(`jobs.${jobId}: ${message}: ${steps.join(', ')}`);
    }
  };
  for (const [shell, steps] of missing) {
    add(
      `shell: ${shell} doesn't exist on Linux, so these steps will fail`,
      steps
    );
  }
  add('shell: pwsh works only if the image has PowerShell', pwsh);
  add(
    'GitHub runs run: steps without shell: with pwsh on Windows, but here they run with bash',
    noShell
  );
  add(
    "Windows and macOS paths (C:\\, /Users/runner, /Applications/) don't exist in a Linux container",
    paths
  );
  return warnings;
}
