'use strict';

const { finderCancelSpot } = require('./finderCancelSpot');

const FINDER = 'finder-1';
const G1 = 'ab'.repeat(32);
const G2 = 'cd'.repeat(32);

function ref(path) {
  return {
    path,
    collection(name) {
      return { doc: (id) => ref(`${path}/${name}/${id}`) };
    },
    async get() {
      return { exists: false, data: () => undefined };
    },
  };
}

function optimisticDb(store) {
  return {
    doc(path) {
      return ref(path);
    },
    collection(name) {
      return { doc: (id) => ref(`${name}/${id}`) };
    },
    async runTransaction(fn) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const seen = store.version;
        const deletes = [];
        const sets = [];
        const tx = {
          async get(target) {
            if (target.path === 'spots/spot-1') {
              return {
                exists: store.spot != null,
                data: () => store.spot,
              };
            }
            const lock = store.locks[target.path];
            return {
              exists: lock != null,
              data: () => lock,
              ref: target,
            };
          },
          delete(target) {
            deletes.push(target.path);
          },
          set(target, data) {
            sets.push({ path: target.path, data });
          },
        };
        const result = await fn(tx);
        if (store.version !== seen) continue;
        if (attempt === 0 && deletes.includes('spots/spot-1') && store.replaceOnFirstDelete) {
          store.spot = store.replaceOnFirstDelete;
          store.version += 1;
          continue;
        }
        if (deletes.includes('spots/spot-1')) {
          store.spot = null;
          store.receipts = sets;
        }
        for (const path of deletes) {
          if (path !== 'spots/spot-1') delete store.locks[path];
        }
        store.committedWrites = { deletes, sets };
        return result;
      }
      throw new Error('retry exhausted');
    },
  };
}

function request(generation, claimant = 'claimer-1') {
  return {
    auth: { uid: FINDER },
    data: {
      spotId: 'spot-1',
      status: 'interested',
      interestedUserId: claimant,
      claimState: 'heading',
      claimGenerationId: generation,
    },
  };
}

describe('finderCancelSpot transaction retry', () => {
  it('does not apply a G1 delete after the spot becomes G2', async () => {
    const store = {
      version: 1,
      spot: {
        status: 'interested',
        finderId: FINDER,
        interestedUserId: 'claimer-1',
        claimState: 'heading',
        claimGenerationId: G1,
        claimStartedAt: 5,
      },
      locks: {
        'users/claimer-1/activeIncomingClaims/current': { spotId: 'spot-1', claimGenerationId: G1 },
      },
      replaceOnFirstDelete: {
        status: 'interested',
        finderId: FINDER,
        interestedUserId: 'claimer-2',
        claimState: 'heading',
        claimGenerationId: G2,
        claimStartedAt: 5,
      },
    };
    store.locks['users/claimer-2/activeIncomingClaims/current'] = { spotId: 'spot-1', claimGenerationId: G2 };
    const outcome = await finderCancelSpot(request(G1), {
      db: optimisticDb(store),
      checkRateLimit: async () => {},
    });
    expect(outcome).toEqual({ outcome: 'stale' });
    expect(store.spot.claimGenerationId).toBe(G2);
    expect(store.spot.interestedUserId).toBe('claimer-2');
    expect(store.locks['users/claimer-2/activeIncomingClaims/current'].claimGenerationId).toBe(G2);
    expect(store.receipts).toBeUndefined();
  });
});

// R2 reuses T920's occupied-state probes, but asserts preservation rather
// than treating the reproduced deletion as a successful outcome.
describe('R2 finder cancellation lifecycle', () => {
  function fixture(extra = {}) {
    return {
      version: 1,
      spot: { finderId: FINDER, status: 'interested', interestedUserId: 'claimer-1',
        claimState: 'heading', claimGenerationId: G1, ...extra },
      locks: { 'users/claimer-1/activeIncomingClaims/current': { spotId: 'spot-1', claimGenerationId: G1 } },
    };
  }

  async function cancel(store, extra = {}, deps = {}) {
    const data = { ...request(G1).data, status: store.spot.status,
      interestedUserId: store.spot.interestedUserId ?? null,
      claimState: typeof store.spot.claimState === 'string' ? store.spot.claimState : null,
      claimGenerationId: store.spot.claimGenerationId ?? null, ...extra };
    return finderCancelSpot({ auth: { uid: FINDER }, data }, {
      db: optimisticDb(store), checkRateLimit: async () => {}, ...deps,
    });
  }

  it.each([
    ['arrived_pending_outcome', { status: 'occupied', claimState: 'arrived_pending_outcome' }],
    ['completed_success', { status: 'occupied', claimState: 'completed_success' }],
    ['unconfirmed', { status: 'occupied', claimState: 'unconfirmed' }],
    ['occupied with heading', { status: 'occupied' }],
    ['unknown status', { status: 'unknown' }],
    ['unknown claim state', { claimState: 'unknown' }],
    ['available with a claimant', { status: 'available' }],
    ['available with a claim state', { status: 'available', interestedUserId: null }],
    ['interested without a claimant', { interestedUserId: null }],
    ['self claim', { interestedUserId: FINDER }],
    ['generation claim without a state', { claimState: null }],
    ['malformed state', { claimState: 17 }],
    ['arrival evidence with live labels', { arrivedAt: 123 }],
    ['arrival evidence on available', { status: 'available', interestedUserId: null, claimState: null, arrivedAt: 123 }],
  ])('preserves %s without cancellation side effects', async (_label, extra) => {
    const store = fixture(extra), before = structuredClone(store.spot), locks = structuredClone(store.locks);
    expect(await cancel(store)).toEqual({ outcome: 'stale' });
    expect(store.spot).toEqual(before);
    expect(store.locks).toEqual(locks);
    expect(store.committedWrites).toEqual({ deletes: [], sets: [] });
    expect(store.receipts).toBeUndefined();
  });

  it.each(['committed', 'heading'])('preserves legitimate %s cancellation', async (claimState) => {
    const store = fixture({ claimState });
    expect(await cancel(store)).toEqual({ outcome: 'deleted' });
    expect(store.spot).toBeNull();
    expect(store.locks).toEqual({});
  });

  it('keeps the T920 non-owner terminal control denied without writes', async () => {
    const store = fixture({ finderId: 'another-finder', status: 'occupied', claimState: 'completed_success' });
    expect(await cancel(store)).toEqual({ outcome: 'not_owner' });
    expect(store.spot.claimState).toBe('completed_success');
    expect(store.committedWrites).toEqual({ deletes: [], sets: [] });
    expect(store.locks['users/claimer-1/activeIncomingClaims/current'].claimGenerationId).toBe(G1);
  });

  it.each(['arrived_pending_outcome', 'completed_success', 'unconfirmed'])('revalidates %s during retry', async (claimState) => {
    const store = fixture();
    expect(await cancel(store, {}, { allowTestHooks: true, afterReads: async () => {
      store.spot = { ...store.spot, status: 'occupied', claimState };
      store.version += 1;
    } })).toEqual({ outcome: 'stale' });
    expect(store.spot.claimState).toBe(claimState);
    expect(store.committedWrites).toEqual({ deletes: [], sets: [] });
    expect(store.locks['users/claimer-1/activeIncomingClaims/current'].claimGenerationId).toBe(G1);
  });
});
