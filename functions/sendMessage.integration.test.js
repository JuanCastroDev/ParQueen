'use strict';

/**
 * Behavioral integration tests — sendMessage callable (authoritative chat
 * message write path; closes the direct-Firestore-write moderation bypass
 * documented in the dead-callable audit).
 *
 * Strategy mirrors adminReadViews.integration.test.js's Stage 4A approach:
 * sendMessage has enforceAppCheck:true, and the Firebase Local Emulator
 * Suite has no App Check emulator, so every test except the one HTTP-
 * boundary test (SM-20b/c/d) invokes the exported `_sendMessageHandler` test
 * seam directly (bypassing the App Check transport gate) while still
 * exercising the real chat-authorization/moderation/rate-limit/write logic
 * unmocked. `request.auth` is a plain fabricated object (no real Auth
 * emulator round-trip needed) because, unlike adminReadView's
 * requireCurrentAdmin, sendMessage never calls getAuth() — it only reads
 * request.auth.uid from the already-verified callable token, matching
 * moderateContent/claimUsername's existing pattern. Only SM-20b needs a
 * real Auth-emulator-issued ID token, since the HTTP transport layer (not
 * the handler) verifies it.
 *
 * Run via: npm run test:functions
 * Requires emulators: functions (5001), firestore (8080), auth (9099)
 */

const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const fs = require('fs');
const path = require('path');

const { requireEmulatorProjectId } = require('./emulatorProjectId');
const { applyBlockChange } = require('./blockAuthority');
const PROJECT_ID = requireEmulatorProjectId();
const REGION = 'us-central1';
const FUNCTIONS_BASE = `http://localhost:5001/${PROJECT_ID}/${REGION}`;
const AUTH_EMULATOR = 'http://localhost:9099';
const APP_NAME = '__sendMessage_intg__';

const testApp =
    getApps().find(a => a.name === APP_NAME) ??
    initializeApp({ projectId: PROJECT_ID }, APP_NAME);
const db = getFirestore(testApp);
const adminAuth = getAuth(testApp);

let indexModule;
try {
    indexModule = require('./index.js');
} catch (e) {
    console.warn('[sendMessage.integration] Could not load index.js:', e.message);
}

// ─── Helpers ────────────────────────────────────────────────────────────

function testUid(label) {
    return `sm_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

function testId(label) {
    return `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Fabricates a CallableRequest with auth claims — sendMessage never calls
 * getAuth(), so no real Auth emulator round-trip is needed here. */
function fakeRequest(uid, data = {}) {
    const NOW = Math.floor(Date.now() / 1000);
    return {
        data,
        auth: uid ? { uid, token: { uid, auth_time: NOW - 30, iat: NOW - 30, exp: NOW + 3600 } } : null,
        rawRequest: {},
    };
}

/** Calls _sendMessageHandler directly and normalizes a thrown HttpsError into { error }. */
async function callDirect(uid, data) {
    if (!indexModule) return { error: { code: 'unavailable' } };
    try {
        return { result: await indexModule._sendMessageHandler(fakeRequest(uid, data)) };
    } catch (err) {
        return { error: { code: err.code, message: err.message } };
    }
}

// A recipient must be a real, active account (PQ447-07). Keeps any record a test already wrote.
async function ensureAccounts(uids) {
    await Promise.all(uids.map(uid => db.doc(`users/${uid}`).create({ status: 'Active' }).catch((error) => {
        if (error.code !== 6) throw error; // 6: already exists
    })));
}

// A pair chat with history, as every conversation that predates this release is.
async function createChat(chatId, participants) {
    await ensureAccounts(participants.filter(uid => typeof uid === 'string' && !uid.includes('/')));
    await db.collection('chats').doc(chatId).set({
        id: chatId,
        participants,
        participantNames: {},
        lastMessage: '',
        lastMessageTimestamp: Timestamp.now(),
        lastSenderId: participants[0],
    });
}

async function cleanupChat(chatId) {
    const msgs = await db.collection('chats').doc(chatId).collection('messages').get();
    await Promise.all(msgs.docs.map(d => d.ref.delete()));
    await db.collection('chats').doc(chatId).delete().catch(() => {});
}

async function deleteRateLimitCounter(uid) {
    const wk = Math.floor(Date.now() / (60 * 1000));
    await db.collection('rateLimits').doc(`sendMessage_${wk}_${uid}`).delete().catch(() => {});
}

async function seedRateLimitCounter(uid, count) {
    const wk = Math.floor(Date.now() / (60 * 1000));
    const docId = `sendMessage_${wk}_${uid}`;
    await db.collection('rateLimits').doc(docId).set({
        count, uid, operation: 'sendMessage',
        expiresAt: Timestamp.fromMillis(Date.now() + 120 * 1000),
    });
    return docId;
}

async function signInUser(uid) {
    try { await adminAuth.createUser({ uid }); } catch { /* already exists */ }
    const customToken = await adminAuth.createCustomToken(uid);
    const res = await fetch(
        `${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: customToken, returnSecureToken: true }),
        },
    );
    const body = await res.json();
    if (!body.idToken) throw new Error(`signInUser failed for ${uid}: ${JSON.stringify(body)}`);
    return body.idToken;
}

// A structurally valid, UNSIGNED App Check JWT. The Functions emulator only
// decodes App Check tokens (no signature, audience or expiry check), so this
// satisfies the enforceAppCheck transport gate in the emulator and nowhere else.
function emulatorAppCheckToken(appId = '1:000000000000:web:emulator') {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    return `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ sub: appId, iat: now, exp: now + 3600 })}.sig`;
}

async function callFn(name, idToken, data = {}, appCheckToken = null) {
    const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
            ...(appCheckToken ? { 'X-Firebase-AppCheck': appCheckToken } : {}),
        },
        body: JSON.stringify({ data }),
    });
    return res.json();
}

// ─── Tests ──────────────────────────────────────────────────────────────

describe('sendMessage — authoritative chat message write path', () => {
    let uidA, uidB, chatId;

    beforeEach(async () => {
        uidA = testUid('a');
        uidB = testUid('b');
        chatId = testId('chat');
        await createChat(chatId, [uidA, uidB]);
    });

    afterEach(async () => {
        await cleanupChat(chatId);
        await deleteRateLimitCounter(uidA);
        await deleteRateLimitCounter(uidB);
    });

    it('SM-01: unauthenticated request is denied with unauthenticated', async () => {
        const { error } = await callDirect(null, { chatId, clientRequestId: testId('m'), text: 'hi' });
        expect(error.code).toBe('unauthenticated');
    });

    it('SM-02: malformed request (missing chatId) is rejected with invalid-argument', async () => {
        const { error } = await callDirect(uidA, { clientRequestId: testId('m'), text: 'hi' });
        expect(error.code).toBe('invalid-argument');
    });

    it('SM-03: empty/whitespace-only text is rejected with invalid-argument', async () => {
        const { error } = await callDirect(uidA, { chatId, clientRequestId: testId('m'), text: '   ' });
        expect(error.code).toBe('invalid-argument');
    });

    it('SM-04: text over 1000 characters is rejected with invalid-argument', async () => {
        const { error } = await callDirect(uidA, { chatId, clientRequestId: testId('m'), text: 'a'.repeat(1001) });
        expect(error.code).toBe('invalid-argument');
    });

    it('SM-05: a non-participant is rejected with permission-denied', async () => {
        const outsider = testUid('outsider');
        const { error } = await callDirect(outsider, { chatId, clientRequestId: testId('m'), text: 'hi' });
        expect(error.code).toBe('permission-denied');
        await deleteRateLimitCounter(outsider);
    });

    it('SM-06: a nonexistent chat is rejected with not-found', async () => {
        const { error } = await callDirect(uidA, { chatId: testId('missing-chat'), clientRequestId: testId('m'), text: 'hi' });
        expect(error.code).toBe('not-found');
    });

    it('SM-07: sender identity comes from auth, never a client-supplied senderId', async () => {
        const clientRequestId = testId('m');
        const { result, error } = await callDirect(uidA, {
            chatId, clientRequestId, text: 'hello',
            senderId: 'attacker-supplied-uid',
        });
        expect(error).toBeUndefined();
        const doc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(doc.data().senderId).toBe(uidA);
        expect(doc.data().senderId).not.toBe('attacker-supplied-uid');
        expect(result.id).toBe(clientRequestId);
    });

    it('SM-08: a valid message from a participant is accepted', async () => {
        const clientRequestId = testId('m');
        const { result, error } = await callDirect(uidA, { chatId, clientRequestId, text: 'hello there' });
        expect(error).toBeUndefined();
        expect(result.success).toBe(true);
        expect(result.id).toBe(clientRequestId);
        const doc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(doc.exists).toBe(true);
        expect(doc.data().text).toBe('hello there');
    });

    it('SM-09: banned-word content is rejected server-side with invalid-argument', async () => {
        const { error } = await callDirect(uidA, { chatId, clientRequestId: testId('m'), text: 'this is shit' });
        expect(error.code).toBe('invalid-argument');
    });

    it('SM-10: a hate/violence-category BANNED_WORDS entry is rejected server-side (breadth beyond generic profanity)', async () => {
        const { error } = await callDirect(uidA, { chatId, clientRequestId: testId('m'), text: 'there is a bomb' });
        expect(error.code).toBe('invalid-argument');
    });

    it('SM-11: an off-platform-solicitation/contact-info pattern is rejected server-side', async () => {
        const { error } = await callDirect(uidA, { chatId, clientRequestId: testId('m'), text: 'text me at 555-123-4567' });
        expect(error.code).toBe('invalid-argument');
    });

    it('SM-12: unexpected fields cannot alter the stored schema', async () => {
        const clientRequestId = testId('m');
        const { error } = await callDirect(uidA, {
            chatId, clientRequestId, text: 'hi',
            senderId: 'nope', timestamp: 'not-a-real-timestamp', extraField: 'should be ignored',
        });
        expect(error).toBeUndefined();
        const doc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(Object.keys(doc.data()).sort()).toEqual(['senderId', 'text', 'timestamp']);
    });

    it('SM-13: the stored timestamp is server-derived, never the client-supplied value', async () => {
        const clientRequestId = testId('m');
        const before = Date.now();
        const { error } = await callDirect(uidA, { chatId, clientRequestId, text: 'hi', timestamp: 'bogus' });
        expect(error).toBeUndefined();
        const doc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        const ts = doc.data().timestamp;
        expect(ts).toBeInstanceOf(Timestamp);
        expect(ts.toMillis()).toBeGreaterThanOrEqual(before - 1000);
        expect(ts.toMillis()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it('SM-14: a duplicate clientRequestId is idempotent — no duplicate document, chat metadata not re-touched', async () => {
        const clientRequestId = testId('m');
        const first = await callDirect(uidA, { chatId, clientRequestId, text: 'first text' });
        expect(first.error).toBeUndefined();
        const second = await callDirect(uidA, { chatId, clientRequestId, text: 'a different second text' });
        expect(second.error).toBeUndefined();
        expect(second.result.id).toBe(first.result.id);

        const msgsSnap = await db.collection('chats').doc(chatId).collection('messages').get();
        expect(msgsSnap.size).toBe(1);
        expect(msgsSnap.docs[0].data().text).toBe('first text');

        const chatSnap = await db.collection('chats').doc(chatId).get();
        expect(chatSnap.data().lastMessage).toBe('first text'); // not overwritten by the retried second call
    });

    it('SM-15: the rate limit is enforced (30/60s) before the write', async () => {
        await seedRateLimitCounter(uidA, 30);
        const { error } = await callDirect(uidA, { chatId, clientRequestId: testId('m'), text: 'hi' });
        expect(error.code).toBe('resource-exhausted');
    });

    it('SM-16: a valid request writes exactly the expected message schema', async () => {
        const clientRequestId = testId('m');
        await callDirect(uidA, { chatId, clientRequestId, text: 'schema check' });
        const doc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        const data = doc.data();
        expect(Object.keys(data).sort()).toEqual(['senderId', 'text', 'timestamp']);
        expect(data.senderId).toBe(uidA);
        expect(data.text).toBe('schema check');
        expect(data.timestamp).toBeInstanceOf(Timestamp);
    });

    it('SM-17: a rejected (banned-content) message creates no message document', async () => {
        const clientRequestId = testId('m');
        const { error } = await callDirect(uidA, { chatId, clientRequestId, text: 'this is shit' });
        expect(error.code).toBe('invalid-argument');
        const doc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(doc.exists).toBe(false);
    });

    it('SM-18: a rejected (banned-content) message performs no downstream chat-metadata mutation', async () => {
        const before = (await db.collection('chats').doc(chatId).get()).data();
        const { error } = await callDirect(uidA, { chatId, clientRequestId: testId('m'), text: 'this is shit' });
        expect(error.code).toBe('invalid-argument');
        const after = (await db.collection('chats').doc(chatId).get()).data();
        expect(after.lastMessage).toBe(before.lastMessage);
        expect(after.lastSenderId).toBe(before.lastSenderId);
    });

    // ─── Chat metadata hardening (chats/{chatId} authoritative fields) ────

    it('CM-03: chats/{chatId}.lastMessage equals the exact stored, already-approved message text', async () => {
        const clientRequestId = testId('m');
        await callDirect(uidA, { chatId, clientRequestId, text: 'preview parity check' });
        const msgDoc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        const chatDoc = await db.collection('chats').doc(chatId).get();
        expect(chatDoc.data().lastMessage).toBe(msgDoc.data().text);
    });

    it('CM-04: chats/{chatId}.lastSenderId is authoritative — a client-supplied lastSenderId in the request is ignored', async () => {
        const clientRequestId = testId('m');
        await callDirect(uidA, { chatId, clientRequestId, text: 'hi', lastSenderId: 'attacker-supplied-uid' });
        const chatDoc = await db.collection('chats').doc(chatId).get();
        expect(chatDoc.data().lastSenderId).toBe(uidA);
        expect(chatDoc.data().lastSenderId).not.toBe('attacker-supplied-uid');
    });

    it('CM-05: chats/{chatId}.lastMessageTimestamp is server-derived, never a client-supplied value', async () => {
        const clientRequestId = testId('m');
        const before = Date.now();
        await callDirect(uidA, { chatId, clientRequestId, text: 'hi', lastMessageTimestamp: 'bogus' });
        const chatDoc = await db.collection('chats').doc(chatId).get();
        const ts = chatDoc.data().lastMessageTimestamp;
        expect(ts).toBeInstanceOf(Timestamp);
        expect(ts.toMillis()).toBeGreaterThanOrEqual(before - 1000);
        expect(ts.toMillis()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it('CM-08: a non-participant sender changes neither the message nor chat metadata', async () => {
        const outsider = testUid('cm-outsider');
        const before = (await db.collection('chats').doc(chatId).get()).data();
        const { error } = await callDirect(outsider, { chatId, clientRequestId: testId('m'), text: 'hi' });
        expect(error.code).toBe('permission-denied');
        const after = (await db.collection('chats').doc(chatId).get()).data();
        expect(after.lastMessage).toBe(before.lastMessage);
        expect(after.lastSenderId).toBe(before.lastSenderId);
        await deleteRateLimitCounter(outsider);
    });

    it('CM-09: a rate-limited send changes neither the message nor chat metadata', async () => {
        await seedRateLimitCounter(uidA, 30);
        const before = (await db.collection('chats').doc(chatId).get()).data();
        const clientRequestId = testId('m');
        const { error } = await callDirect(uidA, { chatId, clientRequestId, text: 'hi' });
        expect(error.code).toBe('resource-exhausted');
        const after = (await db.collection('chats').doc(chatId).get()).data();
        expect(after.lastMessage).toBe(before.lastMessage);
        const msgDoc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(msgDoc.exists).toBe(false);
    });

    it("SM-19: Runtime-IAM canary config-contract — sendMessage's serviceAccount is the dedicated parqueen-user identity; test seam is nondeployable", () => {
        const indexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
        const callStart = indexSrc.indexOf('exports.sendMessage = onCall(');
        expect(callStart).toBeGreaterThan(-1);
        const optionsSlice = indexSrc.slice(callStart, callStart + 1200);
        expect(optionsSlice).toMatch(/serviceAccount:\s*'parqueen-user@parkqueen-46475363-ccf36\.iam\.gserviceaccount\.com'/);

        // exports._sendMessageHandler is a bare function export (not onCall-
        // wrapped) — same convention as _adminReadViewHandler; confirmed not
        // scanned as a deployable Cloud Function by the emulator's own
        // "Loaded functions definitions from source" discovery log.
        expect(indexSrc).toMatch(/exports\._sendMessageHandler\s*=\s*sendMessageHandler;/);
    });

    it("SM-20a: runtime contract — sendMessage enforces App Check (no replay consumption) and keeps the deployed 20-instance ceiling", () => {
        const indexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
        const callStart = indexSrc.indexOf('exports.sendMessage = onCall(');
        expect(callStart).toBeGreaterThan(-1);
        const optionsEnd = indexSrc.indexOf('\n  },', callStart);
        // Without the end of the options object the slice would run on into other
        // callables, whose own settings could satisfy the assertions below.
        expect(optionsEnd).toBeGreaterThan(callStart);
        const optionsSlice = indexSrc.slice(callStart, optionsEnd);
        expect(optionsSlice).toMatch(/enforceAppCheck:\s*true/);
        expect(optionsSlice).not.toMatch(/enforceAppCheck:\s*false/);
        expect(optionsSlice).not.toMatch(/consumeAppCheckToken/);
        expect(optionsSlice).toMatch(/maxInstances:\s*20,/);
        expect(optionsSlice).not.toMatch(/secrets:/);
    });

    it('SM-21: a chat marked deleting (server-mediated deletion in progress) refuses a new message and performs no write', async () => {
        await db.collection('chats').doc(chatId).set({ deleting: true }, { merge: true });
        const clientRequestId = testId('m');
        const { error } = await callDirect(uidA, { chatId, clientRequestId, text: 'too late' });
        expect(error).toBeDefined();
        const doc = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(doc.exists).toBe(false);
    });

    async function setBlocked(blockerUid, blockedUid) {
        await db.collection('users').doc(blockerUid).collection('private').doc('social').set({
            blockedUsers: [blockedUid],
        });
    }

    async function messageCount(id) {
        const snap = await db.collection('chats').doc(id).collection('messages').get();
        return snap.size;
    }

    it('SM-22: when A blocks B, A cannot send B a new message and nothing is written', async () => {
        await setBlocked(uidA, uidB);
        const clientRequestId = testId('m');
        const { error } = await callDirect(uidA, { chatId, clientRequestId, text: 'from A after block' });
        expect(error.code).toBe('permission-denied');
        expect(error.message).toBe("You can't message this user.");
        expect(error.message).not.toContain(uidA);
        expect(error.message).not.toContain(uidB);
        expect(await messageCount(chatId)).toBe(0);
        const chat = await db.collection('chats').doc(chatId).get();
        expect(chat.data().lastMessage).toBe('');
    });

    it('SM-23: when A blocks B, B cannot send A a new message either', async () => {
        await setBlocked(uidA, uidB);
        const clientRequestId = testId('m');
        const { error } = await callDirect(uidB, { chatId, clientRequestId, text: 'from B after block' });
        expect(error.code).toBe('permission-denied');
        expect(error.message).toBe("You can't message this user.");
        expect(await messageCount(chatId)).toBe(0);
    });

    it('SM-24: when B blocks A, neither A nor B can send a new message', async () => {
        await setBlocked(uidB, uidA);
        const fromA = await callDirect(uidA, { chatId, clientRequestId: testId('a'), text: 'A to B' });
        const fromB = await callDirect(uidB, { chatId, clientRequestId: testId('b'), text: 'B to A' });
        expect(fromA.error.code).toBe('permission-denied');
        expect(fromB.error.code).toBe('permission-denied');
        expect(await messageCount(chatId)).toBe(0);
    });

    it('SM-25: an unrelated pair can still message while A and B are blocked', async () => {
        await setBlocked(uidA, uidB);
        const uidC = testUid('c');
        const otherChatId = testId('chat-ac');
        await createChat(otherChatId, [uidA, uidC]);
        const clientRequestId = testId('m');
        const { result, error } = await callDirect(uidA, { chatId: otherChatId, clientRequestId, text: 'hello C' });
        expect(error).toBeUndefined();
        expect(result.success).toBe(true);
        const doc = await db.collection('chats').doc(otherChatId).collection('messages').doc(clientRequestId).get();
        expect(doc.data().text).toBe('hello C');
        expect(await messageCount(chatId)).toBe(0);
        await cleanupChat(otherChatId);
        await deleteRateLimitCounter(uidC);
        await db.collection('users').doc(uidA).collection('private').doc('social').delete().catch(() => {});
    });

    it('SM-26: removing the block restores messaging only outside the conversations the block closed (BC-04)', async () => {
        await setBlocked(uidA, uidB);
        const denied = await callDirect(uidB, { chatId, clientRequestId: testId('denied'), text: 'still blocked' });
        expect(denied.error.code).toBe('permission-denied');
        // Run the block authority itself, so the check does not depend on the trigger's timing.
        await applyBlockChange(db, uidA, [], [uidB]);
        expect((await db.collection('chats').doc(chatId).get()).data().restrictedAt).toBeDefined();
        await db.collection('users').doc(uidA).collection('private').doc('social').set({ blockedUsers: [] });
        await applyBlockChange(db, uidA, [uidB], []);
        for (const sender of [uidA, uidB]) {
            const closed = await callDirect(sender, { chatId, clientRequestId: testId('closed'), text: 'after unblock' });
            expect(closed.error.code).toBe('permission-denied');
        }
        expect(await messageCount(chatId)).toBe(0);

        const freshChatId = testId('chat-after');
        await createChat(freshChatId, [uidA, uidB]);
        const clientRequestId = testId('restored');
        const { result, error } = await callDirect(uidB, { chatId: freshChatId, clientRequestId, text: 'after unblock' });
        expect(error).toBeUndefined();
        expect(result.success).toBe(true);
        const doc = await db.collection('chats').doc(freshChatId).collection('messages').doc(clientRequestId).get();
        expect(doc.data().text).toBe('after unblock');
        expect(doc.data().senderId).toBe(uidB);
        await cleanupChat(freshChatId);
    });

    it('SM-27: a block does not destroy history, and a retry of an already-sent id does not create another message', async () => {
        const historicalId = testId('historical');
        const sent = await callDirect(uidA, { chatId, clientRequestId: historicalId, text: 'before the block' });
        expect(sent.error).toBeUndefined();
        await setBlocked(uidB, uidA);

        const freshId = testId('fresh');
        const denied = await callDirect(uidA, { chatId, clientRequestId: freshId, text: 'should not land' });
        expect(denied.error.code).toBe('permission-denied');

        const historical = await db.collection('chats').doc(chatId).collection('messages').doc(historicalId).get();
        expect(historical.exists).toBe(true);
        expect(historical.data().text).toBe('before the block');
        expect((await db.collection('chats').doc(chatId).collection('messages').doc(freshId).get()).exists).toBe(false);

        const retry = await callDirect(uidB, { chatId, clientRequestId: historicalId, text: 'retry must not overwrite' });
        expect(retry.error).toBeUndefined();
        expect(retry.result.id).toBe(historicalId);
        const afterRetry = await db.collection('chats').doc(chatId).collection('messages').doc(historicalId).get();
        expect(afterRetry.data().text).toBe('before the block');
        expect(afterRetry.data().senderId).toBe(uidA);
        expect(await messageCount(chatId)).toBe(1);
        const chat = await db.collection('chats').doc(chatId).get();
        expect(chat.data().lastMessage).toBe('before the block');
    });

    it('SM-28: a non-list blockedUsers value does not fail closed or get echoed', async () => {
        await db.collection('users').doc(uidA).collection('private').doc('social').set({
            blockedUsers: 'not-a-list',
        });
        const clientRequestId = testId('m');
        const { error, result } = await callDirect(uidB, { chatId, clientRequestId, text: 'still allowed' });
        expect(error).toBeUndefined();
        expect(result.success).toBe(true);
    });

    it("SM-29: a participant id that is not a safe document id is denied and writes nothing", async () => {
        const weirdChatId = testId('weird');
        await createChat(weirdChatId, [uidA, 'bad/id']);
        const clientRequestId = testId('m');
        const { error } = await callDirect(uidA, { chatId: weirdChatId, clientRequestId, text: 'nope' });
        expect(error.code).toBe('permission-denied');
        expect(error.message).not.toContain('bad/id');
        expect(await messageCount(weirdChatId)).toBe(0);
        await cleanupChat(weirdChatId);
    });

    it('SM-20c: HTTP boundary — valid Firebase Auth without an App Check token is rejected before any write', async () => {
        const idToken = await signInUser(uidA);
        const clientRequestId = testId('m');
        const resp = await callFn('sendMessage', idToken, { chatId, clientRequestId, text: 'no app check' });
        expect(resp.error?.status).toBe('UNAUTHENTICATED');
        const msg = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(msg.exists).toBe(false);
    });

    it('SM-20d: HTTP boundary — an App Check token without Firebase Auth is rejected before any write', async () => {
        const clientRequestId = testId('m');
        const resp = await callFn('sendMessage', null, { chatId, clientRequestId, text: 'no auth' }, emulatorAppCheckToken());
        expect(resp.error?.status).toBe('UNAUTHENTICATED');
        const msg = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(msg.exists).toBe(false);
    });

    it('SM-20b: HTTP boundary — valid Firebase Auth plus an App Check token sends', async () => {
        const idToken = await signInUser(uidA);
        // Raw HTTP call (not callDirect) through the enforcing onCall boundary.
        // The emulator decodes but never verifies App Check tokens, so this
        // proves the header is required and passed through, not attestation.
        const clientRequestId = testId('m');
        const resp = await callFn('sendMessage', idToken, { chatId, clientRequestId, text: 'hi' }, emulatorAppCheckToken());
        expect(resp.error).toBeUndefined();
        expect(resp.result?.success).toBe(true);
        const msg = await db.collection('chats').doc(chatId).collection('messages').doc(clientRequestId).get();
        expect(msg.exists).toBe(true);
        expect(msg.data().senderId).toBe(uidA);
        expect(msg.data().text).toBe('hi');
        await adminAuth.deleteUser(uidA).catch(() => {});
    });
});

// PQ447-01 / PQ447-07, end to end through the handlers.
describe('pair and per-Ping conversation eligibility', () => {
    let sharer, driver, pairId, pingId;
    const spotRef = () => db.doc(`spots/${pingId}`);
    const openPing = (overrides = {}) => spotRef().set({
        finderId: sharer, status: 'available', address: '1 Main St',
        reportedAt: Timestamp.fromMillis(Date.now() - 1000), expiresAt: Timestamp.fromMillis(Date.now() + 600_000),
        ...overrides,
    });
    // Exactly what an installed client (and the current client's fallback) writes: utils/chatShell.ts.
    const clientShell = () => db.doc(`chats/${pairId}`).set({
        id: pairId, participants: [driver, sharer], relatedSpotTitle: 'Spot pinged by someone',
    });
    const send = (uid, chatId = pairId, clientRequestId = testId('m')) =>
        callDirect(uid, { chatId, clientRequestId, text: 'hello there' });
    const messages = async (chatId = pairId) => (await db.collection(`chats/${chatId}/messages`).get()).size;
    const call = async (name, uid, data) => {
        try {
            return { result: await indexModule[name].run(fakeRequest(uid, data)) };
        } catch (err) {
            return { error: { code: err.code, reason: err.details?.code } };
        }
    };
    const openConversation = () => call('openConversation', driver, { pingId, otherUserId: sharer });
    const unavailable = { code: 'permission-denied' };
    const ended = { code: 'failed-precondition' };

    beforeEach(async () => {
        sharer = testUid('sharer');
        driver = testUid('driver');
        pairId = [driver, sharer].sort().join('_');
        pingId = testId('ping');
        await ensureAccounts([sharer, driver]);
    });

    afterEach(async () => {
        indexModule._productAccessHooks.beforeProtectedWrite = null;
        await spotRef().delete();
    });

    it('old client: a new pair chat takes no message without a live Ping between the two', async () => {
        await clientShell();
        for (const uid of [driver, sharer]) expect((await send(uid)).error).toMatchObject(ended);
        await openPing({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
        expect((await send(driver)).error).toMatchObject(ended);
        await openPing({ status: 'interested', interestedUserId: 'another-driver' });
        expect((await send(driver)).error).toMatchObject(ended);
        expect(await messages()).toBe(0);
    });

    it('old client: a driver asks about an open Ping, the sharer can then answer, and it closes with the Ping', async () => {
        await clientShell();
        await openPing();
        // A sharer never writes first about an unclaimed Ping.
        expect((await send(sharer)).error).toMatchObject(ended);
        expect((await send(driver)).result.success).toBe(true);
        expect((await db.doc(`chats/${pairId}`).get()).data().pingGate).toEqual({ pingId });
        expect((await send(sharer)).result.success).toBe(true);
        await spotRef().delete();
        for (const uid of [driver, sharer]) expect((await send(uid)).error).toMatchObject(ended);
        expect(await messages()).toBe(2);
    });

    it('old client: both sides can write while the claim holds the Ping, including after arrival', async () => {
        await clientShell();
        await openPing({ status: 'interested', interestedUserId: driver, claimState: 'heading' });
        expect((await send(sharer)).result.success).toBe(true);
        expect((await send(driver)).result.success).toBe(true);
        await openPing({ status: 'occupied', interestedUserId: driver, claimState: 'arrived_pending_outcome' });
        expect((await send(driver)).result.success).toBe(true);
        await openPing({ status: 'occupied', interestedUserId: driver, claimState: 'completed_success' });
        expect((await send(driver)).error).toMatchObject(ended);
    });

    it('a chat with history from before this release keeps working with no Ping (FD-02)', async () => {
        await createChat(pairId, [driver, sharer]);
        expect((await send(driver)).result.success).toBe(true);
        expect((await send(sharer)).result.success).toBe(true);
        expect((await db.doc(`chats/${pairId}`).get()).data().pingGate).toBeUndefined();
    });

    it('new client: the per-Ping conversation sends, and a pair chat cannot reopen what that conversation closed', async () => {
        await openPing();
        const { result } = await openConversation();
        expect((await send(driver, result.conversationId)).result.success).toBe(true);
        // The sharer removes it; the same Ping is still open.
        expect((await call('deleteChat', sharer, { chatId: result.conversationId })).result).toEqual({ success: true });
        await clientShell();
        for (const uid of [driver, sharer]) expect((await send(uid)).error).toBeDefined();
        expect(await messages()).toBe(0);
    });

    it.each([
        ['deletion fence', () => db.doc(`accountLifecycle/${sharer}`).set({ decision: 'delete' })],
        ['removed account', () => db.doc(`users/${sharer}`).delete()],
        ['suspension', () => db.doc(`users/${sharer}`).set({ status: 'Suspended' })],
        ['access block', () => db.doc(`users/${sharer}`).set({ productAccessBlocked: true })],
    ])('a recipient %s that commits before the write stops a new conversation and a send', async (_label, end) => {
        await openPing();
        indexModule._productAccessHooks.beforeProtectedWrite = end;
        expect((await openConversation()).error).toMatchObject({ reason: 'conversation-unavailable' });
        expect((await db.collection('chats').where('pingId', '==', pingId).get()).size).toBe(0);
        indexModule._productAccessHooks.beforeProtectedWrite = null;
        // The same race for a send into an existing conversation, starting from an active recipient again.
        await db.doc(`accountLifecycle/${sharer}`).delete();
        await db.doc(`users/${sharer}`).set({ status: 'Active' });
        await createChat(pairId, [driver, sharer]);
        expect((await send(driver)).result.success).toBe(true);
        await db.collection(`chats/${pairId}/messages`).get().then(sent => Promise.all(sent.docs.map(d => d.ref.delete())));
        indexModule._productAccessHooks.beforeProtectedWrite = end;
        expect((await send(driver)).error).toMatchObject(unavailable);
        expect(await messages()).toBe(0);
    });

    it('keeps history, repeat opens and retries of a sent message after the recipient starts deleting', async () => {
        await openPing();
        const { result } = await openConversation();
        const sentId = testId('kept');
        expect((await send(driver, result.conversationId, sentId)).result.success).toBe(true);
        indexModule._productAccessHooks.beforeProtectedWrite = () => db.doc(`accountLifecycle/${sharer}`).set({ decision: 'delete' });
        expect((await send(driver, result.conversationId)).error).toMatchObject(unavailable);
        indexModule._productAccessHooks.beforeProtectedWrite = null;
        expect((await openConversation()).result).toEqual({ conversationId: result.conversationId, created: false });
        expect((await send(driver, result.conversationId, sentId)).result).toMatchObject({ id: sentId, success: true });
        expect(await messages(result.conversationId)).toBe(1);
    });

    it('refuses a repeat request to a deleting sharer, and still answers a repeat of a started one', async () => {
        await openPing();
        const { result } = await openConversation();
        const { conversationId } = result;
        const cancelled = () => db.doc(`chats/${conversationId}`).update({
            state: 'ended', endReason: 'driver-cancelled', endedAt: Timestamp.now(),
            events: [{ id: 'release-1', kind: 'driver-cancelled', at: Timestamp.now(), attempt: 1 }],
        });
        await cancelled();
        const fence = db.doc(`accountLifecycle/${sharer}`);
        indexModule._productAccessHooks.beforeProtectedWrite = () => fence.set({ decision: 'delete' });
        expect((await call('startRequest', driver, { conversationId, opId: 'operation-1' })).error)
            .toMatchObject({ reason: 'request-ineligible' });
        expect((await db.doc(`chats/${conversationId}`).get()).data().repeat).toBeUndefined();

        indexModule._productAccessHooks.beforeProtectedWrite = null;
        await fence.delete();
        const started = { status: 'started', attempt: 2 };
        expect((await call('startRequest', driver, { conversationId, opId: 'operation-1' })).result).toEqual(started);
        await fence.set({ decision: 'delete' });
        expect((await call('startRequest', driver, { conversationId, opId: 'operation-1' })).result).toEqual(started);
    });
});
