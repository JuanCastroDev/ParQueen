// The production launcher: starts the pinned Firebase CLI for one controlled run.
//
// It is the only code in the guard that can start a CLI against production, and it refuses to be
// built while PRODUCTION_EXECUTION_ENABLED is false. The runner asks for it only on the protected
// runner, after every other refusal. Its arguments, directory and environment are the ones the
// runner sealed for this attempt; it adds the path of the federated credential and of the CLI's debug
// log. On the protected runner the CLI's output goes to the private store: the workflow log is public.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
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
// With `record`, the output (its last megabyte) goes there and not to this process's log.
const OUTPUT_LIMIT = 1 << 20;
export function processRun(nodePath, script, args, { cwd, env, timeoutMs, record = null }) {
  return new Promise((done) => {
    let settled = false; let timedOut = false;
    let output = Buffer.alloc(0);
    const finish = (result) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      // A lost log never changes what is known about the exit.
      if (record) try { record(output.toString('utf8')); } catch { /* the outcome is read from production */ }
      done(result);
    };
    const sink = record ? 'pipe' : 'inherit';
    const child = spawn(nodePath, [script, ...args], { cwd, env, stdio: ['ignore', sink, sink], windowsHide: true, shell: false });
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => { output = Buffer.concat([output, chunk]).subarray(-OUTPUT_LIMIT); });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.once('error', e => finish({ code: null, signal: null, timedOut: false, error: String(e.code || 'spawn-error') }));
    child.once('close', (code, signal) => finish({ code, signal, timedOut, error: null }));
  });
}

// The pinned CLI needs two settings beside the credential. Its debug log goes beside the sealed workspace,
// where the predeploy hook refuses any file it does not know. The CLI's own permission forecast asks for a
// right this identity must not have, so it is off; Google still checks every request.
export const launchEnvironment = (env, { cwd, credentialsFile }) => ({ ...env, GOOGLE_APPLICATION_CREDENTIALS: credentialsFile,
  FIREBASE_DEBUG_PATH: join(dirname(cwd), 'cli-log', 'firebase-debug.log'), FIREBASE_SKIP_INFORMATIONAL_IAM: '1' });

export function productionLauncher({ toolchain, credentialsFile, record = null }) {
  if (!PRODUCTION_EXECUTION_ENABLED) fail('production-execution-disabled', PRODUCTION_EXECUTION_BLOCKERS.join('; '));
  if (!credentialsFile) fail('launcher-credentials', 'no federated credential');
  const script = join(toolchain.cliRoot, 'lib', 'bin', 'firebase.js');
  return async (args, { cwd, env, timeoutMs }) => {
    const problems = launchArgumentProblems(args);
    if (problems.length) fail('launcher-arguments', problems.join('; '));
    return processRun(toolchain.nodePath, script, args, { cwd, env: launchEnvironment(env, { cwd, credentialsFile }), timeoutMs, record });
  };
}
