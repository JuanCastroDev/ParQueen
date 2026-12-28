'use strict';

const { randomUUID } = require('node:crypto');

// Test helper. The emulators deliver background trigger events one or two at a time, from one backlog shared by
// every test file, and earlier files can leave it far behind: discoverPings alone causes about 400 runs, and late in
// the suite a new event has waited 75 s. A test that then waits on a deployed trigger times out on other files' work.
// This writes a probe user and resolves once syncPublicProfile has handled it, so the test's own wait starts from
// there and keeps its own limit.
async function waitForTriggerBacklog(db, { timeoutMs = 240_000, intervalMs = 250 } = {}) {
  // Sorts before the `zz_` users that the backfill tests page through.
  const uid = `probe_${randomUUID()}`;
  const user = db.doc(`users/${uid}`);
  const profile = db.doc(`publicProfiles/${uid}`);
  const deadline = Date.now() + timeoutMs;
  await user.set({ fullName: 'Trigger probe' });
  try {
    while (!(await profile.get()).exists) {
      if (Date.now() > deadline) throw new Error(`syncPublicProfile did not handle the probe within ${timeoutMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  } finally {
    await user.delete();
  }
}

module.exports = { waitForTriggerBacklog };
