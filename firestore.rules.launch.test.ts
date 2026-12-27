// The generated launch rules (firestore.launch.rules): every installed-client path is closed and the
// current client's reads and writes still work. scripts/release/launch-config.test.mjs keeps the file
// in step with firestore.rules.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection, doc, getDoc, getDocs, query, serverTimestamp, setDoc, Timestamp, where,
} from 'firebase/firestore';

const PROJECT_ID = 'demo-parkqueen-rules-test';
const ME = 'launch-me';
const OTHER = 'launch-other';
let env: RulesTestEnvironment;

const seed = (path: string, data: Record<string, unknown>) => env.withSecurityRulesDisabled(
  async (context) => { await setDoc(doc(context.firestore(), path), data); });
const as = (uid: string) => env.authenticatedContext(uid).firestore();
const spot = (finderId: string, overrides: Record<string, unknown> = {}) => ({
  finderId, status: 'available', type: 'free', pingMode: 'now',
  reportedAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 600_000), ...overrides,
});
const spots = (uid: string) => collection(as(uid), 'spots');

describe('launch rules: no installed-client allowance is left', () => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: PROJECT_ID, firestore: { rules: readFileSync('firestore.launch.rules', 'utf8') },
    });
  });
  beforeEach(async () => {
    await env.clearFirestore();
    for (const uid of [ME, OTHER]) await seed(`users/${uid}`, { username: uid, status: 'Active' });
    await seed('spots/open', spot(OTHER));
    await seed('spots/mine', spot(ME));
    await seed('spots/claimedByAnother', spot(OTHER, { status: 'interested', interestedUserId: 'third' }));
    await seed('chats/c', { id: 'c', participants: [ME, OTHER] });
  });
  afterAll(() => env.cleanup());

  it('refuses another driver\'s root record, listing open or claimed Pings, and reading a claimed one', async () => {
    await assertFails(getDoc(doc(as(ME), `users/${OTHER}`)));
    await assertFails(getDocs(query(spots(ME), where('status', '==', 'available'))));
    await assertFails(getDocs(query(spots(ME), where('status', 'in', ['available', 'interested']))));
    await assertFails(getDoc(doc(as(ME), 'spots/claimedByAnother')));
  });

  it('refuses a client-written report and a client-created chat', async () => {
    await assertFails(setDoc(doc(as(ME), 'reports/direct'), {
      reporterId: ME, reportedUserId: OTHER, type: 'behavior', reason: 'Spam',
      status: 'pending', conversationId: 'c', createdAt: Timestamp.now(),
    }));
    const pair = [ME, OTHER].sort().join('_');
    await assertFails(setDoc(doc(as(ME), `chats/${pair}`), { id: pair, participants: [ME, OTHER] }));
  });

  it('keeps what the current client does', async () => {
    await assertSucceeds(getDoc(doc(as(ME), `users/${ME}`)));
    await assertSucceeds(getDoc(doc(as(ME), `publicProfiles/${OTHER}`)));
    await assertSucceeds(getDoc(doc(as(ME), 'spots/open')));
    await assertSucceeds(getDoc(doc(as(ME), 'chats/c')));
    await assertSucceeds(getDocs(query(spots(ME), where('finderId', '==', ME), where('status', 'in', ['available', 'interested']))));
    await assertSucceeds(getDocs(query(spots(ME), where('interestedUserId', '==', ME), where('status', '==', 'interested'))));
    await assertSucceeds(setDoc(doc(as(ME), `users/${ME}/private/social`), { blockedUsers: [OTHER] }));
    await assertSucceeds(setDoc(doc(as(ME), `users/${ME}/devices/install-0001`),
      { token: 't', paused: false, platform: 'android', lang: 'en', updatedAt: serverTimestamp() }));
  });

  it('lets anyone read the minimum app version and nobody write it', async () => {
    await seed('appConfig/client', { minAndroidBuild: 2 });
    await assertSucceeds(getDoc(doc(env.unauthenticatedContext().firestore(), 'appConfig/client')));
    await assertFails(setDoc(doc(as(ME), 'appConfig/client'), { minAndroidBuild: 0 }));
    await assertFails(getDocs(collection(as(ME), 'appConfig')));
  });
});

// The transition rules give the same answer for the version document.
it('the launch file is not the transition file', () => {
  expect(readFileSync('firestore.launch.rules', 'utf8')).not.toBe(readFileSync('firestore.rules', 'utf8'));
});
