import { defineConfig } from 'vitest/config';

// Candidate rules run in full. testNamePattern is not a per-project option
// in this Vitest version, so test:rules:unit applies A1-15-30P to
// original-30p on the command line. The original suite file is unchanged.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'candidate-rules',
          environment: 'node',
          globals: true,
          fileParallelism: false,
          include: [
            'firestore.rules.test.candidate-aware.ts',
            'firestore.rules.finder-notice.31ag.test.ts',
            'firestore.rules.ping-delete.test.ts',
            // Block, report, public-profile and push-registration rules.
            'firestore.rules.backend-contracts.test.ts',
            // Generated launch configuration: every installed-client allowance off.
            'firestore.rules.launch.test.ts',
            // Client-written handoff notices: fixed wording, real transition, both rules files.
            'firestore.rules.handoff-notices.test.ts',
            // S7 mixed-version (t674u): Oct 16 client writes vs the deployed ruleset snapshot and head.
            'firestore.rules.test.mixed-version-deployed.ts',
            // S7 interim (t680u): NONDEPLOYABLE legacy-hardened candidate proof.
            'firestore.rules.test.interim-legacy-hardened.ts',
            // S7 interim (t685u): expression-budget and document-access regression for that candidate.
            'firestore.rules.test.interim-expression-budget.ts',
            // S7 interim release artifact (t721u): source identity, selection config, carLocation parity.
            'firestore.rules.test.interim-release.ts',
            // Offline index-baseline guard; runs whenever firestore.indexes.json changes.
            'firestore.indexes.production-baseline.test.ts',
            // The data migration CLIs, against the emulator (no functions, so no triggers).
            'scripts/migrations.emulator.test.mjs',
          ],
        },
      },
      {
        test: {
          name: 'original-30p',
          environment: 'node',
          globals: true,
          fileParallelism: false,
          include: ['firestore.rules.test.original-suite.ts'],
        },
      },
    ],
  },
});
