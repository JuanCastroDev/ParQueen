// Vitest configuration for the Functions deploy guard (the PR gate's DEPLOY GUARD step).
//
// The runner's end-to-end suites (*.e2e.mjs) build disposable repositories and spawn many Git
// processes. They run here only, not in the root suite: there their load starved unrelated tests
// that use the 5 s default timeout. The unit-level guard suites (*.test.mjs) run in both.
// A policy test (functions-deploy-policy.test.mjs) fails if a guard suite is missing from this list.
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export const DEPLOY_GUARD_SUITES = Object.freeze([
  'scripts/ci/deploy-surface-check.test.mjs',
  'scripts/ci/functions-deploy-policy.test.mjs',
  'scripts/ci/functions-deploy-artifact.test.mjs',
  'scripts/ci/functions-deploy-authority.test.mjs',
  'scripts/ci/functions-deploy-journal.test.mjs',
  'scripts/ci/functions-deploy-sign.test.mjs',
  'scripts/ci/functions-deploy-test-evidence.test.mjs',
  'scripts/ci/functions-deploy-live.test.mjs',
  'scripts/ci/functions-deploy-plans.test.mjs',
  'scripts/ci/functions-deploy-protected.test.mjs',
  'scripts/ci/functions-deploy-scenarios.test.mjs',
  'scripts/ci/functions-single-deploy.lifecycle.e2e.mjs',
  'scripts/ci/functions-single-deploy.transition.e2e.mjs',
  'scripts/ci/functions-single-deploy.provenance.e2e.mjs',
  'scripts/ci/functions-single-deploy.evidence.e2e.mjs',
  'scripts/ci/functions-single-deploy.authority.e2e.mjs',
  'scripts/ci/functions-single-deploy.scope.e2e.mjs',
  'scripts/ci/functions-single-deploy.recovery.e2e.mjs',
  'scripts/ci/functions-single-deploy.disposition.e2e.mjs',
  'scripts/ci/functions-single-deploy.release.e2e.mjs',
  'scripts/ci/functions-single-deploy.launch.e2e.mjs',
  'scripts/ci/functions-single-deploy.protected.e2e.mjs',
  'scripts/ci/functions-single-deploy.stage5-recovery.e2e.mjs',
  'scripts/ci/functions-single-deploy.stage5-freshness.e2e.mjs',
  'scripts/ci/functions-single-deploy.stage5-timing.e2e.mjs',
  'scripts/ci/functions-single-deploy.stage5-gate.e2e.mjs',
  'scripts/ci/functions-single-deploy.followup.e2e.mjs',
  'scripts/ci/functions-deploy-renewal.e2e.mjs',
  'scripts/ci/functions-deploy-renewal-recovery.e2e.mjs',
  'scripts/ci/functions-single-deploy.renewal.e2e.mjs',
  'scripts/ci/functions-single-deploy.rollout.e2e.mjs',
  'scripts/release-preflight/waitlist-deploy-guard.test.mjs',
]);

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: { environment: 'node', globals: true, include: [...DEPLOY_GUARD_SUITES], testTimeout: 120000, hookTimeout: 120000 },
});
