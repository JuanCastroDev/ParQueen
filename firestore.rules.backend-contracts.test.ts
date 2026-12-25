import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection, deleteDoc, doc, getDoc, getDocs, query, serverTimestamp, setDoc, Timestamp, updateDoc, where,
} from 'firebase/firestore';

import { createRequire } from 'node:module';

const { PEER_BLOCKING_FIELDS } = createRequire(import.meta.url)('./functions/privateRootFields.js') as { PEER_BLOCKING_FIELDS: string[] };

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

  it('lets only the owner register, pause and remove a push installation', async () => {
    const path = `users/${ME}/devices/device_0001`;
    const device = { token: 't', paused: false, platform: 'ios', lang: 'es', updatedAt: serverTimestamp() };
    await assertSucceeds(setDoc(doc(as(ME), path), device));
    await assertSucceeds(setDoc(doc(as(ME), path), { ...device, paused: true }));
    await assertFails(getDoc(doc(as(NEUTRAL), path)));
    await assertFails(setDoc(doc(as(NEUTRAL), path), device));
    await assertFails(setDoc(doc(as(ME), path), { ...device, extra: 1 }));
    await assertFails(setDoc(doc(as(ME), path), { ...device, platform: 'x' }));
    await assertSucceeds(deleteDoc(doc(as(ME), path)));
  });

  it('accepts known push categories and keeps the installed preference write', async () => {
    const path = `users/${ME}/private/preferences`;
    await assertSucceeds(setDoc(doc(as(ME), path), { fcmToken: 't', lang: 'en' }));
    await assertSucceeds(setDoc(doc(as(ME), path), { pushCategories: { messages: false } }));
    await assertFails(setDoc(doc(as(ME), path), { pushCategories: { other: true } }));
    await assertFails(setDoc(doc(as(ME), path), { pushCategories: { nearby: 'yes' } }));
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
    await seed('chats/c', { id: 'c', participants: [ME, NEUTRAL] });
    await assertSucceeds(setDoc(doc(as(ME), 'reports/legacy'), legacyReport()));
  });

  it('PQ447-04: refuses a direct report about an arbitrary target or a conversation not shared with them', async () => {
    await seed('chats/c', { id: 'c', participants: [ME, NEUTRAL] });
    await seed('chats/others', { id: 'others', participants: [NEUTRAL, BLOCKER] });
    await seed('chats/elsewhere', { id: 'elsewhere', participants: [ME, BLOCKER] });
    const file = (id: string, extra: Record<string, unknown>) =>
      setDoc(doc(as(ME), `reports/${id}`), { ...legacyReport(), ...extra });
    await assertFails(file('nobody', { reportedUserId: 'no-such-driver' }));
    await assertFails(file('stranger', { reportedUserId: BLOCKER }));
    await assertFails(file('missing', { conversationId: 'gone' }));
    await assertFails(file('not-mine', { conversationId: 'others' }));
    await assertFails(file('wrong-pair', { conversationId: 'elsewhere' }));
    await assertFails(file('path', { conversationId: 'c/messages/m' }));
    const { conversationId, ...without } = legacyReport();
    await assertFails(setDoc(doc(as(ME), 'reports/none'), without));
    await assertFails(file('spoofed', { source: 'client_unverified' }));
    await assertFails(file('hashed', { requestHash: 'x' }));
  });

  it('PQ447-04: accepts a per-Ping conversation either driver has removed from their list', async () => {
    await seed('chats/c', { id: 'c', kind: 'ping', participants: [NEUTRAL], members: [ME, NEUTRAL] });
    await assertSucceeds(setDoc(doc(as(ME), 'reports/legacy'), legacyReport()));
  });

  it('PQ447-04: refuses direct reports while the server has throttled the reporter', async () => {
    await seed('chats/c', { id: 'c', participants: [ME, NEUTRAL] });
    await seed(`legacyReportThrottle/${ME}`, { blockedUntil: Timestamp.fromMillis(Date.now() + 600_000) });
    await assertFails(setDoc(doc(as(ME), 'reports/legacy'), legacyReport()));
    await assertFails(deleteDoc(doc(as(ME), `legacyReportThrottle/${ME}`)));
    await assertFails(setDoc(doc(as(ME), `legacyReportThrottle/${ME}`), { blockedUntil: Timestamp.fromMillis(0) }));
    await seed(`legacyReportThrottle/${ME}`, { blockedUntil: Timestamp.fromMillis(0) });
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
    await seed('chats/c', { id: 'c', participants: [ME, NEUTRAL] });
    await assertFails(setDoc(doc(as(ME), 'reports/legacy'), legacyReport()));
  });
});

// The exact write an installed client (main 0aebfef, utils/chatShell.ts) makes; the current client's legacy
// fallback is the same shape.
const chatShell = (other: string, title = 'Spot pinged by someone') => {
  const id = [ME, other].sort().join('_');
  return { id, participants: [ME, other], relatedSpotTitle: title };
};
const createShell = (other: string, title?: string) => {
  const shell = chatShell(other, title);
  return setDoc(doc(as(ME), `chats/${shell.id}`), shell);
};
const openFeed = () => query(collection(as(ME), 'spots'), where('status', 'in', ['available', 'interested']));
const participantClaimed = (field: 'finderId' | 'interestedUserId') => query(
  collection(as(ME), 'spots'), where(field, '==', ME), where('status', '==', 'interested'));

describe('PR447 corrections: step 1', () => {
  beforeAll(() => start(RULES));
  beforeEach(seedPeople);
  afterAll(() => env.cleanup());

  it('PQ447-01: keeps the pair chat create installed clients use, with a bounded title', async () => {
    await assertSucceeds(createShell(NEUTRAL));
    await env.clearFirestore();
    await seedPeople();
    await assertFails(createShell(NEUTRAL, 'x'.repeat(201)));
  });

  it('PQ447-07: refuses a pair chat with a missing, deleting, suspended or access-blocked recipient', async () => {
    await assertFails(createShell('contract-nobody'));
    await seed(`accountLifecycle/${NEUTRAL}`, { decision: 'delete' });
    await assertFails(createShell(NEUTRAL));
    await env.clearFirestore();
    await seedPeople();
    await seed(`users/${NEUTRAL}`, { username: NEUTRAL, status: 'Suspended' });
    await assertFails(createShell(NEUTRAL));
    await seed(`users/${NEUTRAL}`, { username: NEUTRAL, productAccessBlocked: true });
    await assertFails(createShell(NEUTRAL));
  });

  it('PQ447-02: what a blocked driver can and cannot still read about the other driver\'s Pings', async () => {
    const identity = { finderName: 'Blocker', finderVehicleColor: 'Red', address: '1 Main St', lat: 40.7, lng: -74 };
    await seed('spots/theirOpen', spot(BLOCKER, identity));
    await seed('spots/theyClaim', spot(NEUTRAL, { status: 'interested', interestedUserId: BLOCKER, interestedUserName: 'Blocker' }));
    // Direct reads: refused, for the finder and for the claimer.
    await assertFails(getDoc(doc(as(ME), 'spots/theirOpen')));
    await assertFails(getDoc(doc(as(ME), 'spots/theyClaim')));
    await assertSucceeds(getDoc(doc(as(NEUTRAL), 'spots/theyClaim')));
    // KNOWN LIMIT: the feed query installed clients run still returns both documents, with every field.
    const listed = await assertSucceeds(getDocs(openFeed()));
    const byId = Object.fromEntries(listed.docs.map(d => [d.id, d.data()]));
    expect(byId.theirOpen).toMatchObject({ finderId: BLOCKER, ...identity });
    expect(byId.theyClaim).toMatchObject({ interestedUserId: BLOCKER, interestedUserName: 'Blocker' });
  });

  it('PQ447-02: serves the current client\'s discovery queries', async () => {
    await seed('spots/open', spot(NEUTRAL));
    await seed('spots/mineClaimed', spot(ME, { status: 'interested', interestedUserId: NEUTRAL }));
    await seed('spots/iClaim', spot(NEUTRAL, { status: 'interested', interestedUserId: ME }));
    await assertSucceeds(getDocs(query(collection(as(ME), 'spots'), where('status', '==', 'available'))));
    await assertSucceeds(getDocs(participantClaimed('finderId')));
    await assertSucceeds(getDocs(participantClaimed('interestedUserId')));
  });

  it('PQ447-03: refuses a peer read while the root document still holds any private field', async () => {
    for (const field of [...PEER_BLOCKING_FIELDS, 'suspendedBy', 'suspensionReason']) {
      await seed(`users/${NEUTRAL}`, { username: NEUTRAL, [field]: 'private value' });
      await assertFails(getDoc(doc(as(ME), `users/${NEUTRAL}`)));
      await assertSucceeds(getDoc(doc(as(NEUTRAL), `users/${NEUTRAL}`)));
    }
    // A suspension that was lifted leaves null fields behind; those are not private.
    await seed(`users/${NEUTRAL}`, { username: NEUTRAL, suspendedBy: null, suspensionReason: null, crowns: 3, emailVerified: true });
    await assertSucceeds(getDoc(doc(as(ME), `users/${NEUTRAL}`)));
    await assertSucceeds(getDoc(doc(as(ME), 'users/contract-nobody')));
  });
});

describe('PR447 corrections: how far a claimer can move their own hold', () => {
  beforeAll(() => start(RULES));
  beforeEach(seedPeople);
  afterAll(() => env.cleanup());

  const minutes = (n: number) => Timestamp.fromMillis(Date.now() + n * 60_000);
  const scheduled = (releaseInMinutes: number) => spot(NEUTRAL, {
    status: 'interested', interestedUserId: ME, claimState: 'committed',
    expiresAt: minutes(180), interestExpiresAt: minutes(180), claimAutoReleaseAt: minutes(releaseInMinutes),
  });
  // The write installed and current clients make when a scheduled claim starts heading.
  const heading = (deadline: Timestamp | null, extra: Record<string, unknown> = {}) => updateDoc(doc(as(ME), 'spots/hold'), {
    claimState: 'heading', ownerLeavingNow: null, ownerLeavingNowAt: null, etaMinutes: 10,
    interestExpiresAt: deadline, claimReminderAt: null, claimReminderSentAt: null, claimAutoReleaseAt: null, ...extra,
  });

  it('allows the drive window installed clients write, with a fast device clock', async () => {
    await seed('spots/hold', scheduled(90));
    await assertSucceeds(heading(minutes(24)));
  });

  it('allows the current client to keep a promised hold longer than the drive window', async () => {
    const promised = minutes(90);
    await seed('spots/hold', { ...scheduled(90), claimAutoReleaseAt: promised });
    await assertSucceeds(heading(promised));
  });

  it('refuses a deadline past both the drive window and the promise, or none at all', async () => {
    await seed('spots/hold', scheduled(40));
    await assertFails(heading(minutes(60)));
    await assertFails(heading(minutes(179)));
    await assertFails(heading(null));
  });

  it('refuses a raised auto-release, and a second move of the deadline once heading', async () => {
    await seed('spots/hold', scheduled(40));
    await assertFails(heading(minutes(15), { claimAutoReleaseAt: minutes(170) }));
    await assertSucceeds(heading(minutes(15)));
    await assertFails(heading(minutes(20)));
  });
});

describe('PR447 corrections: step 2 (after old clients are retired)', () => {
  beforeAll(() => start(withSwitchOff('legacyClientChatCreateAllowed')
    .replace(/(function legacyClaimedPingListAllowed\(\) \{\s*return )true;/, '$1false;')));
  beforeEach(seedPeople);
  afterAll(() => env.cleanup());

  it('PQ447-01: no client can create a pair chat', async () => {
    await assertFails(createShell(NEUTRAL));
  });

  it('PQ447-02: only participants can list or get a claimed Ping', async () => {
    await seed('spots/theyClaim', spot(NEUTRAL, { status: 'interested', interestedUserId: BLOCKER }));
    await seed('spots/iClaim', spot(NEUTRAL, { status: 'interested', interestedUserId: ME }));
    await assertFails(getDocs(openFeed()));
    await assertFails(getDoc(doc(as(ME), 'spots/theyClaim')));
    await assertSucceeds(getDoc(doc(as(ME), 'spots/iClaim')));
    await assertSucceeds(getDocs(query(collection(as(ME), 'spots'), where('status', '==', 'available'))));
    const mine = await assertSucceeds(getDocs(participantClaimed('interestedUserId')));
    expect(mine.docs.map(d => d.id)).toEqual(['iClaim']);
    await assertSucceeds(getDocs(participantClaimed('finderId')));
  });
});

describe('PQ447-02 step 2: discovery is the server\'s, a query cannot list open Pings', () => {
  beforeAll(() => start(withSwitchOff('legacyOpenPingListAllowed')));
  beforeEach(seedPeople);
  afterAll(() => env.cleanup());

  const spots = (uid: string) => collection(as(uid), 'spots');

  it('refuses the open-Ping query to everyone, including the queries installed clients send', async () => {
    await seed('spots/theirs', spot(BLOCKER));
    await assertFails(getDocs(query(spots(ME), where('status', '==', 'available'))));
    await assertFails(getDocs(query(spots(NEUTRAL), where('status', '==', 'available'))));
    await assertFails(getDocs(query(spots(ME), where('finderId', '==', BLOCKER), where('status', '==', 'available'))));
  });

  it('keeps the participant queries the current client makes', async () => {
    await seed('spots/mine', spot(ME));
    await seed('spots/iClaim', spot(NEUTRAL, { status: 'interested', interestedUserId: ME }));
    await seed('spots/theirs', spot(BLOCKER));
    const own = await assertSucceeds(getDocs(query(spots(ME),
      where('finderId', '==', ME), where('status', 'in', ['available', 'interested']))));
    expect(own.docs.map(d => d.id)).toEqual(['mine']);
    const claimed = await assertSucceeds(getDocs(query(spots(ME),
      where('interestedUserId', '==', ME), where('status', '==', 'interested'))));
    expect(claimed.docs.map(d => d.id)).toEqual(['iClaim']);
  });

  it('keeps the direct read of an open Ping for unblocked pairs only', async () => {
    await seed('spots/theirs', spot(BLOCKER));
    await seed('spots/other', spot(NEUTRAL));
    await assertSucceeds(getDoc(doc(as(ME), 'spots/other')));
    await assertFails(getDoc(doc(as(ME), 'spots/theirs')));
  });
});

