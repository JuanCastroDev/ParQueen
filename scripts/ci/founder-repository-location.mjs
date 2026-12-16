// One conservative location contract for controller and private reporting.
import { spawnSync } from 'node:child_process';

export const OUTSIDE = 'OUTSIDE_REPOSITORY';
export const INSIDE = 'INSIDE_REPOSITORY';
export const INDETERMINATE = 'INDETERMINATE';
const NOT_REPOSITORY = 'fatal: not a git repository (or any of the parent directories): .git';

export function classifyRepositoryLocation(result) {
  if (result?.error || result?.signal || !Number.isInteger(result?.status)) return INDETERMINATE;
  if (result.status === 0 && typeof result.stdout === 'string' && result.stdout.trim()) return INSIDE;
  if (result.status === 128 && result.stdout === '' && typeof result.stderr === 'string'
    && result.stderr.trim() === NOT_REPOSITORY) return OUTSIDE;
  return INDETERMINATE;
}

export function repositoryLocation(directory) {
  // Repository/discovery/config overrides cannot redefine the directory probe.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_/i.test(key) && !/^PARQUEEN.*SIGNING.*KEY/i.test(key)));
  return classifyRepositoryLocation(spawnSync('git', ['rev-parse', '--git-dir'], {
    cwd: directory, encoding: 'utf8', windowsHide: true,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', LANG: 'C' },
  }));
}

export function requireOutsideRepository(location) {
  if (location === INSIDE) throw new Error('OUTPUT_MUST_BE_OUTSIDE_REPOSITORIES');
  if (location !== OUTSIDE) throw new Error('REPOSITORY_LOCATION_INDETERMINATE');
}
