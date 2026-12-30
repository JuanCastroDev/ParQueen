#!/usr/bin/env node
// Regenerates functions-deploy-release.json from functions/index.js and the grouping below.
//   node scripts/ci/functions-deploy-release-manifest.mjs          check the committed file
//   node scripts/ci/functions-deploy-release-manifest.mjs --write  rewrite it (then review the diff)
// Needs functions/node_modules. It loads the source exactly as the runner's discovery does, under a
// demo project: nothing is deployed, read from production or called.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { specOf } from './functions-deploy-release.mjs';
import { PROJECT } from './functions-deploy-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const MANIFEST_PATH = join(here, 'functions-deploy-release.json');
export const MANIFEST_SCHEMA = 'parqueen-functions-release/v1';

// Order is the deployment order; R1 follows Operation B. R1-R5 are what version 1.0 needs. R6-R9
// redeploy functions whose own code did not change, so that production matches one commit.
// adminEraseAccount stays in the same stage as the adminUnsuspendUser that excludes it, never an earlier
// one. It refuses every call until OPERATOR_DELETION_FOUNDER_UID is in the deployed environment, and the
// guard refuses to run while it is (DISABLED_SETTINGS in functions-deploy-policy.mjs).
export const GROUPS = Object.freeze([
  ['R1', 'New callables', 'openConversation startRequest submitReport discoverPings'],
  ['R2', 'New record triggers', 'recordConversationEvents syncBlockAuthority syncPublicProfile screenClientReport screenClientChat'],
  ['R3', 'New push triggers', 'notifyNewMessage pushHandoffProgress pushHandoffNotice'],
  ['R4', 'Handoff chain', 'completeHandoffSuccess awardCrowns updateTrustOnFeedback cleanupAbandonedArrivedHandoffs'],
  ['R5', 'Changed functions', 'deleteAccount analyzeSign adminUpdateReport expireStaleWaitlistSignups initUserPrivateAccount notifyNearbyUsers processScheduledClaims adminSuspendUser adminUnsuspendUser adminEraseAccount'],
  ['R6', 'Alignment 1 of 4 (optional)', 'adminAddCleaningRule adminAddSegment adminAddSuspension adminArchiveSuspension adminBackfillStreetIntelligence adminDeleteSpot adminReadView adminReopenParseFailure adminResolveParseFailure adminSupersedeRule'],
  ['R7', 'Alignment 2 of 4 (optional)', 'adminUpdateSegmentStatus bootstrapAdmin reconcileLegacyAdminSingleton setStaffRole createSegmentFromSweepNYC checkHydrantDistance scheduleCleaningReminders moderateAvatarUpload'],
  ['R8', 'Alignment 3 of 4 (optional)', 'claimSpot cancelClaim prepareClaimIntent revokeClaimIntent finderCancelSpot claimUsername updateDisplayName deleteChat exchangePhoneAuthSession cleanupExpiredHolds'],
  ['R9', 'Alignment 4 of 4 (optional)', 'cleanupExpiredInterests cleanupExpiredSpotsHourly cleanAvatarOrphans incrementTotalSpotsPinged updateTrustOnSpotDelete joinWaitlist confirmWaitlist unsubscribeWaitlist generateEmailOTP verifyEmailOTP'],
]);
// Not in production according to the committed fleet baseline.
export const CREATED = Object.freeze(['openConversation', 'startRequest', 'submitReport', 'discoverPings', 'recordConversationEvents', 'syncBlockAuthority',
  'syncPublicProfile', 'screenClientReport', 'screenClientChat', 'notifyNewMessage', 'pushHandoffProgress', 'pushHandoffNotice', 'completeHandoffSuccess',
  'adminEraseAccount']);
// Functions whose stage also replaces their service account: it accepts exactly this one before it
// writes, and requires the declared one after.
export const REPLACED_ACCOUNTS = Object.freeze({ adminSuspendUser: 'parqueen-admin-write', adminUnsuspendUser: 'parqueen-admin-write' });
// Exported functions no release stage deploys: the two Operations, and one that no screen reaches.
export const EXCLUDED = Object.freeze(['sendMessage', 'generateSmartReplies', 'generateListingDescription']);

export function buildManifest(discovered) {
  const grouped = GROUPS.flatMap(([, , names]) => names.split(' '));
  const ids = discovered.map(d => d.id);
  const missing = ids.filter(id => !grouped.includes(id) && !EXCLUDED.includes(id));
  const unknown = grouped.filter(n => !ids.includes(n));
  if (missing.length || unknown.length || new Set(grouped).size !== grouped.length) {
    throw new Error(`release grouping does not match the source: ungrouped ${missing.join(',') || '-'}; unknown ${unknown.join(',') || '-'}`);
  }
  return { schema: MANIFEST_SCHEMA, stages: GROUPS.map(([id, title, names]) => ({ id, title,
    functions: names.split(' ').map(name => ({ ...specOf(discovered.find(d => d.id === name)), mode: CREATED.includes(name) ? 'create' : 'update',
      ...(REPLACED_ACCOUNTS[name] ? { replacesServiceAccount: `${REPLACED_ACCOUNTS[name]}@${PROJECT.id}.iam.gserviceaccount.com` } : {}) })) })) };
}
export const serialize = manifest => `${JSON.stringify(manifest, null, 1)}\n`;
export function discoverSource(functionsDir = join(here, '..', '..', 'functions')) {
  return JSON.parse(execFileSync(process.execPath, [join(here, 'functions-deploy-discover.cjs'), functionsDir],
    { cwd: functionsDir, encoding: 'utf8', maxBuffer: 1 << 24, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT } }));
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const text = serialize(buildManifest(discoverSource()));
  if (process.argv.includes('--write')) writeFileSync(MANIFEST_PATH, text);
  else if (!existsSync(MANIFEST_PATH) || readFileSync(MANIFEST_PATH, 'utf8').replace(/\r\n/g, '\n') !== text) {
    console.error('functions-deploy-release.json does not match the source'); process.exitCode = 1;
  }
}
