// Handoff notices (spotNotifications) that a client may write. A notice is shown
// to the other driver, so it must be fixed wording, about something that really
// happened, from the person it happened to. Runs both rules files: transition
// (installed clients still work) and launch.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  addDoc, collection, doc, getDoc, setDoc, Timestamp, writeBatch,
} from 'firebase/firestore';
import { notifyOwnerLeaving, ownerLeaveNow } from './views/street-parking/ownerLeaveNow';
import { attestParticipantSuccess } from './views/street-parking/attestParticipantSuccess';

const PROJECT_ID = 'demo-parkqueen-rules-test';
const FINDER = 'notice-finder';
const DRIVER = 'notice-driver';
const THIRD = 'notice-third';
const SPOT = 'notice-spot';
const LEAVING = 'is leaving now — time to head over';
const PARKED = 'parked in your spot — +2 Crowns earned!';
const CANCELLED = 'The other driver canceled — your spot is available again.';
const ARBITRARY = 'Call me on 555-0100, I know where you parked';

let env: RulesTestEnvironment;

const seed = (path: string, data: Record<string, unknown>) => env.withSecurityRulesDisabled(
  async (context) => { await setDoc(doc(context.firestore(), path), data); });
const as = (uid: string) => env.authenticatedContext(uid).firestore();
const stored = async (path: string) => {
  let data: any;
  await env.withSecurityRulesDisabled(async (context) => {
    data = (await getDoc(doc(context.firestore(), path))).data();
  });
  return data;
};

const claimStarted = () => Timestamp.fromMillis(Date.now() - 60_000);
const claimed = (extra: Record<string, unknown> = {}) => ({
  finderId: FINDER, finderName: 'bea', address: '1 Notice Way', lat: 40.7, lng: -74, type: 'free',
  status: 'interested', claimState: 'heading', pingMode: 'now',
  reportedAt: Timestamp.fromMillis(Date.now() - 120_000),
  expiresAt: Timestamp.fromMillis(Date.now() + 20 * 60_000),
  interestedUserId: DRIVER, interestedUserName: 'ada', claimStartedAt: claimStarted(), etaMinutes: 4,
  interestExpiresAt: Timestamp.fromMillis(Date.now() + 9 * 60_000),
  ...extra,
});
const scheduled = (extra: Record<string, unknown> = {}) => claimed({
  pingMode: 'scheduled', claimState: 'committed',
  departureTime: Timestamp.fromMillis(Date.now() + 15 * 60_000),
  claimAutoReleaseAt: Timestamp.fromMillis(Date.now() + 40 * 60_000),
  ...extra,
});
const arrived = () => claimed({
  status: 'occupied', claimState: 'arrived_pending_outcome', arrivedAt: Timestamp.fromMillis(Date.now() - 30_000),
});

// What an installed build writes: its own clock, here a few seconds behind. Never `now`, which can be a
// few milliseconds ahead of the emulator and get a notice refused for its time rather than its content.
const notice = (type: string, from: string, to: string, message: string) => ({
  spotId: SPOT, senderId: from, targetUserId: to, type, message,
  createdAt: Timestamp.fromMillis(Date.now() - 5_000),
});
const add = (from: string, data: Record<string, unknown>) => addDoc(collection(as(from), 'spotNotifications'), data);
// A claimer's release and its notice in one commit: the shape old builds wrote.
const release = (message: string) => {
  const db = as(DRIVER);
  const batch = writeBatch(db);
  batch.update(doc(db, 'spots', SPOT), {
    status: 'available', claimState: null, interestedUserId: null, interestedUserName: null,
    etaMinutes: null, interestExpiresAt: null, claimStartedAt: null,
  });
  batch.set(doc(db, 'spotNotifications', `claimer_cancelled_${SPOT}_1`), notice('claimer_cancelled', DRIVER, FINDER, message));
  return batch.commit();
};
const feedback = () => ({
  spotId: SPOT, userId: DRIVER, finderId: FINDER, outcome: 'participant_success', role: 'claimer',
  failureReason: null, address: '1 Notice Way', createdAt: Timestamp.now(),
});
// The strongest case for a client success notice: its own feedback in the same commit.
const attest = (message: string) => {
  const db = as(DRIVER);
  const batch = writeBatch(db);
  batch.set(doc(db, 'spotFeedback', `${SPOT}_${DRIVER}`), feedback());
  batch.set(doc(db, 'spotNotifications', `handoff_success_${SPOT}_${DRIVER}`),
    notice('handoff_success', DRIVER, FINDER, message));
  return batch.commit();
};
const leaving = (message = `bea ${LEAVING}`) => notice('owner_leaving_now', FINDER, DRIVER, message);

describe.each(['firestore.rules', 'firestore.launch.rules'])('handoff notices: %s', (rulesFile) => {
  beforeAll(async () => {
    env = await initializeTestEnvironment({
      projectId: PROJECT_ID, firestore: { rules: readFileSync(rulesFile, 'utf8') },
    });
  });
  beforeEach(async () => {
    await env.clearFirestore();
    await seed(`users/${FINDER}`, { username: 'bea', fullName: 'Bea Li', status: 'Active' });
    await seed(`users/${DRIVER}`, { username: 'ada', status: 'Active' });
    await seed(`users/${THIRD}`, { username: 'cy', status: 'Active' });
  });
  afterAll(() => env.cleanup());

  it('refuses free text in a departure notice, including text dressed up as the fixed wording', async () => {
    await seed(`spots/${SPOT}`, scheduled({ ownerLeavingNow: true }));
    for (const message of [ARBITRARY, `${ARBITRARY} ${LEAVING}`, `cy ${LEAVING}`, `bea ${LEAVING} ${ARBITRARY}`]) {
      await assertFails(add(FINDER, leaving(message)));
    }
  });

  it('refuses a departure notice stamped later than the server\u2019s time', async () => {
    await seed(`spots/${SPOT}`, scheduled({ ownerLeavingNow: true }));
    await assertFails(add(FINDER, { ...leaving(), createdAt: Timestamp.fromMillis(Date.now() + 60_000) }));
  });

  it('refuses a departure the owner has not declared, or one sent by anyone else', async () => {
    await seed(`spots/${SPOT}`, scheduled());
    await assertFails(add(FINDER, leaving()));
    await seed(`spots/${SPOT}`, scheduled({ ownerLeavingNow: true }));
    await assertFails(add(DRIVER, notice('owner_leaving_now', DRIVER, FINDER, `ada ${LEAVING}`)));
    await assertFails(add(THIRD, notice('owner_leaving_now', THIRD, DRIVER, `cy ${LEAVING}`)));
    await assertFails(add(FINDER, notice('owner_leaving_now', FINDER, THIRD, `bea ${LEAVING}`)));
  });

  it('refuses every client-written cancellation notice, with or without a release', async () => {
    await seed(`spots/${SPOT}`, claimed());
    await assertFails(add(DRIVER, notice('claimer_cancelled', DRIVER, FINDER, CANCELLED)));
    await assertFails(add(DRIVER, notice('claimer_cancelled', DRIVER, FINDER, ARBITRARY)));
    await assertFails(release(CANCELLED));
  });

  it('refuses every client-written success notice, even beside filed feedback', async () => {
    await seed(`spots/${SPOT}`, arrived());
    await assertFails(add(DRIVER, notice('handoff_success', DRIVER, FINDER, `Someone ${PARKED}`)));
    await assertFails(add(FINDER, notice('handoff_success', FINDER, DRIVER, `bea ${PARKED}`)));
    await assertFails(attest(`ada ${PARKED}`));
    await seed(`spotFeedback/${SPOT}_${DRIVER}`, feedback());
    await assertFails(add(DRIVER, notice('handoff_success', DRIVER, FINDER, ARBITRARY)));
  });

  it('refuses a delay notice from either side', async () => {
    await seed(`spots/${SPOT}`, claimed());
    const text = 'Driver needs a few more minutes';
    await assertFails(add(FINDER, notice('delayed', FINDER, DRIVER, text)));
    await assertFails(add(DRIVER, notice('delayed', DRIVER, FINDER, text)));
  });

  it('refuses a departure nudge across a block, in either direction', async () => {
    await seed(`spots/${SPOT}`, scheduled({ ownerLeavingNow: true }));
    for (const [blocker, blocked] of [[FINDER, DRIVER], [DRIVER, FINDER]]) {
      await seed(`users/${FINDER}/private/social`, { blockedUsers: [] });
      await seed(`users/${DRIVER}/private/social`, { blockedUsers: [] });
      await seed(`users/${blocker}/private/social`, { blockedUsers: [blocked] });
      await assertFails(add(FINDER, leaving()));
    }
  });

  it('refuses a departure notice from a suspended owner', async () => {
    await seed(`spots/${SPOT}`, scheduled({ ownerLeavingNow: true }));
    await seed(`users/${FINDER}`, { username: 'bea', status: 'Suspended' });
    await assertFails(add(FINDER, leaving()));
  });

  it('refuses to rewrite a notice after it is written', async () => {
    await seed(`spots/${SPOT}`, scheduled({ ownerLeavingNow: true }));
    const ref = await add(FINDER, leaving());
    await assertFails(setDoc(ref, leaving(ARBITRARY)));
    await assertFails(setDoc(doc(as(DRIVER), 'spotNotifications', ref.id), leaving(ARBITRARY)));
  });

  describe('legitimate handoffs still work', () => {
    it('leaving now: the app writes the Ping and then the notice', async () => {
      await seed(`spots/${SPOT}`, scheduled());
      expect(await ownerLeaveNow(as(FINDER), { spotId: SPOT, ownerUid: FINDER, claimerUid: DRIVER })).toBe('left');
      let lost: unknown = null;
      await notifyOwnerLeaving(as(FINDER), {
        spotId: SPOT, senderId: FINDER, senderName: 'bea', targetUserId: DRIVER,
        onLost: (error) => { lost = error; },
      });
      expect(lost).toBeNull();
    });

    it('leaving now: the notice still arrives from a phone whose clock runs fast', async () => {
      await seed(`spots/${SPOT}`, scheduled({ ownerLeavingNow: true }));
      const realNow = Date.now.bind(Date);
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000);
      let lost: unknown = null;
      try {
        await notifyOwnerLeaving(as(FINDER), {
          spotId: SPOT, senderId: FINDER, senderName: 'bea', targetUserId: DRIVER,
          onLost: (error) => { lost = error; },
        });
      } finally {
        clock.mockRestore();
      }
      expect(lost).toBeNull();
    });

    it.each(['bea', 'Bea Li', 'The driver'])('the wording installed builds send: %s', async (name) => {
      await seed(`spots/${SPOT}`, scheduled({ ownerLeavingNow: true }));
      await assertSucceeds(add(FINDER, leaving(`${name} ${LEAVING}`)));
    });

    it('success: the app files its attestation, and writes no notice', async () => {
      await seed(`spots/${SPOT}`, arrived());
      await attestParticipantSuccess(as(DRIVER), {
        spotId: SPOT, claimerId: DRIVER, finderId: FINDER, address: '1 Notice Way', role: 'claimer', actorId: DRIVER,
      });
      expect((await stored(`spotFeedback/${SPOT}_${DRIVER}`)).outcome).toBe('participant_success');
    });
  });
});
