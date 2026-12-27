#!/usr/bin/env node
'use strict';

/**
 * PQ447-03: moves private data left on users/{uid} by earlier versions to the
 * owner-only places, then removes it from the document other drivers can read.
 * Supersedes migrate-private-profile.js and utils/migration/*.
 *
 * Scans and reports by default; writes only with --apply. --verify exits 1 while
 * any account still has such a field. Safe to re-run; --after=<uid> resumes.
 * Prints field names and counts only, never values.
 *
 * Uses Application Default Credentials (see migrate-private-profile.js):
 *   $env:GCLOUD_PROJECT = "parkqueen-46475363-ccf36"
 *   node scripts/retire-private-root-fields.js [--apply | --verify] [--after=<uid>]
 */

const { createRequire } = require('node:module');
const path = require('node:path');
const { assertMigrationProject } = require('./migrationTarget');

const PAGE = 200;

async function main() {
  // Named to the SDK too: FIREBASE_CONFIG would otherwise choose the project.
  const projectId = assertMigrationProject();
  const apply = process.argv.includes('--apply');
  const verify = process.argv.includes('--verify');
  if (apply && verify) throw new Error('--apply and --verify are mutually exclusive');
  const functionsRequire = createRequire(path.resolve(__dirname, '../functions/index.js'));
  const { initializeApp } = functionsRequire('firebase-admin/app');
  const { getFirestore } = functionsRequire('firebase-admin/firestore');
  const { retirePrivateRootFields } = require('../functions/privateRootFields');
  initializeApp({ projectId });
  const db = getFirestore();

  const outcomes = {};
  const fields = {};
  let cursor = process.argv.find((arg) => arg.startsWith('--after='))?.slice('--after='.length) || null;
  for (;;) {
    const base = db.collection('users').orderBy('__name__').select().limit(PAGE);
    const page = await (cursor ? base.startAfter(cursor) : base).get();
    for (const user of page.docs) {
      const result = await retirePrivateRootFields(db, user.id, { apply });
      outcomes[result.outcome] = (outcomes[result.outcome] || 0) + 1;
      for (const field of result.fields) fields[field] = (fields[field] || 0) + 1;
    }
    if (page.size < PAGE) break;
    cursor = page.docs[page.docs.length - 1].id;
    console.log(`resume with --after=${cursor}`);
  }
  console.log(apply ? 'Applied' : 'Dry run (no writes)', outcomes, fields);
  if (verify && (outcomes['would-migrate'] || outcomes.skipped)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
