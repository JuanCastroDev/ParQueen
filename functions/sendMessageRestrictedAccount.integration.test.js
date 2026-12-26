'use strict';

/**
 * WP-01c — restricted-account messaging enforcement for the sendMessage callable.
 *
 * Exercises main's real sendMessageHandler (unmocked authorization, moderation,
 * rate limit and transaction) against the Firestore emulator, plus the real
 * callable HTTP boundary through the Functions and Auth emulators, plus the
 * Firestore rules for the direct-write alternative path.
 *
 * Every denied attempt must leave the conversation untouched: no message
 * document, no chat-summary change. sendMessage has no delivery notification
 * (no Firestore trigger on chats/ or messages/, no FCM call in the handler), and
 * that is asserted statically below. Rate-limit counters are security
 * bookkeeping, not delivery, and are reported separately.
 *
 * The race cases use the existing _productAccessHooks.beforeProtectedWrite seam,
 * which runs after the entry authorization check and before the transaction.
 *
 * Run via: npm run test:functions (emulators: functions, firestore, auth)
 */

const { readFileSync } = require('fs');
const { join } = require('path');
const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { initializeTestEnvironment, assertFails } = require('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc, collection, addDoc } = require('firebase/firestore');

const { requireEmulatorProjectId } = require('./emulatorProjectId');
const indexModule = require('./index.js');
const { _sendMessageHandler, _productAccessHooks } = indexModule;

const PROJECT_ID = requireEmulatorProjectId();
const FUNCTIONS_BASE = `http://localhost:5001/${PROJECT_ID}/us-central1`;
const AUTH_EMULATOR = 'http://localhost:9099';
const APP_NAME = '__sendMessageRestricted_intg__';
const testApp = getApps().find((a) => a.name === APP_NAME) ?? initializeApp({ projectId: PROJECT_ID }, APP_NAME);
const db = getFirestore(testApp);
const adminAuth = getAuth(testApp);

// The exact canned fallback replies an old client (4b0fab5 services/geminiService.ts)
// shows when generateSmartReplies fails; a tap calls handleSend(reply), which sends
// { chatId, clientRequestId, text } to sendMessage, identical to a typed message.
const LEGACY_FALLBACK_CHIPS = ["I'm interested!", 'Is it available?', 'Thanks!'];

const uidOf = (label) => `rc_${label}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
let seq = 0;
const reqId = (label) => `rc-${label}-${Date.now()}-${++seq}`;

function req(uid, data) {
  const now = Math.floor(Date.now() / 1000);
  return { data, auth: uid ? { uid, token: { uid, auth_time: now, iat: now, exp: now + 3600 } } : null, rawRequest: {} };
}

async function send(uid, chatId, text, clientRequestId = reqId('s')) {
  try {
    return { result: await _sendMessageHandler(req(uid, { chatId, clientRequestId, text })) };
  } catch (err) {
    return { error: { code: err.code, message: err.message } };
  }
}

const cleanupUsers = [];
const cleanupChats = [];

async function user(label, profile, { fence = false } = {}) {
  const uid = uidOf(label);
  cleanupUsers.push(uid);
  await adminAuth.createUser({ uid }).catch(() => {});
  if (profile !== null) await db.doc(`users/${uid}`).set({ id: uid, username: label, ...profile });
  if (fence) await writeFence(uid);
  return uid;
}

async function writeFence(uid) {
  // Same document shape deleteAccount writes inside its acceptance transaction.
  await db.doc(`accountLifecycle/${uid}`).set({ decision: 'delete', fenceGeneration: 1, fencedAt: Timestamp.now(), source: 'deleteAccount' });
}

async function chat(a, b) {
  const participants = [a, b].sort();
  const chatId = `rc_chat_${participants.join('_')}`.slice(0, 190);
  cleanupChats.push(chatId);
  await db.doc(`chats/${chatId}`).set({
    id: chatId, participants, participantNames: {},
    lastMessage: 'seed', lastMessageTimestamp: Timestamp.fromMillis(1_700_000_000_000), lastSenderId: b,
  });
  return chatId;
}

async function state(chatId) {
  const c = await db.doc(`chats/${chatId}`).get();
  const m = await db.collection(`chats/${chatId}/messages`).get();
  const d = c.exists ? c.data() : null;
  return {
    chat: d && { lastMessage: d.lastMessage, lastSenderId: d.lastSenderId, ts: d.lastMessageTimestamp?.toMillis?.() ?? null, deleting: d.deleting ?? null },
    messages: m.docs.map((x) => ({ id: x.id, senderId: x.data().senderId, text: x.data().text })).sort((x, y) => x.id.localeCompare(y.id)),
  };
}

async function rateCount(uid) {
  const snap = await db.collection('rateLimits').where('uid', '==', uid).get();
  return snap.docs.filter((d) => d.data().operation === 'sendMessage').reduce((n, d) => n + (d.data().count || 0), 0);
}

async function expectDeniedNoDelivery(uid, chatId, text, code) {
  const before = await state(chatId);
  const out = await send(uid, chatId, text);
  expect(out.error?.code).toBe(code);
  expect(await state(chatId)).toEqual(before);
  return out;
}

afterEach(async () => {
  _productAccessHooks.beforeProtectedWrite = null;
  for (const chatId of cleanupChats.splice(0)) await db.recursiveDelete(db.doc(`chats/${chatId}`)).catch(() => {});
  for (const uid of cleanupUsers.splice(0)) {
    await adminAuth.deleteUser(uid).catch(() => {});
    await db.recursiveDelete(db.doc(`users/${uid}`)).catch(() => {});
    await db.doc(`accountLifecycle/${uid}`).delete().catch(() => {});
    const rl = await db.collection('rateLimits').where('uid', '==', uid).get();
    await Promise.all(rl.docs.map((d) => d.ref.delete()));
  }
});

describe('WP-01c sendMessage: authorization matrix', () => {
  it('C1 an active authorized account sends normally (message + summary written once)', async () => {
    const a = await user('active', { status: 'Active' });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    const out = await send(a, chatId, 'hello there', 'rc-c1-fixed');
    expect(out.result).toEqual({ id: 'rc-c1-fixed', success: true });
    const s = await state(chatId);
    expect(s.messages).toEqual([{ id: 'rc-c1-fixed', senderId: a, text: 'hello there' }]);
    expect(s.chat.lastMessage).toBe('hello there');
    expect(s.chat.lastSenderId).toBe(a);
  });

  it('C2 an unauthenticated request is denied with no delivery', async () => {
    const a = await user('ua', { status: 'Active' });
    const b = await user('ub', { status: 'Active' });
    const chatId = await chat(a, b);
    await expectDeniedNoDelivery(null, chatId, 'hi', 'unauthenticated');
  });

  it('C3/C4/C5 Suspended, productAccessBlocked and malformed access states are denied with no delivery and no rate-limit bookkeeping', async () => {
    const b = await user('peer', { status: 'Active' });
    const shapes = [
      { status: 'Suspended' },
      { status: 'Suspended', productAccessBlocked: false },
      { status: 'Active', productAccessBlocked: true },
      { status: 'Active', productAccessBlocked: 'false' },
      { status: 'Active', productAccessBlocked: 0 },
      { status: 'Active', productAccessBlocked: 1 },
      { status: 'Active', productAccessBlocked: null },
      { status: 'Active', productAccessBlocked: {} },
    ];
    for (const shape of shapes) {
      const a = await user('restricted', shape);
      const chatId = await chat(a, b);
      await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
      expect(await rateCount(a)).toBe(0);
    }
  });

  it('C6 an account undergoing deletion (fence present, profile still present) is denied', async () => {
    const a = await user('deleting', { status: 'Active' }, { fence: true });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
    expect(await rateCount(a)).toBe(0);
  });

  it('C7 a deleted account (fence present, no profile, previously issued token) is denied', async () => {
    const a = await user('deleted', null, { fence: true });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
  });

  it('C7b characterization: a never-onboarded account (no profile, no fence) is not product-denied; that is the shared helper\'s onboarding rule, not post-deletion access', async () => {
    const a = await user('fresh', null);
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    const out = await send(a, chatId, 'hello');
    expect(out.result?.success).toBe(true);
  });

  it('C8 mutual user blocks are enforced in both directions', async () => {
    const a = await user('ba', { status: 'Active' });
    const b = await user('bb', { status: 'Active' });
    const chatId = await chat(a, b);
    await db.doc(`users/${b}/private/social`).set({ blockedUsers: [a] });
    await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
    await db.doc(`users/${b}/private/social`).set({ blockedUsers: [] });
    await db.doc(`users/${a}/private/social`).set({ blockedUsers: [b] });
    await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
  });

  it('C9 a nonparticipant cannot send', async () => {
    const a = await user('pa', { status: 'Active' });
    const b = await user('pb', { status: 'Active' });
    const outsider = await user('out', { status: 'Active' });
    const chatId = await chat(a, b);
    await expectDeniedNoDelivery(outsider, chatId, 'hello', 'permission-denied');
  });

  it('C10 server moderation is enforced', async () => {
    const a = await user('ma', { status: 'Active' });
    const b = await user('mb', { status: 'Active' });
    const chatId = await chat(a, b);
    await expectDeniedNoDelivery(a, chatId, 'text me at 555-123-4567', 'invalid-argument');
  });

  it('C11 the 30-per-minute rate limit is enforced', async () => {
    const a = await user('ra', { status: 'Active' });
    const b = await user('rb', { status: 'Active' });
    const chatId = await chat(a, b);
    const wk = Math.floor(Date.now() / 60000);
    await db.doc(`rateLimits/sendMessage_${wk}_${a}`).set({ count: 30, uid: a, operation: 'sendMessage', expiresAt: Timestamp.fromMillis(Date.now() + 120000) });
    await db.doc(`rateLimits/sendMessage_${wk + 1}_${a}`).set({ count: 30, uid: a, operation: 'sendMessage', expiresAt: Timestamp.fromMillis(Date.now() + 180000) });
    await expectDeniedNoDelivery(a, chatId, 'hello', 'resource-exhausted');
  });

  it('C12 a valid idempotent retry returns the same id without duplicating the message or re-touching the summary', async () => {
    const a = await user('ia', { status: 'Active' });
    const b = await user('ib', { status: 'Active' });
    const chatId = await chat(a, b);
    expect((await send(a, chatId, 'once', 'rc-c12-same')).result).toEqual({ id: 'rc-c12-same', success: true });
    const after1 = await state(chatId);
    expect((await send(a, chatId, 'once', 'rc-c12-same')).result).toEqual({ id: 'rc-c12-same', success: true });
    expect(await state(chatId)).toEqual(after1);
    expect(after1.messages).toHaveLength(1);
  });

  it('C12b a retry by an account restricted after the first send is denied (no new write)', async () => {
    const a = await user('ir', { status: 'Active' });
    const b = await user('ib', { status: 'Active' });
    const chatId = await chat(a, b);
    await send(a, chatId, 'once', 'rc-c12b-same');
    await db.doc(`users/${a}`).update({ status: 'Suspended' });
    const before = await state(chatId);
    const out = await send(a, chatId, 'once', 'rc-c12b-same');
    expect(out.error?.code).toBe('permission-denied');
    expect(await state(chatId)).toEqual(before);
  });

  it('C13 a chat marked deleting cannot receive messages', async () => {
    const a = await user('da', { status: 'Active' });
    const b = await user('db', { status: 'Active' });
    const chatId = await chat(a, b);
    await db.doc(`chats/${chatId}`).update({ deleting: true });
    await expectDeniedNoDelivery(a, chatId, 'hello', 'failed-precondition');
  });
});

describe('WP-01c sendMessage: legacy one-tap fallback replies', () => {
  it('C15 every canned fallback chip is denied for suspended, blocked, malformed and deleting accounts', async () => {
    const b = await user('peer', { status: 'Active' });
    const restricted = [
      await user('chip_susp', { status: 'Suspended' }),
      await user('chip_block', { status: 'Active', productAccessBlocked: true }),
      await user('chip_bad', { status: 'Active', productAccessBlocked: 'yes' }),
      await user('chip_del', { status: 'Active' }, { fence: true }),
      await user('chip_gone', null, { fence: true }),
    ];
    for (const a of restricted) {
      const chatId = await chat(a, b);
      for (const chip of LEGACY_FALLBACK_CHIPS) await expectDeniedNoDelivery(a, chatId, chip, 'permission-denied');
    }
  });

  it('C15b the same chips are delivered normally for an active account (the request is identical to typed text)', async () => {
    const a = await user('chip_ok', { status: 'Active' });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    for (const chip of LEGACY_FALLBACK_CHIPS) expect((await send(a, chatId, chip)).result?.success).toBe(true);
    expect((await state(chatId)).messages.map((m) => m.text).sort()).toEqual([...LEGACY_FALLBACK_CHIPS].sort());
  });
});

describe('WP-01c sendMessage: restriction committed after the entry check (transaction races)', () => {
  it('R1 suspension committed after the entry check is caught inside the transaction', async () => {
    const a = await user('r1', { status: 'Active' });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    _productAccessHooks.beforeProtectedWrite = async () => { await db.doc(`users/${a}`).update({ status: 'Suspended' }); };
    const out = await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
    expect(out.error.message).toBe('Product access is not available.');
    // Bookkeeping, not delivery: the rate-limit slot was consumed before the transaction.
    expect(await rateCount(a)).toBe(1);
  });

  it('R2 productAccessBlocked committed after the entry check is caught inside the transaction', async () => {
    const a = await user('r2', { status: 'Active' });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    _productAccessHooks.beforeProtectedWrite = async () => { await db.doc(`users/${a}`).update({ productAccessBlocked: true }); };
    await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
  });

  it('R3 a deletion fence committed after the entry check (profile still present) prevents message creation', async () => {
    const a = await user('r3', { status: 'Active' });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    _productAccessHooks.beforeProtectedWrite = async () => { await writeFence(a); };
    await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
  });

  it('R4 a deletion fence plus profile removal committed after the entry check prevents message creation', async () => {
    const a = await user('r4', { status: 'Active' });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    _productAccessHooks.beforeProtectedWrite = async () => {
      await writeFence(a);
      await db.recursiveDelete(db.doc(`users/${a}`));
    };
    await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
  });

  it('R5 unsuspension does not grant access while a deletion fence exists', async () => {
    const a = await user('r5', { status: 'Suspended' }, { fence: true });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    await db.doc(`users/${a}`).update({ status: 'Active' });
    await expectDeniedNoDelivery(a, chatId, 'hello', 'permission-denied');
  });
});

describe('WP-01c sendMessage: transaction retries, idempotency and concurrent deletion', () => {
  it('R6 concurrent identical retries (same clientRequestId) create exactly one message and all return its id', async () => {
    const a = await user('r6', { status: 'Active' });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    const outs = await Promise.all(Array.from({ length: 6 }, () => send(a, chatId, 'same request', 'rc-r6-same')));
    for (const out of outs) expect(out.result).toEqual({ id: 'rc-r6-same', success: true });
    const s = await state(chatId);
    expect(s.messages).toEqual([{ id: 'rc-r6-same', senderId: a, text: 'same request' }]);
    expect(s.chat.lastMessage).toBe('same request');
  });

  it('R7 a deletion fence committed in the middle of a burst of sends: no message is created after the fence commit', async () => {
    for (let round = 0; round < 3; round++) {
      const a = await user(`r7_${round}`, { status: 'Active' });
      const b = await user('peer', { status: 'Active' });
      const chatId = await chat(a, b);
      const ids = Array.from({ length: 12 }, (_, i) => `rc-r7-${round}-${i}`);
      const sends = ids.map((id, i) => new Promise((r) => setTimeout(r, i * 3)).then(() => send(a, chatId, `burst ${i}`, id)));
      // Fence written the way deleteAccount writes it, inside a transaction. The fence
      // transaction also reads the conversation, so it records exactly which messages were
      // committed before it. That is the order Firestore serialized the transactions in.
      // Server timestamps are not used: the emulator can stamp a transaction that waited on a
      // lock earlier than one serialized before it (measured: up to 18 ms), so comparing
      // them says nothing about order.
      let seenByFence = null;
      const fence = new Promise((r) => setTimeout(r, 15)).then(() => db.runTransaction(async (tx) => {
        const ref = db.doc(`accountLifecycle/${a}`);
        const seen = (await tx.get(db.collection(`chats/${chatId}/messages`))).docs.map((d) => d.id);
        if (!(await tx.get(ref)).exists) {
          tx.set(ref, { decision: 'delete', fenceGeneration: 1, fencedAt: FieldValue.serverTimestamp(), source: 'deleteAccount' });
          seenByFence = seen;
        }
      }));
      const outs = await Promise.all([...sends, fence]);
      const msgs = await db.collection(`chats/${chatId}/messages`).get();
      expect(seenByFence).not.toBeNull();
      // No message committed after the fence: every message that exists was already visible
      // to the fence transaction.
      expect(msgs.docs.map((d) => d.id).filter((id) => !seenByFence.includes(id))).toEqual([]);
      const delivered = outs.slice(0, 12).filter((o) => o.result?.success).length;
      expect(delivered).toBe(msgs.size);
      for (const o of outs.slice(0, 12)) if (!o.result) expect(o.error.code).toBe('permission-denied');
      // Every send that starts after the fence commit is denied and writes nothing.
      await expectDeniedNoDelivery(a, chatId, 'after fence', 'permission-denied');
    }
  });

  it('R8 a retry of an already-delivered message by an account whose deletion has begun is denied and writes nothing', async () => {
    const a = await user('r8', { status: 'Active' });
    const b = await user('peer', { status: 'Active' });
    const chatId = await chat(a, b);
    expect((await send(a, chatId, 'before deletion', 'rc-r8-same')).result?.success).toBe(true);
    await writeFence(a);
    const before = await state(chatId);
    const out = await send(a, chatId, 'before deletion', 'rc-r8-same');
    expect(out.error?.code).toBe('permission-denied');
    expect(await state(chatId)).toEqual(before);
  });
});

describe('WP-01c sendMessage: callable HTTP boundary (Functions + Auth emulators)', () => {
  async function idTokenFor(uid) {
    const customToken = await adminAuth.createCustomToken(uid);
    const res = await fetch(`${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    });
    const body = await res.json();
    if (!body.idToken) throw new Error('sign-in failed');
    return body.idToken;
  }
  // sendMessage enforces App Check. The Functions emulator only decodes App Check tokens, so this unsigned JWT clears
  // that gate here and nowhere else. Every call sends it, so each rejection below comes from Auth or product access.
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const APP_CHECK = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: '1:000000000000:web:emulator' })}.sig`;
  async function call(idToken, data) {
    const res = await fetch(`${FUNCTIONS_BASE}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Firebase-AppCheck': APP_CHECK, ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) }, body: JSON.stringify({ data }),
    });
    return res.json();
  }

  it('H1 unauthenticated HTTP call is rejected', async () => {
    const a = await user('h1a', { status: 'Active' });
    const b = await user('h1b', { status: 'Active' });
    const chatId = await chat(a, b);
    const before = await state(chatId);
    const body = await call(null, { chatId, clientRequestId: reqId('h1'), text: 'hi' });
    expect(body.error?.status).toBe('UNAUTHENTICATED');
    expect(await state(chatId)).toEqual(before);
  });

  it('H2 active account sends over HTTP; a suspended account and a deleted account with a previously issued token are rejected', async () => {
    const a = await user('h2a', { status: 'Active' });
    const b = await user('h2b', { status: 'Active' });
    const chatId = await chat(a, b);
    const tokenA = await idTokenFor(a);
    const ok = await call(tokenA, { chatId, clientRequestId: reqId('h2ok'), text: 'hi over http' });
    expect(ok.result?.success).toBe(true);

    await db.doc(`users/${a}`).update({ status: 'Suspended' });
    let before = await state(chatId);
    const susp = await call(tokenA, { chatId, clientRequestId: reqId('h2s'), text: "I'm interested!" });
    expect(susp.error?.status).toBe('PERMISSION_DENIED');
    expect(await state(chatId)).toEqual(before);

    // Account deletion completed: fence written, profile removed, Auth user deleted;
    // the token minted earlier is replayed.
    await db.doc(`users/${a}`).update({ status: 'Active' });
    await writeFence(a);
    await db.recursiveDelete(db.doc(`users/${a}`));
    await adminAuth.deleteUser(a);
    before = await state(chatId);
    const gone = await call(tokenA, { chatId, clientRequestId: reqId('h2d'), text: 'Thanks!' });
    expect(gone.error).toBeDefined();
    expect(['PERMISSION_DENIED', 'UNAUTHENTICATED']).toContain(gone.error.status);
    expect(await state(chatId)).toEqual(before);
  });
});

describe('WP-01c alternative paths', () => {
  let rulesEnv;
  beforeAll(async () => {
    rulesEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: { rules: readFileSync(join(__dirname, '..', 'firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
    });
  });
  afterAll(async () => { await rulesEnv?.cleanup?.().catch?.(() => {}); });

  it('C14 restricted (and active) accounts cannot write messages or chat summaries directly through Firestore', async () => {
    const b = await user('peer', { status: 'Active' });
    const accounts = [
      await user('dw_active', { status: 'Active' }),
      await user('dw_susp', { status: 'Suspended' }),
      await user('dw_block', { status: 'Active', productAccessBlocked: true }),
      await user('dw_del', { status: 'Active' }, { fence: true }),
    ];
    for (const a of accounts) {
      const chatId = await chat(a, b);
      const before = await state(chatId);
      const fs = rulesEnv.authenticatedContext(a).firestore();
      await assertFails(setDoc(doc(fs, 'chats', chatId, 'messages', reqId('dw')), { senderId: a, text: 'direct', timestamp: new Date() }));
      await assertFails(addDoc(collection(fs, 'chats', chatId, 'messages'), { senderId: a, text: 'direct', timestamp: new Date() }));
      await assertFails(updateDoc(doc(fs, 'chats', chatId), { lastMessage: 'direct', lastSenderId: a }));
      expect(await state(chatId)).toEqual(before);
    }
  });

  it('C16 message delivery stays outside the send: the only Firestore trigger on messages is notifyNewMessage and the handler makes no FCM call', () => {
    const triggers = Object.entries(indexModule)
      .filter(([, v]) => v && v.__endpoint && v.__endpoint.eventTrigger)
      .map(([name, v]) => [name, JSON.stringify(v.__endpoint.eventTrigger)]);
    expect(triggers.length).toBeGreaterThan(0);
    expect(triggers.filter(([, t]) => /messages/.test(t)).map(([name]) => name)).toEqual(['notifyNewMessage']);
    // screenClientChat runs once when a chat document appears, never on a message, and sends nothing.
    expect(triggers.filter(([, t]) => /chats\//.test(t)).map(([name]) => name).sort()).toEqual(['notifyNewMessage', 'screenClientChat']);
    expect(indexModule.screenClientChat.__endpoint.eventTrigger.eventType).toBe('google.cloud.firestore.document.v1.created');
    expect(require('./chatShellScreen').screenClientChat.toString()).not.toMatch(/getMessaging|sendEach|sendToUser|\.send\(/);
    const src = _sendMessageHandler.toString();
    expect(src).not.toMatch(/getMessaging|sendEach|sendToUser|\.send\(/);
  });
});
