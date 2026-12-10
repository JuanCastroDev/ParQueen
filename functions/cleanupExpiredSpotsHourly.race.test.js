'use strict';
const fs = require('fs');
const path = require('path');
const NOW = 1800000000000;
const ts = value => ({ toMillis: () => value });
const expired = extra => ({ status: 'available', expiresAt: ts(NOW - 1000), ...extra });

// The same source boundary as the retained T920 fault injection, without
// importing unrelated Functions or emulating a production invocation.
function loadCleanup(db, log) {
  const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  const start = source.indexOf('function isDurableArrivedPendingOutcome');
  const end = source.indexOf('// S-SPOT-1:', start);
  return new Function('db', 'Timestamp', 'onSchedule', 'isTimestampLike', 'console', 'exports',
    source.slice(start, end) + '; return exports.cleanupExpiredSpotsHourly;')(
    db, { now: () => ts(NOW) }, (_options, run) => run,
    require('./abandonedArrivalCleanup').isTimestampLike,
    { log }, {},
  );
}

function fixture(input, beforeWrite = () => {}, errors = {}) {
  const rows = new Map(Object.entries(input).map(([id, data]) => [id, { data, version: 1 }]));
  const logs = [], attempts = {}, preconditions = [];
  let reads = 0, closed = 0, hook, queue = [];
  const ref = id => ({ id });
  const snapshot = (id, row) => {
    const data = { ...row.data };
    return { id, ref: ref(id), updateTime: row.version, data: () => data };
  };
  const compare = (a, b) => a.data().expiresAt.toMillis() - b.data().expiresAt.toMillis() || a.id.localeCompare(b.id);
  const writer = {
    onWriteError: fn => { hook = fn; },
    delete: (document, precondition) => new Promise((resolve, reject) => {
      queue.push({ document, precondition, resolve, reject });
    }),
    flush: async () => {
      for (const { document, precondition, resolve, reject } of queue.splice(0)) {
        const id = document.id;
        preconditions.push(precondition);
        let failedAttempts = 0;
        while (true) {
          attempts[id] = (attempts[id] || 0) + 1;
          beforeWrite(id, rows, attempts[id]);
          const row = rows.get(id);
          const injected = errors[id]?.shift();
          const code = injected || (!row ? 5 : row.version !== precondition.lastUpdateTime ? 9 : null);
          if (!code) { rows.delete(id); resolve({}); break; }
          const error = { code, failedAttempts: ++failedAttempts, message: 'sensitive fixture identifier' };
          if (hook(error)) continue;
          reject(error);
          break;
        }
      }
    },
    close: async () => { await writer.flush(); closed++; },
  };
  const db = {
    bulkWriter: () => writer,
    collection: () => {
      let cursor, cutoff, limit = 500;
      return {
        where: function (_field, _operator, value) { cutoff = value; return this; },
        orderBy: function () { return this; },
        limit: function (value) { limit = value; return this; },
        startAfter: function (value) { cursor = value; return this; },
        get: async () => {
          reads++;
          const docs = [...rows].map(([id, row]) => snapshot(id, row))
            .filter(doc => doc.data().expiresAt?.toMillis() <= cutoff.toMillis())
            .sort(compare).filter(doc => !cursor || compare(doc, cursor) > 0).slice(0, limit);
          return { docs, size: docs.length, empty: !docs.length };
        },
      };
    },
    // Defective baseline adapter retained so the safety assertion can be run
    // against the old implementation, rather than failing on a missing mock.
    batch: () => {
      const deletes = [];
      return { delete: document => deletes.push(document), commit: async () => {
        for (const document of deletes) { beforeWrite(document.id, rows, 1); rows.delete(document.id); }
      } };
    },
  };
  return { db, rows, logs, attempts, preconditions, run: loadCleanup(db, line => logs.push(line)),
    get reads() { return reads; }, get closed() { return closed; } };
}

describe('R1 conditional expired Ping cleanup', () => {
  it('deletes an unchanged expired Ping and counts only an acknowledged deletion', async () => {
    const f = fixture({ ordinary: expired() });
    await f.run();
    expect(f.rows.size).toBe(0);
    expect(f.logs.join()).toContain('deleted=1');
    expect(f.preconditions).toEqual([{ lastUpdateTime: 1 }]);
    expect(f.closed).toBe(1);
  });

  it.each(['arrived_pending_outcome', 'completed_success', 'unconfirmed'])('retains a concurrent %s transition', async claimState => {
    const f = fixture({ race: expired({ status: 'interested' }) }, (id, rows) => {
      rows.set(id, { version: 2, data: expired({ status: 'occupied', claimState, arrivedAt: ts(NOW) }) });
    });
    await f.run();
    expect(f.rows.has('race')).toBe(true);
    expect(f.rows.get('race').data.claimState).toBe(claimState);
    expect(f.logs.join()).toContain('deleted=0');
    expect(f.logs.join()).toContain('changed=1');
  });

  it.each(['extension', 'replacement', 'unrelated-edit'])('does not delete a concurrent %s', async change => {
    const f = fixture({ race: expired() }, (id, rows) => rows.set(id, {
      version: 2, data: change === 'extension' ? expired({ expiresAt: ts(NOW + 10000) }) : expired({ finderId: 'replacement' }),
    }));
    await f.run();
    expect(f.rows.has('race')).toBe(true);
    expect(f.logs.join()).toContain('deleted=0');
  });

  it('does not count a concurrent deletion as its own successful deletion', async () => {
    const f = fixture({ race: expired() }, (id, rows) => rows.delete(id));
    await f.run();
    expect(f.logs.join()).toContain('deleted=0');
    expect(f.logs.join()).toContain('changed=1');
  });

  it('one conflict does not abort unrelated eligible deletes', async () => {
    const f = fixture({ conflict: expired(), eligible: expired() }, (id, rows) => {
      if (id === 'conflict') rows.get(id).version++;
    });
    await f.run();
    expect([...f.rows.keys()]).toEqual(['conflict']);
    expect(f.logs.join()).toContain('deleted=1');
  });

  it('preserves the retention matrix, including legacy and malformed arrival timestamps', async () => {
    const shapes = {
      pendingMissing: expired({ status: 'occupied', claimState: 'arrived_pending_outcome' }),
      pendingMalformed: expired({ status: 'occupied', claimState: 'arrived_pending_outcome', arrivedAt: 'invalid' }),
      pending: expired({ status: 'occupied', claimState: 'arrived_pending_outcome', arrivedAt: ts(NOW) }),
      success: expired({ status: 'occupied', claimState: 'completed_success', arrivedAt: ts(NOW) }),
      unconfirmed: expired({ status: 'occupied', claimState: 'unconfirmed', arrivedAt: ts(NOW) }),
      malformedSuccess: expired({ status: 'occupied', claimState: 'completed_success', arrivedAt: 'invalid' }),
      missingUnconfirmed: expired({ status: 'occupied', claimState: 'unconfirmed' }),
      legacy: expired({ status: 'occupied', claimState: 'heading' }),
      missingSuccess: expired({ status: 'occupied', claimState: 'completed_success' }),
      malformedUnconfirmed: expired({ status: 'occupied', claimState: 'unconfirmed', arrivedAt: 'invalid' }),
      nonfinite: expired({ status: 'occupied', claimState: 'completed_success', arrivedAt: ts(NaN) }),
      throwing: expired({ status: 'occupied', claimState: 'unconfirmed', arrivedAt: { toMillis() { throw new Error('invalid'); } } }),
      available: expired(),
    };
    const f = fixture(shapes);
    await f.run();
    expect([...f.rows.keys()]).toEqual(['pendingMissing', 'pendingMalformed', 'pending', 'success', 'unconfirmed']);
    expect(f.logs.join()).toContain('deleted=8 keptArrived=5');
  });

  it('advances beyond full retained pages without looping', async () => {
    const rows = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [
      'retained-' + String(i).padStart(4, '0'), expired({ expiresAt: ts(NOW - 2000), status: 'occupied', claimState: 'arrived_pending_outcome' }),
    ]));
    rows.later = expired();
    const f = fixture(rows);
    await f.run();
    expect(f.rows.has('later')).toBe(false);
    expect(f.rows.size).toBe(1000);
    expect(f.reads).toBe(3);
    expect(f.logs.join()).toContain('deleted=1 keptArrived=1000');
  });

  it('bounds transient retries while allowing other deletions and reports failures without identifiers', async () => {
    const f = fixture({ transient: expired(), permanent: expired(), ok: expired() }, undefined,
      { transient: [14, 14, 14, 14], permanent: [7] });
    await expect(f.run()).rejects.toThrow('failed deletions');
    expect(f.attempts).toEqual({ ok: 1, permanent: 1, transient: 3 });
    expect(f.rows.has('ok')).toBe(false);
    expect(f.logs.join()).toContain('deleted=1 keptArrived=0 changed=0 failed=2');
    expect(f.logs.join()).not.toMatch(/transient|permanent|sensitive|replacement/);
    expect(f.closed).toBe(1);
  });

  it('retries a transient error with the original precondition and succeeds', async () => {
    const f = fixture({ retry: expired() }, undefined, { retry: [14] });
    await f.run();
    expect(f.attempts.retry).toBe(2);
    expect(f.logs.join()).toContain('deleted=1');
  });

  it('a conflict encountered on retry is never retried without the precondition', async () => {
    const f = fixture({ race: expired() }, (id, rows, attempt) => {
      if (attempt === 2) rows.get(id).version++;
    }, { race: [14] });
    await f.run();
    expect(f.rows.has('race')).toBe(true);
    expect(f.attempts.race).toBe(2);
    expect(f.logs.join()).toContain('deleted=0');
  });

  it('fails closed for an unavailable update time without blocking other deletes', async () => {
    const f = fixture({ missing: expired(), ordinary: expired() });
    f.rows.get('missing').version = undefined;
    await expect(f.run()).rejects.toThrow('failed deletions');
    expect(f.rows.has('missing')).toBe(true);
    expect(f.rows.has('ordinary')).toBe(false);
    expect(f.logs.join()).toContain('deleted=1 keptArrived=0 changed=0 failed=1');
  });

  it('closes the writer and preserves confirmed counts if a later query fails', async () => {
    const f = fixture(Object.fromEntries(Array.from({ length: 501 }, (_, i) => ['row-' + i, expired()])));
    const collection = f.db.collection;
    let queries = 0;
    f.db.collection = () => {
      const query = collection();
      const get = query.get;
      query.get = async () => {
        if (++queries === 2) throw new Error('query unavailable');
        return get();
      };
      return query;
    };
    await expect(f.run()).rejects.toThrow('query unavailable');
    expect(f.logs.join()).toContain('deleted=500');
    expect(queries).toBe(2);
    expect(f.closed).toBe(1);
  });
});
