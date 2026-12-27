'use strict';

/**
 * Integration tests for the deleteAccount callable.
 *
 * Prerequisites (one-time):
 *   npm run install:functions
 *
 * Run via:
 *   npm run test:functions
 *
 * Emulators required: functions (5001), firestore (8080), auth (9099), storage (9199)
 *
 * Two test mechanisms are used:
 *
 * HTTP (most tests): calls the Functions emulator endpoint with a real JWT obtained
 * from the Auth emulator. Exercises the full HTTP/callable stack.
 *
 * Direct handler (auth and failure tests): calls deleteAccount.run() with an
 * injected CallableRequest. Bypasses HTTP and JWT validation so we can supply
 * arbitrary auth claims (stale auth_time, null, undefined) and monkey-patch
 * Admin SDK singletons to inject step-level failures.
 *
 * The Auth emulator cannot issue JWTs with a past auth_time without waiting 600+ s,
 * so stale-auth and missing-auth tests MUST use the direct handler.
 *
 * Step-level failure tests (FN-14) use direct handler + monkey-patch on the
 * Firestore singleton to force a step throw and verify Auth is never reached.
 * This covers Firestore step failure; Storage and anonymization failures follow
 * the identical step() control-flow pattern and are covered by the same invariant.
 */

const { initializeApp, getApps } = require('firebase-admin/app');
const { getFirestore, Timestamp, FieldValue } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');

// Load the functions module — triggers initializeApp() for the default Firebase app.
// env vars (FIRESTORE_EMULATOR_HOST etc.) are set by firebase emulators:exec, so
// the default app connects to emulators. Must come after named test-app creation.
// (Named and default apps coexist; no conflict.)
let deleteAccount, setStaffRole;
try {
    ({ deleteAccount, setStaffRole } = require('./index.js'));
} catch (e) {
    // If the module fails to load (missing node_modules), direct-handler tests
    // will be skipped by the null-guard in callDirect.
    console.warn('[integration] Could not load ./index.js for direct-handler tests:', e.message);
}

const { requireEmulatorProjectId } = require('./emulatorProjectId');
const PROJECT_ID = requireEmulatorProjectId();
const REGION = 'us-central1';
const FUNCTIONS_HOST = process.env.FIREBASE_FUNCTIONS_EMULATOR_HOST || '';
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(FUNCTIONS_HOST) || FUNCTIONS_HOST.endsWith(':5001')) {
    throw new Error('deleteAccount integration requires an explicit isolated Functions emulator host');
}
const FUNCTIONS_BASE = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/${REGION}`;
const AUTH_EMULATOR = process.env.FIREBASE_AUTH_EMULATOR_HOST
    ? `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`
    : 'http://localhost:9099';
const APP_NAME = '__deleteAccount_intg__';

// Named app avoids conflicts with any other admin SDK usage in the test process
const testApp =
    getApps().find(a => a.name === APP_NAME) ??
    initializeApp({ projectId: PROJECT_ID }, APP_NAME);

const db = getFirestore(testApp);
const adminAuth = getAuth(testApp);

// Storage: in production FIREBASE_CONFIG supplies the default bucket. In this
// vitest process (direct-handler tests) the default app has no storageBucket,
// so getStorage().bucket() would throw — which the old .catch(() => {})
// silently swallowed. Bind the default app's no-arg bucket() to the emulator
// default bucket so Storage cleanup is genuinely exercised.
const { getStorage } = require('firebase-admin/storage');
const STORAGE_BUCKET = `${PROJECT_ID}.appspot.com`;
const testBucket = getStorage(testApp).bucket(STORAGE_BUCKET);
const defaultStorage = getStorage();
const origDefaultBucket = defaultStorage.bucket.bind(defaultStorage);
defaultStorage.bucket = (name) => origDefaultBucket(name ?? STORAGE_BUCKET);

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function callDeleteAccount(idToken, data = {}) {
    const res = await fetch(`${FUNCTIONS_BASE}/deleteAccount`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        },
        body: JSON.stringify({ data }),
    });
    return res.json();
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

async function nukeTestData(uid) {
    await Promise.all([
        adminAuth.deleteUser(uid).catch(() => {}),
        db.recursiveDelete(db.doc(`users/${uid}`)).catch(() => {}),
        db.doc(`accountDeletionJobs/${uid}`).delete().catch(() => {}),
    ]);
}

async function queryDelete(query) {
    const snap = await query.get();
    if (snap.empty) return;
    for (let i = 0; i < snap.docs.length; i += 499) {
        const batch = db.batch();
        snap.docs.slice(i, i + 499).forEach(d => batch.delete(d.ref));
        await batch.commit();
    }
}

async function cleanupSideEffects(uid) {
    await Promise.all([
        queryDelete(db.collection('usernames').where('uid', '==', uid)),
        queryDelete(db.collection('spotFeedback').where('userId', '==', uid)),
        queryDelete(db.collection('spots').where('finderId', '==', uid)),
        queryDelete(db.collection('spots').where('interestedUserId', '==', uid)),
        queryDelete(db.collection('spotNotifications').where('targetUserId', '==', uid)),
        queryDelete(db.collection('reports').where('reporterId', '==', uid)),
        queryDelete(db.collection('moderationLog').where('userId', '==', uid)),
        (async () => {
            const snap = await db.collection('chats').where('participants', 'array-contains', uid).get();
            await Promise.all(snap.docs.map(d => db.recursiveDelete(d.ref)));
        })(),
    ]);
}

// Seed n docs into a collection — batches at 499.
async function seedDocs(collectionPath, n, fields) {
    let batch = db.batch();
    let count = 0;
    for (let i = 0; i < n; i++) {
        batch.set(db.collection(collectionPath).doc(), { _testDoc: true, ...fields });
        count++;
        if (count === 499 || i === n - 1) {
            await batch.commit();
            batch = db.batch();
            count = 0;
        }
    }
}

async function countDocs(collectionPath, field, uid) {
    const snap = await db.collection(collectionPath).where(field, '==', uid).get();
    return snap.size;
}

/**
 * Direct handler call — bypasses HTTP and JWT validation.
 * Allows injecting arbitrary auth_time values (undefined, null, stale, fresh).
 * authTime accepts: undefined (missing), null (explicit null), or an epoch-seconds number.
 * Requires deleteAccount to be loaded at file top; throws if not.
 */
function callDirect(uid, authTime) {
    if (!deleteAccount) throw new Error('deleteAccount not loaded — check functions/index.js require');
    const NOW = Math.floor(Date.now() / 1000);
    return deleteAccount.run({
        data: {},
        auth: {
            uid,
            token: {
                uid,
                auth_time: authTime,
                iss: `https://securetoken.google.com/${PROJECT_ID}`,
                aud: PROJECT_ID,
                sub: uid,
                iat: NOW - 30,
                exp: NOW + 3600,
            },
        },
        rawRequest: {},
    });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('deleteAccount — the account the request names', () => {
    const uid = 'expecteduid-signed-in';
    afterEach(() => nukeTestData(uid));

    it('deletes nothing when the request is signed in as another account', async () => {
        const idToken = await signInUser(uid);

        const body = await callDeleteAccount(idToken, { expectedUid: 'expecteduid-asked-for' });

        expect(body.error).toMatchObject({ status: 'PERMISSION_DENIED', message: 'account_mismatch' });
        expect(body.error.details).toBeUndefined();
        expect((await db.doc(`accountDeletionJobs/${uid}`).get()).exists).toBe(false);
        await expect(adminAuth.getUser(uid)).resolves.toMatchObject({ uid });
    });

    it('deletes the account when the request names it', async () => {
        const idToken = await signInUser(uid);

        const body = await callDeleteAccount(idToken, { expectedUid: uid });

        expect(body.error).toBeUndefined();
        await expect(adminAuth.getUser(uid)).rejects.toMatchObject({ code: 'auth/user-not-found' });
    });
});


describe('deleteAccount — Functions emulator integration', () => {
    let uid;

    beforeEach(() => {
        // Unique UID per test — avoids cross-test state collisions
        uid = `td_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    });

    afterEach(async () => {
        await nukeTestData(uid);
        await cleanupSideEffects(uid);
    });

    // ── Authentication and lock ───────────────────────────────────────────────

    it('FN-01: rejects unauthenticated call', async () => {
        const resp = await callDeleteAccount(null);
        expect(resp.error?.status).toBe('UNAUTHENTICATED');
    });

    // ── Auth claim tests (direct handler) ────────────────────────────────────
    // The Auth emulator cannot issue JWTs with a past auth_time without waiting 600+ s,
    // so these three cases use deleteAccount.run() with injected token claims.

    it('FN-02a: rejects stale auth_time (700 s ago) via direct handler', async () => {
        const staleTime = Math.floor(Date.now() / 1000) - 700;
        await expect(callDirect(uid, staleTime))
            .rejects.toMatchObject({ code: 'failed-precondition' });
    });

    it('FN-02b: rejects undefined auth_time — NaN-bypass prevented by !authTime guard', async () => {
        // Before fix: (Date.now()/1000) - undefined = NaN > 600 = false → bypass.
        // The !authTime guard closes this: undefined is now explicitly rejected.
        await expect(callDirect(uid, undefined))
            .rejects.toMatchObject({ code: 'failed-precondition' });
    });

    it('FN-02c: rejects null auth_time via direct handler', async () => {
        await expect(callDirect(uid, null))
            .rejects.toMatchObject({ code: 'failed-precondition' });
    });

    it('FN-03: rejects second caller when a fresh lease is active', async () => {
        // Pre-seed a running job with a fresh (non-expired) lease
        await db.doc(`accountDeletionJobs/${uid}`).set({
            state: 'running',
            leaseAt: Timestamp.now(),
            startedAt: Timestamp.now(),
            currentStep: 'userDoc',
            lastError: null,
            attemptNumber: 1,
            steps: {},
        });
        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.error?.status).toBe('ALREADY_EXISTS');
    });

    it('FN-04: returns alreadyCompleted for an already-finished job', async () => {
        // Pre-seed completed job — function exits before Auth deletion
        await db.doc(`accountDeletionJobs/${uid}`).set({
            state: 'completed',
            completedAt: Timestamp.now(),
            startedAt: Timestamp.now(),
            leaseAt: Timestamp.now(),
            currentStep: null,
            attemptNumber: 1,
            steps: {},
        });
        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.result?.alreadyCompleted).toBe(true);
    });

    it('FN-05: recovers a stale (expired) lease and completes the job', async () => {
        const stale = Timestamp.fromMillis(Date.now() - 700_000);
        await db.doc(`accountDeletionJobs/${uid}`).set({
            state: 'running',
            leaseAt: stale,
            startedAt: stale,
            currentStep: null,
            lastError: null,
            attemptNumber: 1,
            steps: {},
        });

        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.result?.success).toBe(true);

        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        expect(job?.state).toBe('completed');
        expect(job?.attemptNumber).toBe(2);
    });

    it('FN-06: data.uid in the request payload does not affect which account is deleted', async () => {
        const otherUid = `other_${uid.slice(0, 20)}`;
        await adminAuth.createUser({ uid: otherUid }).catch(() => {});

        const idToken = await signInUser(uid);
        // Pass a different uid in data — handler must ignore it and act on auth.uid only
        await callDeleteAccount(idToken, { uid: otherUid });

        // otherUid must still exist (was not deleted)
        const still = await adminAuth.getUser(otherUid).catch(() => null);
        expect(still).not.toBeNull();

        await adminAuth.deleteUser(otherUid).catch(() => {});
    });

    // ── Retry and idempotency ─────────────────────────────────────────────────

    it('FN-07: retries from a failed job and skips already-done steps', async () => {
        // Simulate a job that previously completed userDoc and usernames, then failed on parkingSessions
        const stale = Timestamp.fromMillis(Date.now() - 700_000);
        await db.doc(`accountDeletionJobs/${uid}`).set({
            state: 'failed',
            leaseAt: stale,
            startedAt: stale,
            currentStep: null,
            lastError: 'parkingSessions: connection reset',
            attemptNumber: 1,
            steps: { userDoc: 'done', usernames: 'done' },
        });

        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.result?.success).toBe(true);

        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        // Previously-done steps must remain 'done'
        expect(job?.steps?.userDoc).toBe('done');
        expect(job?.steps?.usernames).toBe('done');
        expect(job?.state).toBe('completed');
        expect(job?.attemptNumber).toBe(2);
    });

    it('FN-07b: the job says what was removed (BC-09)', async () => {
        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.result?.success).toBe(true);
        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        expect(job.status).toBe('complete');
        expect(job.stepsDone).toEqual(expect.arrayContaining(['publicProfile', 'userDoc', 'reports', 'authUser']));
    });

    it('FN-07c: an error says how far deletion had got (BC-09)', async () => {
        await db.doc(`accountDeletionJobs/${uid}`).set({
            state: 'running', leaseAt: Timestamp.now(), startedAt: Timestamp.now(), steps: { userDoc: 'done' },
        });
        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.error?.status).toBe('ALREADY_EXISTS');
        expect(resp.error?.details).toEqual({ status: 'partial', stepsDone: ['userDoc'] });
    });

    // ── Golden path ───────────────────────────────────────────────────────────

    it('FN-08: full deletion — all linked collections cleaned, Auth deleted, job completed', async () => {
        // Seed representative documents across every collection the function touches
        await db.doc(`users/${uid}`).set({ displayName: 'Test', uid });
        await db.doc(`users/${uid}/private/account`).set({ email: 'test@example.com' });

        const unameRef = db.collection('usernames').doc(`u_${uid}`);
        await unameRef.set({ uid, username: `u_${uid}` });

        const sessRef = db.doc(`parkingSessions/${uid}`);
        await sessRef.set({ uid, active: true });

        const avRef = db.doc(`avatarModeration/${uid}`);
        await avRef.set({ uid, status: 'approved' });

        const evRef = db.doc(`emailVerificationCodes/${uid}`);
        await evRef.set({ uid, code: '123456' });

        const driverFbRef = db.collection('spotFeedback').doc();
        await driverFbRef.set({ userId: uid, spotId: 's1', outcome: 'success' });

        const finderFbRef = db.collection('spotFeedback').doc();
        await finderFbRef.set({ finderId: uid, spotId: 's2', address: '10 Main St', outcome: 'success' });

        const notifRef = db.collection('spotNotifications').doc();
        await notifRef.set({ targetUserId: uid, type: 'ping', senderId: 'other' });

        const spotRef = db.collection('spots').doc();
        await spotRef.set({ finderId: uid, status: 'available', lat: 40, lng: -74 });

        const claimRef = db.collection('spots').doc();
        await claimRef.set({
            interestedUserId: uid,
            interestedUserName: 'Test',
            interestedUserVehicleColor: 'red',
            interestedUserVehicleType: 'sedan',
            interestedUserVehicleBrand: 'Honda',
            interestedUserTitle: 'Newcomer',
            status: 'interested',
            // Rules require a timestamp expiresAt on every Ping; a live claim
            // on an unexpired Ping is reopened (S4 t695u).
            expiresAt: Timestamp.fromMillis(Date.now() + 30 * 60_000),
        });

        // Malformed legacy row with no readable expiresAt: identity removed,
        // claim cleared, but never reopened (fail closed, S4 t695u).
        const claimNoExpiryRef = db.collection('spots').doc();
        await claimNoExpiryRef.set({
            interestedUserId: uid,
            interestedUserName: 'Test',
            status: 'interested',
            claimState: 'heading',
        });

        const chatRef = db.collection('chats').doc();
        await chatRef.set({ participants: [uid, 'peer-uid'], createdAt: Timestamp.now() });
        const msgRef = db.doc(`chats/${chatRef.id}/messages/m1`);
        await msgRef.set({ senderId: uid, text: 'hello', timestamp: Timestamp.now() });

        const reportRef = db.collection('reports').doc();
        await reportRef.set({ reporterId: uid, type: 'spam', reason: 'test', status: 'pending' });

        const modRef = db.collection('moderationLog').doc();
        await modRef.set({ userId: uid, text: 'some content', action: 'flagged' });

        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.result?.success).toBe(true);

        // Deletions
        expect((await db.doc(`users/${uid}`).get()).exists).toBe(false);
        expect((await db.doc(`users/${uid}/private/account`).get()).exists).toBe(false);
        expect((await unameRef.get()).exists).toBe(false);
        expect((await sessRef.get()).exists).toBe(false);
        expect((await avRef.get()).exists).toBe(false);
        expect((await evRef.get()).exists).toBe(false);
        expect((await driverFbRef.get()).exists).toBe(false);
        expect((await notifRef.get()).exists).toBe(false);
        expect((await spotRef.get()).exists).toBe(false);
        expect((await chatRef.get()).exists).toBe(false);
        expect((await msgRef.get()).exists).toBe(false);

        // Anonymizations
        const finderFb = (await finderFbRef.get()).data();
        expect(finderFb).toBeDefined();
        expect(finderFb?.finderId).toBeUndefined();
        expect(finderFb?.address).toBe('[removed]');

        const claim = (await claimRef.get()).data();
        expect(claim?.interestedUserId).toBeUndefined();
        expect(claim?.interestedUserName).toBeUndefined();
        expect(claim?.status).toBe('available');

        const claimNoExpiry = (await claimNoExpiryRef.get()).data();
        expect(claimNoExpiry?.interestedUserId).toBeUndefined();
        expect(claimNoExpiry?.interestedUserName).toBeUndefined();
        expect(claimNoExpiry?.claimState).toBeNull();
        expect(claimNoExpiry?.status).toBe('interested');
        // Policy N (t699u): expiry normalized to the commit's server time with audit markers.
        expect(claimNoExpiry?.expiresAt).toBeInstanceOf(Timestamp);
        expect(claimNoExpiry?.expiresAt.isEqual(claimNoExpiry?.expiryRepairedAt)).toBe(true);
        expect(claimNoExpiry?.expiryRepairReason).toBe('deleted_claimer_malformed_expiry');

        const report = (await reportRef.get()).data();
        expect(report?.reporterId).toBe('[deleted]');
        expect(report?.reporterDeletedAt).toBeDefined();

        const mod = (await modRef.get()).data();
        expect(mod?.userId).toBe('[deleted]');
        expect(mod?.text).toBe('[removed]');

        // Auth deleted
        const authRecord = await adminAuth.getUser(uid).catch(() => null);
        expect(authRecord).toBeNull();

        // Job state
        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        expect(job?.state).toBe('completed');
        expect(job?.completedAt).toBeDefined();
        expect(job?.steps?.spotsAsClaimer).toBe('done');
        expect((await db.doc(`users/${uid}/activeIncomingClaims/current`).get()).exists).toBe(false);
    }, 60000);

    it('FN-09: completes without error when all optional singletons are absent', async () => {
        // No documents created — function must handle all-missing data gracefully
        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        // success OR alreadyCompleted are both acceptable (latter if job was pre-existing)
        expect(resp.result?.success ?? resp.result?.alreadyCompleted).toBeTruthy();
        expect(resp.error).toBeUndefined();
    });

    it('FN-09b: spotsAsClaimer releases only ACTIVE claims; terminal/handoff history keeps its state', async () => {
        const future = Timestamp.fromMillis(Date.now() + 3600_000);
        const past = Timestamp.fromMillis(Date.now() - 3600_000);
        const ident = {
            interestedUserId: uid, interestedUserName: 'Test', interestedUserVehicleColor: 'red',
            interestedUserVehicleType: 'sedan', interestedUserVehicleBrand: 'Honda', interestedUserTitle: 'Newcomer',
        };
        const col = db.collection('spots');
        const active = col.doc(); const activeExpired = col.doc(); const arrived = col.doc();
        const occupied = col.doc(); const expiredHist = col.doc(); const otherClaimer = col.doc();
        await active.set({ finderId: 'f1', ...ident, status: 'interested', claimState: 'en_route',
            claimStartedAt: Timestamp.now(), etaMinutes: 5, expiresAt: future });
        await activeExpired.set({ finderId: 'f1', ...ident, status: 'interested', claimState: 'en_route', expiresAt: past });
        await arrived.set({ finderId: 'f1', ...ident, status: 'interested', claimState: 'arrived_pending_outcome', expiresAt: future });
        await occupied.set({ finderId: 'f1', ...ident, status: 'occupied', claimState: 'arrived_pending_outcome', expiresAt: future });
        await expiredHist.set({ finderId: 'f1', ...ident, status: 'expired', expiresAt: past });
        await otherClaimer.set({ finderId: 'f1', ...ident, interestedUserId: 'someone_else', status: 'interested', expiresAt: future });

        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.result?.success).toBe(true);

        const identityKeys = Object.keys(ident);
        const noIdentity = (d) => identityKeys.forEach(k => expect(d?.[k]).toBeUndefined());

        const a = (await active.get()).data();
        noIdentity(a); expect(a.status).toBe('available'); expect(a.claimState).toBeNull();
        expect(a.claimStartedAt).toBeNull(); expect(a.etaMinutes).toBeNull();

        const ae = (await activeExpired.get()).data();
        noIdentity(ae); expect(ae.status).toBe('interested'); expect(ae.claimState).toBeNull(); // never reopened

        const ar = (await arrived.get()).data();
        noIdentity(ar); expect(ar.status).toBe('interested'); expect(ar.claimState).toBe('arrived_pending_outcome');

        const oc = (await occupied.get()).data();
        noIdentity(oc); expect(oc.status).toBe('occupied'); expect(oc.claimState).toBe('arrived_pending_outcome');

        const ex = (await expiredHist.get()).data();
        noIdentity(ex); expect(ex.status).toBe('expired');

        const other = (await otherClaimer.get()).data();
        expect(other.interestedUserId).toBe('someone_else'); expect(other.status).toBe('interested');

        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        expect(job?.state).toBe('completed');
        expect(job?.steps?.spotsAsClaimer).toBe('done');
        expect((await db.doc(`users/${uid}/activeIncomingClaims/current`).get()).exists).toBe(false);
        expect(await adminAuth.getUser(uid).catch(() => null)).toBeNull();

        await Promise.all([active, activeExpired, arrived, occupied, expiredHist, otherClaimer].map(r => r.delete()));
    }, 60000);

    // ── Pagination ────────────────────────────────────────────────────────────

    it('FN-10: cursor pagination deletes 501 spotFeedback docs (>1 page at 499 limit)', async () => {
        await seedDocs('spotFeedback', 501, { userId: uid, spotId: 'x', outcome: 'success' });

        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.result?.success).toBe(true);

        expect(await countDocs('spotFeedback', 'userId', uid)).toBe(0);
    }, 120000);

    it('FN-11: cursor pagination deletes 1001 spotFeedback docs (>2 pages at 499 limit)', async () => {
        await seedDocs('spotFeedback', 1001, { userId: uid, spotId: 'x', outcome: 'success' });

        const idToken = await signInUser(uid);
        const resp = await callDeleteAccount(idToken);
        expect(resp.result?.success).toBe(true);

        expect(await countDocs('spotFeedback', 'userId', uid)).toBe(0);
    }, 120000);

    // ── Error redaction ───────────────────────────────────────────────────────

    it('FN-12: job lastError contains no raw PII patterns after a retry attempt', async () => {
        // Pre-seed a failed job whose lastError intentionally contains PII
        // (simulating what would happen if the old code wrote unsanitized errors)
        const stale = Timestamp.fromMillis(Date.now() - 700_000);
        await db.doc(`accountDeletionJobs/${uid}`).set({
            state: 'failed',
            leaseAt: stale,
            startedAt: stale,
            currentStep: null,
            lastError: 'userDoc: user@example.com — +12025551234 unreachable',
            attemptNumber: 1,
            steps: {},
        });

        const idToken = await signInUser(uid);
        await callDeleteAccount(idToken); // retry

        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        if (job?.state === 'failed' && job?.lastError) {
            // Function-generated lastError must be sanitized
            expect(job.lastError).not.toMatch(/\S+@\S+\.\S+/);
            expect(job.lastError).not.toMatch(/\+?[0-9]{10,}/);
        }
        // If the retry succeeded, lastError is cleared — also acceptable
    });

    // ── Auth user already missing ─────────────────────────────────────────────

    it('FN-13: returns success when Auth user is already absent at final deletion step', async () => {
        // Pre-seed a job where every data-cleanup step is already done.
        // The function will skip all steps and proceed to deleteUser(uid),
        // which will get auth/user-not-found → the handler marks it completed anyway.
        //
        // The Auth user must exist at JWT validation time, so we sign in first,
        // then delete the user, then re-use the (now-orphaned) JWT. The Functions
        // emulator may or may not re-validate the JWT; if it rejects it, this test
        // becomes unauthenticated, which still passes (it doesn't throw unhandled).
        const stale = Timestamp.fromMillis(Date.now() - 700_000);
        await db.doc(`accountDeletionJobs/${uid}`).set({
            state: 'failed',
            leaseAt: stale,
            startedAt: stale,
            currentStep: null,
            lastError: null,
            attemptNumber: 1,
            steps: {
                userDoc: 'done', usernames: 'done', parkingSessions: 'done',
                avatarModeration: 'done', emailVerificationCodes: 'done',
                spotFeedbackAsDriver: 'done', spotFeedbackAsFinder: 'done',
                spotNotifications: 'done', spotsAsFinder: 'done', spotsAsClaimer: 'done',
                chats: 'done', reports: 'done', moderationLog: 'done', storage: 'done',
            },
        });

        const idToken = await signInUser(uid);
        // Delete the Auth user before calling the function
        await adminAuth.deleteUser(uid).catch(() => {});

        const resp = await callDeleteAccount(idToken);

        // Either the emulator rejects the JWT (UNAUTHENTICATED) or the function
        // handles auth/user-not-found and returns success — both are correct.
        const isAuthRejected = resp.error?.status === 'UNAUTHENTICATED';
        const isSuccessful = resp.result?.success === true;
        expect(isAuthRejected || isSuccessful).toBe(true);
    });

    // ── Auth preservation on step failure ─────────────────────────────────────

    it('FN-14: Auth is NOT deleted when a required step throws mid-deletion', async () => {
        if (!deleteAccount) {
            console.warn('Skipping FN-14: functions/index.js failed to load');
            return;
        }

        await adminAuth.createUser({ uid }).catch(() => {});

        // getFirestore() (no args) returns the default-app Firestore singleton —
        // the same object captured as `db` inside functions/index.js when it was
        // required at file top. Patching recursiveDelete here therefore affects
        // every db.recursiveDelete() call inside the handler.
        const fnDb = getFirestore();
        const origRecursiveDelete = fnDb.recursiveDelete.bind(fnDb);
        fnDb.recursiveDelete = async () => {
            throw new Error('injected Firestore failure for FN-14');
        };

        let caughtError;
        try {
            await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        } catch (err) {
            caughtError = err;
        } finally {
            fnDb.recursiveDelete = origRecursiveDelete;
        }

        // Handler must have thrown from the failed step
        expect(caughtError).toBeDefined();
        expect(caughtError?.code).toBe('internal');

        // Auth user must still exist — deleteUser is only reached after all steps pass
        const authRecord = await adminAuth.getUser(uid).catch(() => null);
        expect(authRecord).not.toBeNull();

        // Job must be in 'failed' state; lastError identifies the step
        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        expect(job?.state).toBe('failed');
        expect(job?.lastError).toMatch(/userDoc/);
    });
});

/**
 * Admin-lockout safety (DA-*) — deleteAccount now shares adminRoleLock/singleton
 * with setStaffRole so account deletion is serialized against every admin-role
 * mutation, not just deletions that already looked admin-relevant when the call
 * started. Every deleteAccount call acquires this lock. The logical identity
 * remains `delete_${uid}`, but each invocation owns the lock with its own id.
 * A second live call cannot renew or release that lock. Crash recovery waits
 * for lease expiry. The lock is held across the
 * entire destructive lifecycle, and — only if the target currently has
 * customClaims.role === 'admin' — runs the same exhaustive paginated
 * last-admin scan setStaffRole and reconcileLegacyAdminSingleton use before
 * any Firestore/Storage/Auth destruction begins.
 *
 * Mapping to the full DA-1..28 checklist: DA-1 ≡ FN-01 (unauthenticated
 * rejected), DA-2 ≡ FN-08 (ordinary full deletion baseline), DA-3 ≡ FN-06
 * (target derives only from request.auth.uid), DA-19 ≡ FN-07 (partial-cleanup
 * retry), DA-21 ≡ FN-13 (already-deleted Auth user retry) — not duplicated
 * here. DA-24/25/26 (setStaffRole/bootstrapAdmin/reconcileLegacyAdminSingleton
 * suites unaffected) are verified by the full functions-gate run, not as
 * cases in this file.
 *
 *   DA-4:  sole active admin deletion rejected
 *   DA-5:  rejection happens before ANY destructive Firestore/Storage/Auth work
 *   DA-6:  admin may delete self when another active admin exists
 *   DA-7:  a disabled admin does not count as another active admin
 *   DA-8:  pagination finds another admin beyond the first Auth listUsers page
 *   DA-9:  pagination proves no other admin exists beyond the first page and blocks
 *   DA-10: concurrent two-admin self-deletion cannot produce zero admins
 *   DA-11: deleteAccount vs setStaffRole demotion cannot produce zero admins
 *   DA-12: deleteAccount vs setStaffRole promotion of the deleting target is serialized safely
 *   DA-13: an externally-held valid lock blocks deleteAccount from proceeding
 *   DA-14: deleteAccount's own failed acquire never corrupts another operation's lock
 *   DA-15: (see comment at its definition — proven jointly with DA-16, not a separate live-timing test)
 *   DA-16: ownership loss prevents getAuth().deleteUser() from ever being reached
 *   DA-17: a crashed deletion's lock is recoverable once its lease genuinely expires
 *   DA-18: non-admin deletion remains retry/idempotency compatible under the new lock wrapping
 *   DA-20: an Auth-deletion failure still preserves truthful retry behavior under the new lock wrapping
 *   DA-22: bootstrap singleton is never touched by account deletion
 *   DA-23: deleting a historical bootstrap owner (with another active admin) does not reopen bootstrap
 *   DA-27: logs contain no sensitive identity during admin-safety rejection or lock activity
 *   DA-28: only clean HttpsError codes reach the client, never raw Admin SDK codes
 */
describe('deleteAccount — admin-lockout safety (DA)', () => {
    let uid;

    async function wipeAllStrayAdmins() {
        let pageToken;
        do {
            const page = await adminAuth.listUsers(1000, pageToken);
            for (const u of page.users) {
                if (u.customClaims?.role === 'admin') {
                    await adminAuth.deleteUser(u.uid).catch(() => {});
                }
            }
            pageToken = page.pageToken;
        } while (pageToken);
    }

    async function deleteLock() {
        await db.doc('adminRoleLock/singleton').delete().catch(() => {});
    }

    async function deleteSingleton() {
        await db.doc('adminBootstrap/singleton').delete().catch(() => {});
    }

    beforeEach(async () => {
        uid = `da_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        await wipeAllStrayAdmins();
        await deleteLock();
    });

    afterEach(async () => {
        await nukeTestData(uid);
        await cleanupSideEffects(uid);
        await deleteLock();
    });

    it('DA-4: sole active admin deletion rejected', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });

        await expect(callDirect(uid, Math.floor(Date.now() / 1000) - 30))
            .rejects.toMatchObject({ code: 'failed-precondition' });

        const authRecord = await adminAuth.getUser(uid).catch(() => null);
        expect(authRecord).not.toBeNull();
        expect(authRecord.customClaims?.role).toBe('admin');
    });

    it('DA-5: rejection happens before ANY destructive Firestore/Storage/Auth work', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });
        await db.doc(`users/${uid}`).set({ id: uid, fullName: 'Sole Admin', createdAt: Timestamp.now() });
        await db.collection('usernames').doc('soleadmintestname').set({ uid });

        await expect(callDirect(uid, Math.floor(Date.now() / 1000) - 30))
            .rejects.toMatchObject({ code: 'failed-precondition' });

        const userDoc = await db.doc(`users/${uid}`).get();
        expect(userDoc.exists).toBe(true);
        const usernameDoc = await db.collection('usernames').doc('soleadmintestname').get();
        expect(usernameDoc.exists).toBe(true);
        const authRecord = await adminAuth.getUser(uid).catch(() => null);
        expect(authRecord).not.toBeNull();

        expect((await db.doc(`accountDeletionJobs/${uid}`).get()).exists).toBe(false);
        expect((await db.doc(`accountLifecycle/${uid}`).get()).exists).toBe(false);

        await db.doc(`accountDeletionJobs/${uid}`).set({
            state: 'running',
            steps: { profile: 'done' },
            attemptNumber: 2,
        });
        await expect(callDirect(uid, Math.floor(Date.now() / 1000) - 30))
            .rejects.toMatchObject({ code: 'failed-precondition' });
        const existingJob = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        expect(existingJob.state).toBe('failed');
        expect(existingJob.lastError).toMatch(/adminSafetyCheck/);
        expect(existingJob.steps).toEqual({ profile: 'done' });
        expect(existingJob.attemptNumber).toBe(2);
        expect((await db.doc(`accountLifecycle/${uid}`).get()).exists).toBe(false);
        expect((await db.doc(`users/${uid}`).get()).exists).toBe(true);
        expect((await adminAuth.getUser(uid)).customClaims?.role).toBe('admin');

        await db.collection('usernames').doc('soleadmintestname').delete().catch(() => {});
    });

    it('DA-6: admin may delete self when another active admin exists', async () => {
        const otherAdmin = `da_other_${Date.now()}`;
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });
        await adminAuth.createUser({ uid: otherAdmin }).catch(() => {});
        await adminAuth.setCustomUserClaims(otherAdmin, { role: 'admin' });

        const result = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        expect(result.success).toBe(true);

        const authRecord = await adminAuth.getUser(uid).catch(() => null);
        expect(authRecord).toBeNull();

        await adminAuth.deleteUser(otherAdmin).catch(() => {});
    });

    it('DA-7: a disabled admin does not count as another active admin', async () => {
        const disabledAdmin = `da_disabled_${Date.now()}`;
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });
        await adminAuth.createUser({ uid: disabledAdmin, disabled: true }).catch(() => {});
        await adminAuth.setCustomUserClaims(disabledAdmin, { role: 'admin' });

        await expect(callDirect(uid, Math.floor(Date.now() / 1000) - 30))
            .rejects.toMatchObject({ code: 'failed-precondition' });

        await adminAuth.deleteUser(disabledAdmin).catch(() => {});
    });

    it('DA-8: pagination finds another admin beyond the first Auth listUsers page', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });

        const otherAdmin = `da_pg_admin_${Date.now()}`;
        const bulkUsers = [];
        for (let i = 0; i < 1005; i++) bulkUsers.push({ uid: `da_bulk_${Date.now()}_${i}` });
        bulkUsers.push({ uid: otherAdmin, customClaims: { role: 'admin' } });
        for (let i = 0; i < bulkUsers.length; i += 1000) {
            await adminAuth.importUsers(bulkUsers.slice(i, i + 1000));
        }

        try {
            const result = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
            expect(result.success).toBe(true);
            const authRecord = await adminAuth.getUser(uid).catch(() => null);
            expect(authRecord).toBeNull();
        } finally {
            const uidsToDelete = bulkUsers.map(u => u.uid);
            for (let i = 0; i < uidsToDelete.length; i += 1000) {
                await adminAuth.deleteUsers(uidsToDelete.slice(i, i + 1000)).catch(() => {});
            }
        }
    }, 60000);

    it('DA-9: pagination proves no other admin exists beyond the first page and blocks', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });

        const bulkUsers = [];
        for (let i = 0; i < 1005; i++) bulkUsers.push({ uid: `da_bulk2_${Date.now()}_${i}` });
        for (let i = 0; i < bulkUsers.length; i += 1000) {
            await adminAuth.importUsers(bulkUsers.slice(i, i + 1000));
        }

        try {
            await expect(callDirect(uid, Math.floor(Date.now() / 1000) - 30))
                .rejects.toMatchObject({ code: 'failed-precondition' });
            const authRecord = await adminAuth.getUser(uid).catch(() => null);
            expect(authRecord).not.toBeNull(); // not deleted
        } finally {
            const uidsToDelete = bulkUsers.map(u => u.uid);
            for (let i = 0; i < uidsToDelete.length; i += 1000) {
                await adminAuth.deleteUsers(uidsToDelete.slice(i, i + 1000)).catch(() => {});
            }
        }
    }, 60000);

    it('DA-10: concurrent two-admin self-deletion cannot produce zero admins', async () => {
        const adminA = `da_ca_${Date.now()}`;
        const adminB = `da_cb_${Date.now()}`;
        await adminAuth.createUser({ uid: adminA }).catch(() => {});
        await adminAuth.createUser({ uid: adminB }).catch(() => {});
        await adminAuth.setCustomUserClaims(adminA, { role: 'admin' });
        await adminAuth.setCustomUserClaims(adminB, { role: 'admin' });

        const fresh = Math.floor(Date.now() / 1000) - 30;
        const [a, b] = await Promise.allSettled([
            callDirect(adminA, fresh),
            callDirect(adminB, fresh),
        ]);
        const outcomes = [a, b].map(r => (r.status === 'fulfilled' ? 'success' : r.reason?.code));
        expect(outcomes.filter(o => o === 'success')).toHaveLength(1);
        expect(outcomes.filter(o => o === 'failed-precondition')).toHaveLength(1);

        const [userA, userB] = await Promise.all([
            adminAuth.getUser(adminA).catch(() => null),
            adminAuth.getUser(adminB).catch(() => null),
        ]);
        const stillExisting = [userA, userB].filter(Boolean);
        expect(stillExisting).toHaveLength(1);
        expect(stillExisting[0].customClaims?.role).toBe('admin');

        await adminAuth.deleteUser(adminA).catch(() => {});
        await adminAuth.deleteUser(adminB).catch(() => {});
        await db.doc(`accountDeletionJobs/${adminA}`).delete().catch(() => {});
        await db.doc(`accountDeletionJobs/${adminB}`).delete().catch(() => {});
    }, 30000);

    it('DA-11: deleteAccount vs setStaffRole demotion cannot produce zero admins', async () => {
        const adminA = `da_sr_a_${Date.now()}`;
        const adminB = `da_sr_b_${Date.now()}`;
        await adminAuth.createUser({ uid: adminA }).catch(() => {});
        await adminAuth.createUser({ uid: adminB }).catch(() => {});
        await adminAuth.setCustomUserClaims(adminA, { role: 'admin' });
        await adminAuth.setCustomUserClaims(adminB, { role: 'admin' });

        const fresh = Math.floor(Date.now() / 1000) - 30;
        // setStaffRole is now gated by requireCurrentAdmin, which verifies an
        // actual signed ID token — a fake unsigned auth object is no longer
        // sufficient for a caller meant to pass as admin.
        const adminAIdToken = await signInUser(adminA);
        const [delResult, srResult] = await Promise.allSettled([
            callDirect(adminA, fresh),
            setStaffRole.run({
                data: { uid: adminB, role: 'staff', operationId: `op_${Date.now()}_demoteB` },
                auth: { uid: adminA, token: { uid: adminA, role: 'admin', auth_time: fresh, iat: fresh, exp: fresh + 3600 } },
                rawRequest: { headers: { authorization: `Bearer ${adminAIdToken}` } },
            }),
        ]);

        const [userA, userB] = await Promise.all([
            adminAuth.getUser(adminA).catch(() => null),
            adminAuth.getUser(adminB).catch(() => null),
        ]);
        const activeAdmins = [userA, userB].filter(u => u && u.customClaims?.role === 'admin');
        expect(activeAdmins.length).toBeGreaterThanOrEqual(1);

        await adminAuth.deleteUser(adminA).catch(() => {});
        await adminAuth.deleteUser(adminB).catch(() => {});
        await db.doc(`accountDeletionJobs/${adminA}`).delete().catch(() => {});
    }, 30000);

    it('DA-12: deleteAccount vs setStaffRole promotion of the deleting target is serialized safely', async () => {
        const admin = `da_promo_admin_${Date.now()}`;
        await adminAuth.createUser({ uid }).catch(() => {}); // non-admin target, deleting itself
        await adminAuth.createUser({ uid: admin }).catch(() => {});
        await adminAuth.setCustomUserClaims(admin, { role: 'admin' });

        const fresh = Math.floor(Date.now() / 1000) - 30;
        // setStaffRole is now gated by requireCurrentAdmin, which verifies an
        // actual signed ID token — a fake unsigned auth object is no longer
        // sufficient for a caller meant to pass as admin.
        const adminIdToken = await signInUser(admin);
        const results = await Promise.allSettled([
            callDirect(uid, fresh),
            setStaffRole.run({
                data: { uid, role: 'admin', operationId: `op_${Date.now()}_promote` },
                auth: { uid: admin, token: { uid: admin, role: 'admin', auth_time: fresh, iat: fresh, exp: fresh + 3600 } },
                rawRequest: { headers: { authorization: `Bearer ${adminIdToken}` } },
            }),
        ]);

        // No hang, no unhandled crash — both settle to a defined outcome.
        expect(results.every(r => r.status === 'fulfilled' || r.reason?.code)).toBe(true);
        // The promoting admin is untouched throughout either ordering.
        const adminRecord = await adminAuth.getUser(admin).catch(() => null);
        expect(adminRecord).not.toBeNull();
        expect(adminRecord.customClaims?.role).toBe('admin');

        await adminAuth.deleteUser(admin).catch(() => {});
        await adminAuth.deleteUser(uid).catch(() => {});
    }, 30000);

    it('DA-13: an externally-held valid lock blocks deleteAccount from proceeding', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await db.doc('adminRoleLock/singleton').set({
            ownerOperationId: 'unrelated-active-operation',
            acquiredAt: Timestamp.now(),
            leaseExpiresAt: Timestamp.fromMillis(Date.now() + 100000),
        });

        await expect(callDirect(uid, Math.floor(Date.now() / 1000) - 30))
            .rejects.toMatchObject({ code: 'aborted' });

        const authRecord = await adminAuth.getUser(uid).catch(() => null);
        expect(authRecord).not.toBeNull();
    }, 20000);

    it('DA-14: deleteAccount\'s own failed acquire never corrupts another operation\'s lock', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await db.doc('adminRoleLock/singleton').set({
            ownerOperationId: 'unrelated-active-operation',
            acquiredAt: Timestamp.now(),
            leaseExpiresAt: Timestamp.fromMillis(Date.now() + 100000),
        });

        await expect(callDirect(uid, Math.floor(Date.now() / 1000) - 30))
            .rejects.toMatchObject({ code: 'aborted' });

        const lock = await db.doc('adminRoleLock/singleton').get();
        expect(lock.data().ownerOperationId).toBe('unrelated-active-operation');
    }, 20000);

    // DA-15 (safe lease renewal before Auth deletion) is proven jointly with
    // DA-16 and DA-18/DA-20 below: the renewal call is unconditionally on the
    // path to every successful deletion (source-confirmed immediately before
    // getAuth().deleteUser()), so any successful DA test already exercises
    // its success path, and DA-16 directly exercises its failure path.

    it('DA-16: ownership loss prevents getAuth().deleteUser() from ever being reached', async () => {
        if (!deleteAccount) return;
        await adminAuth.createUser({ uid }).catch(() => {});

        const fnDb = getFirestore();
        const origRecursiveDelete = fnDb.recursiveDelete.bind(fnDb);
        let corrupted = false;
        fnDb.recursiveDelete = async (...args) => {
            if (!corrupted) {
                corrupted = true;
                // Simulate ownership genuinely being lost mid-flight (e.g. an
                // external steal after a lease this invocation believed was
                // still valid, or out-of-band Firestore corruption).
                await db.doc('adminRoleLock/singleton').set({
                    ownerOperationId: 'someone-else-now-owns-it',
                    acquiredAt: Timestamp.now(),
                    leaseExpiresAt: Timestamp.fromMillis(Date.now() + 100000),
                });
            }
            return origRecursiveDelete(...args);
        };

        let caughtError;
        try {
            await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        } catch (err) {
            caughtError = err;
        } finally {
            fnDb.recursiveDelete = origRecursiveDelete;
        }

        expect(caughtError).toBeDefined();
        expect(caughtError?.code).toBe('aborted');

        const authRecord = await adminAuth.getUser(uid).catch(() => null);
        expect(authRecord).not.toBeNull(); // deleteUser() never reached

        await db.doc('adminRoleLock/singleton').delete().catch(() => {});
    });

    it('DA-17: a crashed deletion\'s lock is recoverable once its lease genuinely expires', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await db.doc('adminRoleLock/singleton').set({
            ownerOperationId: `delete_${uid}:expired-invocation`,
            acquiredAt: Timestamp.fromMillis(Date.now() - 130000),
            leaseExpiresAt: Timestamp.fromMillis(Date.now() - 10000),
        });

        const result = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        expect(result.success).toBe(true);

        const lock = await db.doc('adminRoleLock/singleton').get();
        expect(lock.exists).toBe(false);
    });

    it('DA-18: non-admin deletion remains retry/idempotency compatible under the new lock wrapping', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        const first = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        expect(first.success).toBe(true);

        // Retry after full success — job is 'completed', the pre-existing
        // fast path short-circuits before the admin lock is even touched
        // (matches FN-04's established alreadyCompleted contract).
        const second = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        expect(second.alreadyCompleted).toBe(true);
    });

    it('DA-20: an Auth-deletion failure still preserves truthful retry behavior under the new lock wrapping', async () => {
        if (!deleteAccount) return;
        await adminAuth.createUser({ uid }).catch(() => {});

        const fnAuth = getAuth();
        const origDeleteUser = fnAuth.deleteUser.bind(fnAuth);
        fnAuth.deleteUser = async () => {
            const err = new Error('injected Auth failure for DA-20');
            err.code = 'auth/internal-error';
            throw err;
        };

        let caughtError;
        try {
            await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        } catch (err) {
            caughtError = err;
        } finally {
            fnAuth.deleteUser = origDeleteUser;
        }

        expect(caughtError).toBeDefined();
        expect(caughtError?.code).toBe('internal');

        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        expect(job?.state).toBe('failed');
        expect(job?.lastError).toMatch(/authUser/);

        const lock = await db.doc('adminRoleLock/singleton').get();
        expect(lock.exists).toBe(false); // lock still released despite the failure
    });

    it('DA-22: bootstrap singleton is never touched by account deletion', async () => {
        await deleteSingleton();
        const otherAdmin = `da_singleton_other_${Date.now()}`;
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });
        await adminAuth.createUser({ uid: otherAdmin }).catch(() => {});
        await adminAuth.setCustomUserClaims(otherAdmin, { role: 'admin' });

        const result = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        expect(result.success).toBe(true);

        const singleton = await db.doc('adminBootstrap/singleton').get();
        expect(singleton.exists).toBe(false);

        await adminAuth.deleteUser(otherAdmin).catch(() => {});
    });

    it('DA-23: deleting a historical bootstrap owner (with another active admin) does not reopen bootstrap', async () => {
        const otherAdmin = `da_hist_other_${Date.now()}`;
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });
        await adminAuth.createUser({ uid: otherAdmin }).catch(() => {});
        await adminAuth.setCustomUserClaims(otherAdmin, { role: 'admin' });
        // uid is (as far as the singleton is concerned) the historical bootstrap owner.
        await db.doc('adminBootstrap/singleton').set({
            bootstrappedAt: Timestamp.now(),
            bootstrappedBy: uid,
        });

        const result = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        expect(result.success).toBe(true);

        // Singleton remains exactly as it was — deletion neither clears nor
        // transfers ownership. bootstrapAdmin's own logic treats existence as
        // permanent closure regardless of whether that owner UID still exists
        // in Auth; that's a property of bootstrapAdmin's code (already
        // verified in its own test suite), not something this test re-proves.
        const singleton = await db.doc('adminBootstrap/singleton').get();
        expect(singleton.exists).toBe(true);
        expect(singleton.data().bootstrappedBy).toBe(uid);

        await db.doc('adminBootstrap/singleton').delete().catch(() => {});
        await adminAuth.deleteUser(otherAdmin).catch(() => {});
    });

    it('DA-27: logs contain no sensitive identity during admin-safety rejection or lock activity', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });

        const originalLog = console.log;
        const originalError = console.error;
        const captured = [];
        console.log = (...args) => captured.push(args.join(' '));
        console.error = (...args) => captured.push(args.join(' '));
        try {
            await callDirect(uid, Math.floor(Date.now() / 1000) - 30).catch(() => {});
        } finally {
            console.log = originalLog;
            console.error = originalError;
        }

        const joined = captured.join('\n');
        expect(joined).not.toMatch(/@parqueen\.app|@gmail\.com/);
        expect(joined.includes(uid)).toBe(false);
    });

    it('DA-28: only clean HttpsError codes reach the client, never raw Admin SDK codes', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });

        try {
            await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
            throw new Error('expected rejection');
        } catch (err) {
            expect(err.code).toBe('failed-precondition');
            expect(err.code).not.toMatch(/^auth\//);
        }
    });

    it('DA-29: a losing same-uid deletion cannot release the invocation that owns the lock', async () => {
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });
        const defaultAuth = getAuth();
        const originalGetUser = defaultAuth.getUser.bind(defaultAuth);
        let release;
        const hold = new Promise((resolve) => { release = resolve; });
        let sawOwner;
        const entered = new Promise((resolve) => { sawOwner = resolve; });
        let targetReads = 0;
        defaultAuth.getUser = async (id, ...args) => {
            if (id === uid && ++targetReads === 1) {
                sawOwner();
                await hold;
            }
            return originalGetUser(id, ...args);
        };
        const first = callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        try {
            await entered;
            const lockWhileHeld = await db.doc('adminRoleLock/singleton').get();
            const owner = lockWhileHeld.data().ownerOperationId;
            expect(owner.startsWith(`delete_${uid}:`)).toBe(true);
            expect(owner).not.toBe(`delete_${uid}`);
            await expect(callDirect(uid, Math.floor(Date.now() / 1000) - 30))
                .rejects.toMatchObject({ code: 'aborted' });
            const lockAfterLoser = await db.doc('adminRoleLock/singleton').get();
            expect(lockAfterLoser.data().ownerOperationId).toBe(owner);
            release();
            await expect(first).rejects.toMatchObject({ code: 'failed-precondition' });
            expect((await adminAuth.getUser(uid)).customClaims?.role).toBe('admin');
            expect((await db.doc(`accountLifecycle/${uid}`).get()).exists).toBe(false);
            expect((await db.doc('adminRoleLock/singleton').get()).exists).toBe(false);
        } finally {
            release();
            defaultAuth.getUser = originalGetUser;
        }
    }, 30000);

    it('DA-30: staff demotion stays blocked while a deletion invocation owns the lock', async () => {
        const caller = `${uid}_caller`;
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.setCustomUserClaims(uid, { role: 'admin' });
        await adminAuth.createUser({ uid: caller }).catch(() => {});
        await adminAuth.setCustomUserClaims(caller, { role: 'admin' });
        const defaultAuth = getAuth();
        const originalGetUser = defaultAuth.getUser.bind(defaultAuth);
        let release;
        const hold = new Promise((resolve) => { release = resolve; });
        let sawOwner;
        const entered = new Promise((resolve) => { sawOwner = resolve; });
        let targetReads = 0;
        defaultAuth.getUser = async (id, ...args) => {
            if (id === uid && ++targetReads === 1) {
                sawOwner();
                await hold;
            }
            return originalGetUser(id, ...args);
        };
        const first = callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        try {
            await entered;
            const owner = (await db.doc('adminRoleLock/singleton').get()).data().ownerOperationId;
            const customToken = await adminAuth.createCustomToken(caller);
            const signed = await fetch(`${AUTH_EMULATOR}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=fake-key`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: customToken, returnSecureToken: true }),
            }).then((response) => response.json());
            await expect(setStaffRole.run({
                data: { uid, role: null, operationId: 'demote_during_delete_01' },
                auth: { uid: caller, token: { uid: caller, role: 'admin', auth_time: Math.floor(Date.now() / 1000) - 30 } },
                rawRequest: { headers: { authorization: `Bearer ${signed.idToken}` } },
            })).rejects.toMatchObject({ code: 'aborted' });
            expect((await db.doc('adminRoleLock/singleton').get()).data().ownerOperationId).toBe(owner);
            expect((await adminAuth.getUser(uid)).customClaims?.role).toBe('admin');
        } finally {
            release();
            await first.catch(() => {});
            defaultAuth.getUser = originalGetUser;
            await adminAuth.deleteUser(caller).catch(() => {});
        }
    }, 30000);

    it('DA-31: a stale invocation cannot release the lock acquired after its lease expired', async () => {
        const other = `${uid}_other`;
        await adminAuth.createUser({ uid }).catch(() => {});
        await adminAuth.createUser({ uid: other }).catch(() => {});
        await adminAuth.setCustomUserClaims(other, { role: 'admin' });
        await db.doc('adminRoleLock/singleton').set({
            ownerOperationId: 'expired-previous-invocation',
            acquiredAt: Timestamp.fromMillis(Date.now() - 130000),
            leaseExpiresAt: Timestamp.fromMillis(Date.now() - 10000),
        });
        const defaultAuth = getAuth();
        const originalGetUser = defaultAuth.getUser.bind(defaultAuth);
        let release;
        const hold = new Promise((resolve) => { release = resolve; });
        let sawOwner;
        const entered = new Promise((resolve) => { sawOwner = resolve; });
        let targetReads = 0;
        defaultAuth.getUser = async (id, ...args) => {
            if (id === uid && ++targetReads === 1) {
                sawOwner();
                await hold;
            }
            return originalGetUser(id, ...args);
        };
        const first = callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        try {
            await entered;
            const successor = `delete_${uid}:successor`;
            await db.doc('adminRoleLock/singleton').set({
                ownerOperationId: successor,
                acquiredAt: Timestamp.now(),
                leaseExpiresAt: Timestamp.fromMillis(Date.now() + 120000),
            });
            release();
            await expect(first).rejects.toMatchObject({ code: 'aborted' });
            expect((await db.doc('adminRoleLock/singleton').get()).data().ownerOperationId).toBe(successor);
            expect((await db.doc(`accountLifecycle/${uid}`).get()).exists).toBe(false);
            expect((await adminAuth.getUser(uid)).uid).toBe(uid);
        } finally {
            release();
            defaultAuth.getUser = originalGetUser;
            await db.doc('adminRoleLock/singleton').delete().catch(() => {});
            await adminAuth.deleteUser(other).catch(() => {});
        }
    }, 30000);
});

// ─── Storage integrity (fail closed, 404 = success, retry-safe) ───────────────
describe('deleteAccount — records added for 1.0', () => {
    const ids = [];
    let uid, blocker, blocked;

    beforeEach(async () => {
        const s = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        [uid, blocker, blocked] = [`v1_${s}`, `v1_blocker_${s}`, `v1_blocked_${s}`];
        ids.splice(0, ids.length, uid, blocker, blocked);
        await adminAuth.createUser({ uid }).catch(() => {});
    });

    afterEach(async () => {
        for (const id of ids) await nukeTestData(id);
        await cleanupSideEffects(uid);
    });

    const privateDoc = (id, name) => db.doc(`users/${id}/private/${name}`);
    const run = () => callDirect(uid, Math.floor(Date.now() / 1000) - 30);

    it('V1-01: public profile, devices and both drivers\' block and hidden lists', async () => {
        for (const id of ids) await db.doc(`users/${id}`).set({ fullName: id });
        await db.doc(`publicProfiles/${uid}`).set({ displayName: 'Test' });
        await db.doc(`users/${uid}/devices/phone`).set({ token: 't' });
        await privateDoc(uid, 'social').set({ blockedUsers: [blocked] });
        await privateDoc(uid, 'restrictions').set({ hiddenUserIds: [blocked, blocker] });
        await privateDoc(blocker, 'social').set({ blockedUsers: [uid, 'someone'] });
        await privateDoc(blocker, 'restrictions').set({ hiddenUserIds: [uid, 'someone'] });
        await privateDoc(blocked, 'restrictions').set({ hiddenUserIds: [uid] });

        expect((await run()).success).toBe(true);
        // Let the block triggers that the writes started settle.
        await new Promise((resolve) => setTimeout(resolve, 3000));

        expect((await db.doc(`publicProfiles/${uid}`).get()).exists).toBe(false);
        expect((await db.doc(`users/${uid}/devices/phone`).get()).exists).toBe(false);
        expect((await privateDoc(uid, 'restrictions').get()).exists).toBe(false);
        expect((await privateDoc(blocker, 'social').get()).data().blockedUsers).toEqual(['someone']);
        expect((await privateDoc(blocker, 'restrictions').get()).data().hiddenUserIds).not.toContain(uid);
        expect((await privateDoc(blocked, 'restrictions').get()).data().hiddenUserIds).not.toContain(uid);
    });

    it('V1-02: a conversation this account had removed goes too', async () => {
        const chat = db.doc(`chats/p_${uid}`);
        await chat.set({ kind: 'ping', members: [uid, blocked], participants: [blocked] });
        await chat.collection('messages').doc('m1').set({ senderId: uid, text: 'hi' });

        await run();

        expect((await chat.get()).exists).toBe(false);
        expect((await chat.collection('messages').get()).empty).toBe(true);
    });

    it('V1-04: notices sent to others stop naming this account, and its rate limits go', async () => {
        const notice = db.doc(`spotNotifications/sent_${uid}`);
        await notice.set({ targetUserId: blocked, senderId: uid, type: 'cancelled' });
        const limit = db.doc(`rateLimits/submitReport_1_${uid}`);
        const own = db.doc(`rateLimits/deleteAccount_1_${uid}`);
        const other = db.doc(`rateLimits/submitReport_1_${blocked}`);
        await limit.set({ uid, operation: 'submitReport', count: 1 });
        await own.set({ uid, operation: 'deleteAccount', count: 1 });
        await other.set({ uid: blocked, operation: 'submitReport', count: 1 });

        await run();

        expect((await notice.get()).data()).toMatchObject({ targetUserId: blocked, senderId: '[deleted]' });
        expect((await limit.get()).exists).toBe(false);
        expect((await own.get()).exists).toBe(true);
        expect((await other.get()).exists).toBe(true);
        for (const ref of [notice, own, other]) await ref.delete();
    });

    it('V1-03: reports are kept; what names this account as reporter is removed', async () => {
        const mine = `rpt_${uid}`;
        const about = `rpt_about_${uid}`;
        await db.doc(`reports/${mine}`).set({ reporterId: uid, reportedUserId: blocked });
        await db.doc(`reportEvidence/${mine}`).set({
            reporterId: uid, reportedUserId: blocked, conversationId: `${blocked}_${uid}`,
            spot: { spotId: 's', finderId: uid }, messages: [{ id: 'm', senderId: uid, text: 'x' }],
        });
        await db.doc(`reportEvidence/${about}`).set({
            reporterId: blocked, reportedUserId: uid, messages: [{ id: 'm', senderId: uid, text: 'abuse' }],
        });
        const delivery = db.doc(`notificationDeliveries/message_${uid}`);
        await delivery.set({ actorUserId: uid, recipientUserId: blocked });

        await run();

        const evidence = (await db.doc(`reportEvidence/${mine}`).get()).data();
        expect(evidence.reporterId).toBe('[deleted]');
        expect(evidence.messages[0].senderId).toBe('[deleted]');
        expect(evidence.spot.finderId).toBe('[deleted]');
        expect(evidence.conversationId).toBe(`${blocked}_[deleted]`);
        // Safety record about the deleted account: kept as filed.
        expect((await db.doc(`reportEvidence/${about}`).get()).data())
            .toMatchObject({ reportedUserId: uid, messages: [{ senderId: uid, text: 'abuse' }] });
        expect((await delivery.get()).data()).toMatchObject({ actorUserId: '[deleted]', recipientUserId: blocked });
        for (const ref of [`reports/${mine}`, `reportEvidence/${mine}`, `reportEvidence/${about}`]) await db.doc(ref).delete();
        await delivery.delete();
    });
});

describe('deleteAccount — Storage cleanup integrity', () => {
    let uid;
    const paths = (u) => [
        `avatarUploads/${u}/up1/original`,
        `avatarCandidates/${u}/up1.webp`,
        `avatars/${u}/up1.webp`,
        `avatars/${u}`,
    ];
    const exists = async (p) => (await testBucket.file(p).exists())[0];
    const seedFiles = async (u) => {
        for (const p of paths(u)) await testBucket.file(p).save(Buffer.from('x'), { resumable: false, contentType: 'image/webp' });
    };

    function withFailingBucket(shouldFail, fn) {
        // Wrap the real bucket: object deletes under matching paths fail with
        // a non-404 error (e.g. permission denied / transient 503).
        defaultStorage.bucket = (name) => {
            const real = origDefaultBucket(name ?? STORAGE_BUCKET);
            return new Proxy(real, {
                get(target, prop) {
                    if (prop === 'deleteFiles') {
                        // Same contract as the SDK with force:true: delete what
                        // can be deleted, then reject with the per-object errors.
                        return async (q) => {
                            const [files] = await target.getFiles({ prefix: q.prefix });
                            const errors = [];
                            for (const f of files) {
                                if (shouldFail(f.name)) errors.push(Object.assign(new Error('injected storage 403'), { code: 403 }));
                                else await f.delete().catch((e) => errors.push(e));
                            }
                            if (errors.length) throw errors;
                        };
                    }
                    if (prop === 'getFiles') {
                        return async (opts) => {
                            const [files] = await target.getFiles(opts);
                            return [files.map((f) => new Proxy(f, {
                                get(ft, fp) {
                                    if (fp === 'delete' && shouldFail(ft.name)) {
                                        return async () => { throw Object.assign(new Error('injected storage 403'), { code: 403 }); };
                                    }
                                    const v = ft[fp];
                                    return typeof v === 'function' ? v.bind(ft) : v;
                                },
                            }))];
                        };
                    }
                    if (prop === 'file') {
                        return (n) => {
                            const f = target.file(n);
                            if (!shouldFail(n)) return f;
                            return new Proxy(f, {
                                get(ft, fp) {
                                    if (fp === 'delete') return async () => { throw Object.assign(new Error('injected storage 503'), { code: 503 }); };
                                    const v = ft[fp];
                                    return typeof v === 'function' ? v.bind(ft) : v;
                                },
                            });
                        };
                    }
                    const v = target[prop];
                    return typeof v === 'function' ? v.bind(target) : v;
                },
            });
        };
        return Promise.resolve().then(fn).finally(() => {
            defaultStorage.bucket = (name) => origDefaultBucket(name ?? STORAGE_BUCKET);
        });
    }

    beforeEach(async () => {
        uid = `da_st_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        await adminAuth.createUser({ uid }).catch(() => {});
        await db.doc(`users/${uid}`).set({ id: uid, username: `st${Date.now()}` });
    });

    afterEach(async () => {
        for (const p of paths(uid)) await testBucket.file(p).delete().catch(() => {});
        await nukeTestData(uid);
        await cleanupSideEffects(uid);
    });

    it('DAS-01: happy path — every user-owned Storage path is deleted before Auth deletion', async () => {
        await seedFiles(uid);
        await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        for (const p of paths(uid)) expect(await exists(p)).toBe(false);
        expect(await adminAuth.getUser(uid).catch(() => null)).toBeNull();
        expect((await db.doc(`accountDeletionJobs/${uid}`).get()).data().state).toBe('completed');
    });

    it('DAS-02: absent objects (404) are success — a user with no avatar files deletes cleanly', async () => {
        const res = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        expect(res.success).toBe(true);
        expect(await adminAuth.getUser(uid).catch(() => null)).toBeNull();
    });

    it('DAS-03 (fail closed): a non-404 delete failure on a published avatar fails the step and Auth is NOT deleted', async () => {
        await seedFiles(uid);
        let caught;
        await withFailingBucket((n) => n.startsWith(`avatars/${uid}/`), async () => {
            try { await callDirect(uid, Math.floor(Date.now() / 1000) - 30); } catch (e) { caught = e; }
        });
        expect(caught?.code).toBe('internal');
        expect(await adminAuth.getUser(uid).catch(() => null)).not.toBeNull();
        const job = (await db.doc(`accountDeletionJobs/${uid}`).get()).data();
        expect(job.state).toBe('failed');
        expect(job.lastError).toMatch(/^storagePublished:/);
        expect(job.steps.storageUploads).toBe('done');
        expect(await exists(`avatars/${uid}/up1.webp`)).toBe(true);
    });

    it('DAS-04 (fail closed): a non-404 failure on the legacy avatars/{uid} object also blocks Auth deletion', async () => {
        await seedFiles(uid);
        let caught;
        await withFailingBucket((n) => n === `avatars/${uid}`, async () => {
            try { await callDirect(uid, Math.floor(Date.now() / 1000) - 30); } catch (e) { caught = e; }
        });
        expect(caught?.code).toBe('internal');
        expect(await adminAuth.getUser(uid).catch(() => null)).not.toBeNull();
    });

    it('DAS-05 (fail closed): a listing failure (e.g. missing permission) blocks Auth deletion', async () => {
        defaultStorage.bucket = () => ({
            deleteFiles: async () => { throw Object.assign(new Error('injected list 403'), { code: 403 }); },
            getFiles: async () => { throw Object.assign(new Error('injected list 403'), { code: 403 }); },
            file: (n) => origDefaultBucket(STORAGE_BUCKET).file(n),
        });
        let caught;
        try { await callDirect(uid, Math.floor(Date.now() / 1000) - 30); } catch (e) { caught = e; }
        finally { defaultStorage.bucket = (name) => origDefaultBucket(name ?? STORAGE_BUCKET); }
        expect(caught?.code).toBe('internal');
        expect(await adminAuth.getUser(uid).catch(() => null)).not.toBeNull();
        expect((await db.doc(`accountDeletionJobs/${uid}`).get()).data().lastError).toMatch(/^storageUploads:/);
    });

    it('DAS-06 (retry-safe): after a Storage failure, a retry resumes, deletes the remaining files, and completes', async () => {
        await seedFiles(uid);
        await withFailingBucket((n) => n.startsWith(`avatars/${uid}/`), async () => {
            await callDirect(uid, Math.floor(Date.now() / 1000) - 30).catch(() => {});
        });
        expect(await adminAuth.getUser(uid).catch(() => null)).not.toBeNull();
        await db.doc(`accountDeletionJobs/${uid}`).update({ leaseAt: Timestamp.fromMillis(Date.now() - 700_000) });
        const res = await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
        expect(res.success).toBe(true);
        for (const p of paths(uid)) expect(await exists(p)).toBe(false);
        expect(await adminAuth.getUser(uid).catch(() => null)).toBeNull();
    });

    it('DAS-07 (scope): objects of a user whose UID merely starts with this UID are never touched', async () => {
        const neighbor = `${uid}x`;
        // The live uploads marker stays inside avatarUploads/<neighbor>/ but is
        // not named original. moderateAvatarUpload returns before deleting any
        // other name. A non-slash-terminated uploads prefix still matches it.
        const neighborPaths = [
            `avatarUploads/${neighbor}/up1/scope-marker`,
            `avatarCandidates/${neighbor}/up1.webp`,
            `avatars/${neighbor}/up1.webp`,
            `avatars/${neighbor}`,
        ];
        await seedFiles(uid);
        for (const p of neighborPaths) {
            await testBucket.file(p).save(Buffer.from('x'), { resumable: false, contentType: 'image/webp' });
        }
        try {
            await callDirect(uid, Math.floor(Date.now() / 1000) - 30);
            for (const p of neighborPaths) expect(await exists(p), p).toBe(true);
        } finally {
            for (const p of neighborPaths) await testBucket.file(p).delete().catch(() => {});
        }
    });

    it('DAS-07 (prefix control): a missing trailing slash deletes the neighbor original and the slash-terminated helper does not', async () => {
        const subject = 'das07subject';
        const neighbor = `${subject}x`;
        const neighborOriginal = `avatarUploads/${neighbor}/up1/original`;
        const subjectOriginal = `avatarUploads/${subject}/up1/original`;
        const preserved = [
            neighborOriginal,
            `avatarCandidates/${neighbor}/up1.webp`,
            `avatars/${neighbor}/up1.webp`,
            `avatars/${neighbor}`,
        ];
        const createPrefixBucket = (initial) => {
            const names = new Set(initial);
            const match = (prefix) => [...names].filter((name) => name.startsWith(prefix));
            return {
                names,
                async deleteFiles({ prefix }) {
                    for (const name of match(prefix)) names.delete(name);
                },
                async getFiles({ prefix, maxResults }) {
                    const found = match(prefix);
                    const page = Number.isInteger(maxResults) ? found.slice(0, maxResults) : found;
                    return [page.map((name) => ({ name }))];
                },
                file(name) {
                    return {
                        name,
                        async delete() { names.delete(name); },
                    };
                },
            };
        };

        const unsafe = createPrefixBucket([subjectOriginal, ...preserved]);
        const [unsafeMatches] = await unsafe.getFiles({ prefix: `avatarUploads/${subject}` });
        expect(unsafeMatches.map((file) => file.name)).toContain(neighborOriginal);
        await unsafe.deleteFiles({ prefix: `avatarUploads/${subject}`, force: true });
        expect(unsafe.names.has(neighborOriginal)).toBe(false);
        expect(unsafe.names.has(`avatarCandidates/${neighbor}/up1.webp`)).toBe(true);

        const safe = createPrefixBucket([subjectOriginal, ...preserved]);
        const mod = require('./index.js');
        await mod._deleteStoragePrefixStrict(safe, `avatarUploads/${subject}/`);
        expect(safe.names.has(subjectOriginal)).toBe(false);
        for (const p of preserved) expect(safe.names.has(p), p).toBe(true);
    });

    it('DAS-08: strict helper refuses a non-slash-terminated prefix (no prefix over-match)', async () => {
        const mod = require('./index.js');
        await expect(mod._deleteStoragePrefixStrict(testBucket, `avatars/${uid}`)).rejects.toThrow(/non-exact prefix/);
        expect(mod._isStorageNotFound({ code: 404 })).toBe(true);
        expect(mod._isStorageNotFound({ code: 403 })).toBe(false);
        expect(mod._isStorageNotFound({ response: { statusCode: 404 } })).toBe(true);
    });

    it('DAS-09 (source contract): no Storage step in deleteAccount swallows errors with .catch(() => {})', () => {
        const src = require('fs').readFileSync(require.resolve('./index.js'), 'utf8');
        const start = src.indexOf("await step('storageUploads'");
        const block = src.slice(start, src.indexOf('await renewLockOrThrow();', start));
        expect(block).not.toMatch(/\.catch\(\(\) => \{\}\)/);
        expect(block).toMatch(/_deleteStoragePrefixStrict\(getStorage\(\)\.bucket\(\), `avatarUploads\/\$\{uid\}\/`\)/);
    });
});
