// PR447: the functions this release adds. Pins each one's trigger contract and
// runtime identity, and that nothing is exported without a reviewed or proposed
// fleet entry. Read from the deployed-shape metadata, not from source text.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { readFileSync } from 'fs';

const require = createRequire(import.meta.url);
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo', storageBucket: 'demo.appspot.com' });
process.env.GCLOUD_PROJECT = 'demo';
const exported = require('./index.js');

const json = (relative) => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
const fleet = json('../scripts/ci/functions-deploy-fleet.json');
const proposed = json('../docs/release/PR447-fleet-additions.json');

const account = (name) => `parqueen-${name}@parkqueen-46475363-ccf36.iam.gserviceaccount.com`;
const callable = (identity) => ({ kind: 'callable', identity });
const event = (type, document, retry, identity) => ({ kind: type, document, retry, identity });

const NEW_FUNCTIONS = {
  discoverPings: callable('user'),
  openConversation: callable('user'),
  startRequest: callable('user'),
  submitReport: callable('user'),
  recordConversationEvents: event('written', 'spots/{spotId}', true, 'system-events'),
  syncBlockAuthority: event('written', 'users/{userId}/private/social', true, 'system-events'),
  syncPublicProfile: event('written', 'users/{userId}', true, 'system-events'),
  screenClientReport: event('created', 'reports/{reportId}', true, 'system-events'),
  notifyNewMessage: event('created', 'chats/{chatId}/messages/{messageId}', true, 'messaging'),
  pushHandoffProgress: event('updated', 'spots/{spotId}', true, 'messaging'),
  pushHandoffNotice: event('created', 'spotNotifications/{notificationId}', true, 'messaging'),
};

// On main before this release and absent from the reviewed fleet: its own
// founder release (scripts/ci/parqueen-handoff-release.json) covers it.
const PRE_EXISTING_UNLISTED = ['completeHandoffSuccess'];

const functionNames = Object.keys(exported).filter((name) => exported[name]?.__endpoint);
const lastSegment = (resource) => resource.split('/').pop();

describe('PR447 new functions: trigger contracts and identities', () => {
  it.each(Object.entries(NEW_FUNCTIONS))('%s', (name, contract) => {
    const endpoint = exported[name].__endpoint;
    expect(endpoint.serviceAccountEmail).toBe(account(contract.identity));
    if (contract.kind === 'callable') {
      expect(endpoint.callableTrigger).toBeDefined();
      expect(endpoint.maxInstances).toBe(10);
      return;
    }
    expect(endpoint.eventTrigger.eventType).toBe(`google.cloud.firestore.document.v1.${contract.kind}`);
    expect(endpoint.eventTrigger.eventFilterPathPatterns.document).toBe(contract.document);
    expect(endpoint.eventTrigger.retry).toBe(contract.retry);
  });

  it('uses only identities that an already reviewed function of the same kind uses', () => {
    const reviewed = new Set(fleet.cloudFunctions.map(lastSegment));
    const kind = (endpoint) => (endpoint.callableTrigger ? 'callable' : endpoint.eventTrigger ? 'event' : 'other');
    const running = new Set(functionNames.filter((n) => reviewed.has(n))
      .map((n) => `${exported[n].__endpoint.serviceAccountEmail} ${kind(exported[n].__endpoint)}`));
    for (const name of Object.keys(NEW_FUNCTIONS)) {
      const endpoint = exported[name].__endpoint;
      expect(running, name).toContain(`${endpoint.serviceAccountEmail} ${kind(endpoint)}`);
    }
  });
});

describe('PR447 new functions: fleet entries', () => {
  it('accounts for every exported function exactly once', () => {
    const listed = [...fleet.cloudFunctions, ...proposed.cloudFunctions].map(lastSegment);
    expect([...listed, ...PRE_EXISTING_UNLISTED].sort()).toEqual([...functionNames].sort());
  });

  it('proposes a function and a Cloud Run service for each new function', () => {
    const base = 'projects/parkqueen-46475363-ccf36/locations/us-central1';
    const names = Object.keys(NEW_FUNCTIONS).sort();
    expect(proposed.cloudFunctions).toEqual(names.map((n) => `${base}/functions/${n}`));
    expect(proposed.cloudRunServices).toEqual(names.map((n) => `${base}/services/${n.toLowerCase()}`).sort());
  });
});
