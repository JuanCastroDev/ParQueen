// Optional reporting only; this module cannot select a suite or admit an artifact.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

export function reportArguments(argv, root) {
  if (argv.length === 0) return [];
  if (argv.length !== 2 || argv[0] !== '--report-dir' || !path.isAbsolute(argv[1])) throw new Error('INVALID_REPORT_ARGUMENTS');
  const dir = path.resolve(argv[1]);
  if (existsSync(dir)) throw new Error('REPORT_DIRECTORY_EXISTS');
  const parent = realpathSync.native(path.dirname(dir));
  if (parent !== path.dirname(dir)) throw new Error('PHYSICAL_REPORT_PARENT_REQUIRED');
  const relative = path.relative(realpathSync.native(root), parent);
  if (relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
    throw new Error('REPORT_MUST_STAY_OUTSIDE_CHECKOUT');
  }
  if (spawnSync('git', ['rev-parse', '--git-dir'], { cwd: parent, windowsHide: true }).status === 0) {
    throw new Error('REPORT_MUST_STAY_OUTSIDE_REPOSITORIES');
  }
  mkdirSync(dir, { mode: 0o700 });
  return ['--reporter=default', '--reporter=json', `--outputFile=${path.join(dir, 'vitest.json')}`];
}
