#!/usr/bin/env node
'use strict';

/**
 * PQ447-05: applies blocks made before syncBlockAuthority was deployed. Writes
 * both drivers' private/restrictions and closes the pair's conversations. Run
 * once, after that trigger is deployed (and after
 * retire-private-root-fields.js, which moves root block lists into place).
 * Scans and reports by default; writes only with --apply. Safe to re-run;
 * --after=<uid> resumes from the last completed page.
 *
 * Uses Application Default Credentials (see migrate-private-profile.js):
 *   $env:GCLOUD_PROJECT = "parkqueen-46475363-ccf36"
 *   node scripts/backfill-block-restrictions.js [--apply] [--after=<uid>]
 */

const { createRequire } = require('node:module');
const path = require('node:path');
const { assertMigrationProject } = require('./migrationTarget');

async function main() {
  // Named to the SDK too: FIREBASE_CONFIG would otherwise choose the project.
  const projectId = assertMigrationProject();
  const apply = process.argv.includes('--apply');
  const after = process.argv.find((arg) => arg.startsWith('--after='))?.slice('--after='.length) || null;
  const functionsRequire = createRequire(path.resolve(__dirname, '../functions/index.js'));
  const { initializeApp } = functionsRequire('firebase-admin/app');
  const { getFirestore } = functionsRequire('firebase-admin/firestore');
  const { backfillBlockRestrictions } = require('../functions/blockAuthority');
  initializeApp({ projectId });

  const counts = await backfillBlockRestrictions(getFirestore(), {
    apply, after, onPage: (cursor) => console.log(`resume with --after=${cursor}`),
  });
  console.log(apply ? 'Applied' : 'Dry run (no writes)', counts);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
