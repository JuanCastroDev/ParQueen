#!/usr/bin/env node
'use strict';

/**
 * Creates publicProfiles/{uid} for accounts that existed before the
 * syncPublicProfile trigger. Run once, after that trigger is deployed.
 * Scans and reports by default; writes only with --apply. Safe to re-run;
 * --after=<uid> resumes from the last completed page.
 *
 * Uses Application Default Credentials (see migrate-private-profile.js):
 *   $env:GCLOUD_PROJECT = "parkqueen-46475363-ccf36"
 *   node scripts/backfill-public-profiles.js [--apply]
 */

const { createRequire } = require('node:module');
const path = require('node:path');
const { assertMigrationProject } = require('./migrationTarget');

const PAGE = 200;

async function main() {
  // Named to the SDK too: FIREBASE_CONFIG would otherwise choose the project.
  const projectId = assertMigrationProject();
  const apply = process.argv.includes('--apply');
  const functionsRequire = createRequire(path.resolve(__dirname, '../functions/index.js'));
  const { initializeApp } = functionsRequire('firebase-admin/app');
  const { getFirestore } = functionsRequire('firebase-admin/firestore');
  const { syncPublicProfile } = require('../functions/publicProfile');
  initializeApp({ projectId });
  const db = getFirestore();

  const counts = {};
  let cursor = process.argv.find((arg) => arg.startsWith('--after='))?.slice('--after='.length) || null;
  for (;;) {
    const base = db.collection('users').orderBy('__name__').select().limit(PAGE);
    const page = await (cursor ? base.startAfter(cursor) : base).get();
    for (const user of page.docs) {
      const { outcome } = await syncPublicProfile(db, user.id, { dryRun: !apply });
      counts[outcome] = (counts[outcome] || 0) + 1;
    }
    if (page.size < PAGE) break;
    cursor = page.docs[page.docs.length - 1].id;
    console.log(`resume with --after=${cursor}`);
  }
  console.log(apply ? 'Applied' : 'Dry run (no writes)', counts);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
