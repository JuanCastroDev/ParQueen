'use strict';

// WP-13 / BC-09. What an account deletion has actually done, so the client
// never has to guess whether data is already gone.
function deletionStatus(job) {
  const stepsDone = Object.entries(job?.steps || {})
    .filter(([, value]) => value === 'done')
    .map(([name]) => name)
    .sort();
  if (job?.state === 'completed') return { status: 'complete', stepsDone };
  return { status: stepsDone.length > 0 ? 'partial' : 'not_started', stepsDone };
}

module.exports = { deletionStatus };
