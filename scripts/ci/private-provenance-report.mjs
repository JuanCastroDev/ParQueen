// Optional reporting only; this module cannot select a suite or admit an artifact.
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { repositoryLocation, requireOutsideRepository } from './founder-repository-location.mjs';

export function reportArguments(argv, root, probe = repositoryLocation) {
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
  requireOutsideRepository(probe(parent));
  mkdirSync(dir, { mode: 0o700 });
  return ['--reporter=default', '--reporter=json', `--outputFile=${path.join(dir, 'vitest.json')}`];
}
