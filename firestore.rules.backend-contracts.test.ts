import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection, deleteDoc, doc, getDoc, getDocs, query, setDoc, Timestamp, updateDoc, where,
} from 'firebase/firestore';

const PROJECT_ID = 'demo-parkqueen-rules-test';
const ME = 'contract-me';
const BLOCKER = 'contract-blocker';
const NEUTRAL = 'contract-neutral';
let env: RulesTestEnvironment;

const RULES = readFileSync('firestore.rules', 'utf8');

async function seed(path: string, data: Record<string, unknown>) {
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), path), data);
  });
}

const as = (uid: string) => env.authenticatedContext(uid).firestore();

const spot = (finderId: string, overrides: Record<string, unknown> = {}) => ({
  finderId, status: 'available', type: 'free', pingMode: 'now',
  reportedAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 600_000),
  ...overrides,
});

const legacyReport = () => ({
  reporterId: ME, reportedUserId: NEUTRAL, type: 'behavior', reason: 'Spam',
  status: 'pending', conversationId: 'c', createdAt: Timestamp.now(),
});

async function start(rules: string) {
  env = await initializeTestEnvironment({ projectId: PROJECT_ID, firestore: { rules } });
}

async function seedPeople() {
  await env.clearFirestore();
  for (const uid of [ME, BLOCKER, NEUTRAL]) {
    await seed(`users/${uid}`, { username: uid, status: 'Active' });
  }
  await seed(`users/${BLOCKER}/private/social`, { blockedUsers: [ME] });
}

describe('backend contract rules: step 1 (deployed before new clients)', () => {
  beforeAll(() => start(RULES));
  beforeEach(seedPeople);
  afterAll(() => env.cleanup());

  it('refuses a blocked pair a direct read of an open Ping, in both directions', async () => {
    await seed('spots/theirs', spot(BLOCKER));
    await seed('spots/mine', spot(ME));
    await seed('spots/other', spot(NEUTRAL));
    await assertFails(getDoc(doc(as(ME), 'spots/theirs')));
    await assertFails(getDoc(doc(as(BLOCKER), 'spots/mine')));
    await assertSucceeds(getDoc(doc(as(ME), 'spots/other')));
    await assertSucceeds(getDoc(doc(as(ME), 'spots/mine')));
  });

  it('keeps an existing claim readable after a block, and keeps the live feed query', async () => {
    await seed('spots/claimed', spot(BLOCKER, { status: 'interested', interestedUserId: ME }));
    await assertSucceeds(getDoc(doc(as(ME), 'spots/claimed')));
    await assertSucceeds(getDocs(query(collection(as(ME), 'spots'), where('status', '==', 'available'))));
  });

  it('lets only the owner read restrictions and nobody write them', async () => {
    await seed(`users/${ME}/private/restrictions`, { hiddenUserIds: [BLOCKER] });
    await assertSucceeds(getDoc(doc(as(ME), `users/${ME}/private/restrictions`)));
    await assertFails(getDoc(doc(as(BLOCKER), `users/${ME}/private/restrictions`)));
    await assertFails(setDoc(doc(as(ME), `users/${ME}/private/restrictions`), { hiddenUserIds: [] }));
    await assertFails(deleteDoc(doc(as(ME), `users/${ME}/private/restrictions`)));
  });

  it('serves a public profile to another driver, never to a blocked one, and lets nobody write it', async () => {
    for (const uid of [ME, BLOCKER, NEUTRAL]) await seed(`publicProfiles/${uid}`, { displayName: uid });
    await assertSucceeds(getDoc(doc(as(ME), `publicProfiles/${NEUTRAL}`)));
    await assertFails(getDoc(doc(as(ME), `publicProfiles/${BLOCKER}`)));
    await assertSucceeds(getDoc(doc(as(BLOCKER), `publicProfiles/${ME}`)));
    await assertFails(getDocs(collection(as(ME), 'publicProfiles')));
    await assertFails(setDoc(doc(as(ME), `publicProfiles/${ME}`), { displayName: 'x' }));
    await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(), `publicProfiles/${NEUTRAL}`)));
  });

  it('keeps the peer profile read installed clients use, except against a blocker', async () => {
    await assertSucceeds(getDoc(doc(as(ME), `users/${NEUTRAL}`)));
    await assertFails(getDoc(doc(as(ME), `users/${BLOCKER}`)));
    await assertSucceeds(getDoc(doc(as(BLOCKER), `users/${ME}`)));
  });

  it('keeps sealed evidence and server reports unreadable and unwritable', async () => {
    await seed('reportEvidence/r', { reporterId: ME, messages: [] });
    await seed('reports/r', { reporterId: ME });
    for (const path of ['reportEvidence/r', 'reports/r']) {
      await assertFails(getDoc(doc(as(ME), path)));
      await assertFails(updateDoc(doc(as(ME), path), { reporterId: NEUTRAL }));
      await assertFails(deleteDoc(doc(as(ME), path)));
    }
    await assertFails(setDoc(doc(as(ME), 'reportEvidence/forged'), { reporterId: ME }));
  });

  it('still accepts the report an installed client writes directly', async () => {
    await assertSucceeds(setDoc(doc(as(ME), 'reports/legacy'), legacyReport()));
  });

  it('does not let a participant clear restrictedAt', async () => {
    await seed('chats/c', { id: 'c', participants: [ME, BLOCKER], restrictedAt: Timestamp.now() });
    await assertFails(updateDoc(doc(as(ME), 'chats/c'), { restrictedAt: null }));
  });
});

// STEP 2 is the same file with the legacy switches off.
const withSwitchOff = (name: string) => {
  const on = new RegExp(`(function ${name}\\(\\) \\{\\s*return )true;`);
  if (!on.test(RULES)) throw new Error(`${name} is not a step-1 switch`);
  return RULES.replace(on, '$1false;');
};

describe('backend contract rules: step 2 (after old clients are retired)', () => {
  beforeAll(() => start(withSwitchOff('legacyClientReportCreateAllowed')
    .replace(/(function legacyPeerUserReadAllowed\(\) \{\s*return )true;/, '$1false;')));
  beforeEach(seedPeople);
  afterAll(() => env.cleanup());

  it('closes the peer users read and keeps the owner read', async () => {
    await assertFails(getDoc(doc(as(ME), `users/${NEUTRAL}`)));
    await assertSucceeds(getDoc(doc(as(ME), `users/${ME}`)));
  });

  it('refuses a direct client report', async () => {
    await assertFails(setDoc(doc(as(ME), 'reports/legacy'), legacyReport()));
  });
});
