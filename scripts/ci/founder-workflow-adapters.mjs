// Fixed production command/public-verification contracts, testable without
// genuine private inputs. No injectable production binaries or CLI overrides.
import path from 'node:path';
import { cleanEnvironment, clearSigningEnvironment, inside, physical } from './founder-workflow-core.mjs';
import { REQUIRED_TESTS, RUNNER_PATH, SIGNING_KEY_ENV, SUITE_PATH, verifyFounderEvidence } from './provenance-evidence.mjs';

function requireValue(value, reason) { if (!value) throw new Error(reason); }
export function executionCommand(kind, inputs, dir, options = {}) {
  const env = cleanEnvironment();
  if (kind === 'validate') {
    env.PARQUEEN_PROVENANCE_SUCCESSOR = inputs.artifact;
    return { cwd: inputs.candidate, env,
      args: [physical(path.join(inputs.candidate, RUNNER_PATH)), '--report-dir', path.join(dir, 'report')] };
  }
  requireValue(kind === 'sign', 'UNKNOWN_EXECUTION_PHASE');
  const key = physical(options.key);
  for (const root of [inputs.trusted, inputs.candidate, path.dirname(dir)]) {
    requireValue(!inside(root, key), 'KEY_MUST_STAY_OUTSIDE_CHECKOUTS_AND_SESSION');
  }
  env[SIGNING_KEY_ENV] = key;
  return { cwd: inputs.trusted, env,
    args: [physical(path.join(inputs.trusted, 'scripts/ci/provenance-evidence.mjs')), 'sign',
      '--head', inputs.head, '--base', inputs.base, '--out', path.join(dir, 'signed.json'), '--key-id', inputs.keyId,
      '--executed-at', options.receipt.completedAt,
      ...Object.entries(REQUIRED_TESTS).flatMap(([field, value]) => [field === 'exitCode' ? '--exit-code' : `--${field}`, String(value)]),
    ] };
}

export function verifyExecutionEvidence(inputs, bytes, receipt, anchor, now = Date.now()) {
  clearSigningEnvironment();
  const verdict = verifyFounderEvidence(bytes.toString('utf8'), {
    head: inputs.head, base: inputs.base, tree: inputs.tree, criticalPaths: inputs.criticalPaths,
    runnerSha256: inputs.hashes[`candidate:${RUNNER_PATH}`], suiteSha256: inputs.hashes[`candidate:${SUITE_PATH}`],
    trustAnchor: anchor, now,
  });
  requireValue(verdict.ok, 'PUBLIC_VERIFICATION_REJECTED');
  const signed = JSON.parse(bytes.toString('utf8'));
  requireValue(signed.keyId === inputs.keyId && signed.payload.executedAt === receipt.completedAt, 'RECEIPT_BINDING_FAILED');
  return verdict;
}
