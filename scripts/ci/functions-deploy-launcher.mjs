// The production launcher: starts the pinned Firebase CLI for one controlled run.
//
// It is the only code in the guard that can start a CLI against production, and it refuses to be
// built while PRODUCTION_EXECUTION_ENABLED is false. The runner asks for it only on the protected
// runner, after every other refusal. Its arguments, directory and environment are the ones the
// runner sealed for this attempt; it adds one variable, the path of the federated credential.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { PRODUCTION_EXECUTION_ENABLED, PRODUCTION_EXECUTION_BLOCKERS, SIMULATION_ONLY_ARG, PROJECT } from './functions-deploy-policy.mjs';

export class LauncherError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new LauncherError(code, detail); };

export function launchArgumentProblems(args) {
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) return ['arguments are not a list of strings'];
  const p = [];
  if (args[0] !== 'deploy' || args[1] !== '--project' || args[2] !== PROJECT.id || args[3] !== '--only') p.push('not a scoped deploy of the pinned project');
  if (!/^functions:[A-Za-z0-9]+(,functions:[A-Za-z0-9]+)*$/.test(args[4] || '')) p.push('the selector does not name functions only');
  const rest = args.slice(5);
  if (rest.includes(SIMULATION_ONLY_ARG)) p.push('a simulation argument');
  if (rest.some(a => !['--non-interactive', '--force'].includes(a))) p.push('an unreviewed option');
  return p;
}

// Runs `node <script> <args>` once and reports what is known about the exit. Nothing is retried.
export function processRun(nodePath, script, args, { cwd, env, timeoutMs }) {
  return new Promise((done) => {
    let settled = false; let timedOut = false;
    const finish = (result) => { if (!settled) { settled = true; clearTimeout(timer); done(result); } };
    const child = spawn(nodePath, [script, ...args], { cwd, env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, shell: false });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.once('error', e => finish({ code: null, signal: null, timedOut: false, error: String(e.code || 'spawn-error') }));
    child.once('close', (code, signal) => finish({ code, signal, timedOut, error: null }));
  });
}

export function productionLauncher({ toolchain, credentialsFile }) {
  if (!PRODUCTION_EXECUTION_ENABLED) fail('production-execution-disabled', PRODUCTION_EXECUTION_BLOCKERS.join('; '));
  if (!credentialsFile) fail('launcher-credentials', 'no federated credential');
  const script = join(toolchain.cliRoot, 'lib', 'bin', 'firebase.js');
  return async (args, { cwd, env, timeoutMs }) => {
    const problems = launchArgumentProblems(args);
    if (problems.length) fail('launcher-arguments', problems.join('; '));
    return processRun(toolchain.nodePath, script, args, { cwd, env: { ...env, GOOGLE_APPLICATION_CREDENTIALS: credentialsFile }, timeoutMs });
  };
}
