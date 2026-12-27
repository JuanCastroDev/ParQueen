'use strict';

// Which project a data migration CLI may run against: the production project, or
// a demo- project that can only be the emulator's.
const PRODUCTION_PROJECT_ID = 'parkqueen-46475363-ccf36';

function assertMigrationProject(env = process.env) {
  const project = env.GCLOUD_PROJECT;
  if (project === PRODUCTION_PROJECT_ID) return project;
  if (project?.startsWith('demo-') && /^(127\.0\.0\.1|localhost):\d+$/.test(env.FIRESTORE_EMULATOR_HOST || '')) return project;
  throw new Error(`Set GCLOUD_PROJECT to ${PRODUCTION_PROJECT_ID}`);
}

module.exports = { assertMigrationProject, PRODUCTION_PROJECT_ID };
