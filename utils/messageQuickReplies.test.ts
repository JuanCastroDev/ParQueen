/**
 * WP-01 · Messages D-04 "No AI; local replies only".
 * The stage rules and strings mirror the frozen Final Messages reference
 * (messages-final-approved-20261215, src/final/msg/model.ts QUICK / stageOf).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '../i18n/en';
import es from '../i18n/es';
import { QUICK_REPLY_KEYS, quickReplyStageForPing, toQuickReplyPing, type QuickReplyPing, type QuickReplyStage } from './messageQuickReplies';

const NOW = Date.parse('2026-12-17T17:00:00.000Z');
const MIN = 60_000;

const SHARER = 'sharer-uid';
const FINDER = 'finder-uid';
const THIRD = 'third-uid';

function ping(overrides: Partial<QuickReplyPing> = {}): QuickReplyPing {
  return {
    finderId: SHARER,
    status: 'available',
    interestedUserId: null,
    reportedAt: NOW - 5 * MIN,
    expiresAt: NOW + 25 * MIN,
    pingMode: 'now',
    claimState: null,
    ...overrides,
  };
}
const claimed = (overrides: Partial<QuickReplyPing> = {}) =>
  ping({ status: 'interested', interestedUserId: FINDER, claimState: 'heading', ...overrides });

// Exact approved strings, [English, Spanish], in the approved order.
const APPROVED: Record<QuickReplyStage, [string, string][]> = {
  before: [['Is the spot still available?', '¿Sigue disponible el lugar?'], ['When are you leaving?', '¿A qué hora te vas?'], ['Which car?', '¿Cuál es tu carro?']],
  claim: [['On my way!', '¡Voy en camino!'], ["I'm nearby.", 'Ya estoy cerca.'], ['Which car?', '¿Cuál es tu carro?']],
  reserved: [['Still leaving at {time}?', '¿Sigues saliendo a las {time}?'], ['See you then!', '¡Nos vemos!'], ['Which car?', '¿Cuál es tu carro?']],
  arrived: [['Which car?', '¿Cuál es tu carro?'], ['Thanks!', '¡Gracias!']],
  share: [['Leaving soon.', 'Salgo pronto.'], ["I'm still here.", 'Sigo aquí.'], ['Thanks!', '¡Gracias!']],
  'share-claimed': [["I'm still here.", 'Sigo aquí.'], ['Which car?', '¿Cuál es tu carro?'], ['Thanks!', '¡Gracias!']],
};

describe('approved quick-reply strings (EN/ES parity)', () => {
  it.each(Object.keys(APPROVED) as QuickReplyStage[])('%s matches the frozen reference in both languages', stage => {
    const keys = QUICK_REPLY_KEYS[stage];
    expect(keys.map(k => [(en as Record<string, string>)[k], (es as Record<string, string>)[k]])).toEqual(APPROVED[stage]);
  });

  it('every quick-reply key exists in both languages with distinct, nonempty copy', () => {
    const keys = Object.keys(en).filter(k => k.startsWith('messages.quick'));
    expect(Object.keys(es).filter(k => k.startsWith('messages.quick')).sort()).toEqual(keys.sort());
    for (const key of keys) {
      expect((en as Record<string, string>)[key]?.trim()).toBeTruthy();
      expect((es as Record<string, string>)[key]?.trim()).toBeTruthy();
      expect((es as Record<string, string>)[key]).not.toBe((en as Record<string, string>)[key]);
    }
  });

  it('no quick-reply key is unused or missing from a stage', () => {
    const used = new Set(Object.values(QUICK_REPLY_KEYS).flat());
    const defined = Object.keys(en).filter(k => k.startsWith('messages.quick.'));
    expect([...used].sort()).toEqual(defined.sort());
  });

  it('the retired AI "suggested replies" label is gone', () => {
    expect(Object.keys(en).filter(k => /smart/i.test(k))).toEqual([]);
    expect(Object.keys(es).filter(k => /smart/i.test(k))).toEqual([]);
  });
});

describe('quickReplyStageForPing (approved stageOf)', () => {
  it('before claiming: a driver asking the sharer of a claimable Ping', () => {
    expect(quickReplyStageForPing(ping(), FINDER, SHARER, NOW)).toBe('before');
    // A Ping announced for later is still claimable before it goes live.
    expect(quickReplyStageForPing(ping({ reportedAt: NOW + 20 * MIN, expiresAt: NOW + 50 * MIN, pingMode: 'later' }), FINDER, SHARER, NOW)).toBe('before');
  });

  it('with a claim: the claimer, live Ping', () => {
    expect(quickReplyStageForPing(claimed(), FINDER, SHARER, NOW)).toBe('claim');
    expect(quickReplyStageForPing(claimed({ claimState: 'committed' }), FINDER, SHARER, NOW)).toBe('claim');
  });

  it('reserved for later: the claimer of a Ping that is not live yet', () => {
    expect(quickReplyStageForPing(claimed({ pingMode: 'later', reportedAt: NOW + 20 * MIN, expiresAt: NOW + 50 * MIN, claimState: 'committed' }), FINDER, SHARER, NOW)).toBe('reserved');
  });

  it('arrived: the claimer after arrival', () => {
    expect(quickReplyStageForPing(claimed({ claimState: 'arrived_pending_outcome' }), FINDER, SHARER, NOW)).toBe('arrived');
  });

  it('sharer: share while unclaimed, share-claimed while this driver holds the claim', () => {
    expect(quickReplyStageForPing(ping(), SHARER, FINDER, NOW)).toBe('share');
    expect(quickReplyStageForPing(claimed(), SHARER, FINDER, NOW)).toBe('share-claimed');
    expect(quickReplyStageForPing(claimed({ claimState: 'arrived_pending_outcome' }), SHARER, FINDER, NOW)).toBe('share-claimed');
  });

  it('no replies for ended, expired, occupied, stale or unknown Pings', () => {
    expect(quickReplyStageForPing(null, FINDER, SHARER, NOW)).toBeNull();
    expect(quickReplyStageForPing(undefined, FINDER, SHARER, NOW)).toBeNull();
    expect(quickReplyStageForPing(ping({ status: 'occupied' }), FINDER, SHARER, NOW)).toBeNull();
    expect(quickReplyStageForPing(ping({ expiresAt: NOW - 1 }), FINDER, SHARER, NOW)).toBeNull();
    expect(quickReplyStageForPing(claimed({ expiresAt: NOW - 1 }), SHARER, FINDER, NOW)).toBeNull();
    expect(quickReplyStageForPing(ping(), FINDER, SHARER, NOW, true)).toBeNull();
    expect(quickReplyStageForPing(claimed(), SHARER, FINDER, NOW, true)).toBeNull();
  });

  it('never guesses when the conversation is not between the two sides of this Ping', () => {
    // Claimed by someone else: a non-claimer gets nothing.
    expect(quickReplyStageForPing(claimed({ interestedUserId: THIRD }), FINDER, SHARER, NOW)).toBeNull();
    // The sharer talking to someone other than the claimer.
    expect(quickReplyStageForPing(claimed({ interestedUserId: THIRD }), SHARER, FINDER, NOW)).toBeNull();
    // The counterpart is not this Ping's sharer.
    expect(quickReplyStageForPing(ping(), FINDER, THIRD, NOW)).toBeNull();
    expect(quickReplyStageForPing(claimed(), FINDER, THIRD, NOW)).toBeNull();
    // Missing or identical identities.
    expect(quickReplyStageForPing(ping(), '', SHARER, NOW)).toBeNull();
    expect(quickReplyStageForPing(ping(), FINDER, '', NOW)).toBeNull();
    expect(quickReplyStageForPing(ping(), SHARER, SHARER, NOW)).toBeNull();
  });

  it('is a pure function of the Ping, the two drivers and the time: no message content is an input', () => {
    expect(quickReplyStageForPing.length).toBe(4);
  });
});

describe('toQuickReplyPing (temporary Ping bridge, read minimisation)', () => {
  const ts = (ms: number) => ({ toMillis: () => ms });
  const fullDoc = {
    finderId: SHARER, status: 'interested', interestedUserId: FINDER, claimState: 'heading', pingMode: 'now',
    reportedAt: ts(NOW - 5 * MIN), expiresAt: ts(NOW + 25 * MIN),
    // Fields a spots/{id} document also carries, which quick replies must never keep.
    lat: 40.81, lng: -73.95, geohash: 'dr72x', address: '123 Example St', title: 'Example',
    finderName: 'Fictional Sharer', interestedUserName: 'Fictional Finder', finderVehicleColor: 'Blue',
    interestedUserVehicleBrand: 'Example', etaMinutes: 4, holdRequestedBy: FINDER, rawSpot: { lat: 1 },
  };

  it('keeps only the fields the stage needs: no location, address, names or vehicle details', () => {
    const p = toQuickReplyPing(fullDoc)!;
    expect(Object.keys(p).sort()).toEqual(['claimState', 'expiresAt', 'finderId', 'interestedUserId', 'pingMode', 'reportedAt', 'status']);
    expect(p).toEqual({
      finderId: SHARER, status: 'interested', interestedUserId: FINDER, claimState: 'heading', pingMode: 'now',
      reportedAt: NOW - 5 * MIN, expiresAt: NOW + 25 * MIN,
    });
    expect(JSON.stringify(p)).not.toMatch(/40\.81|-73\.95|Example|Fictional|Blue|dr72x/);
  });

  it('treats a malformed or incomplete Ping as uncertain (null): no quick replies', () => {
    const base = { ...fullDoc };
    for (const bad of [
      null, undefined, 'x', 42, [],
      { ...base, finderId: '' }, { ...base, finderId: 7 }, { ...base, finderId: undefined },
      { ...base, status: 'closed' }, { ...base, status: undefined },
      { ...base, interestedUserId: 5 }, { ...base, interestedUserId: '' }, { ...base, claimState: {} },
      { ...base, pingMode: 'soon' },
      { ...base, reportedAt: undefined }, { ...base, expiresAt: undefined }, { ...base, expiresAt: 'not a date' }, { ...base, reportedAt: 0 },
    ]) {
      expect(toQuickReplyPing(bad)).toBeNull();
    }
  });

  it('accepts absent optional claim fields as "no claim"', () => {
    const { interestedUserId: _i, claimState: _c, pingMode: _m, ...rest } = fullDoc;
    const p = toQuickReplyPing({ ...rest, status: 'available' })!;
    expect(p.interestedUserId).toBeNull();
    expect(p.claimState).toBeNull();
    expect(p.pingMode).toBeNull();
    expect(quickReplyStageForPing(p, FINDER, SHARER, NOW)).toBe('before');
  });
});

// Repository-wide contract: no client source can reach the smart-reply callable.
const CLIENT_ROOTS = ['App.tsx', 'index.tsx', 'views', 'components', 'services', 'utils', 'hooks', 'i18n'];
function clientSourceFiles(): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    let st;
    try { st = statSync(p); } catch { return; }
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) {
        if (name === 'node_modules' || name.startsWith('.')) continue;
        walk(path.join(p, name));
      }
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(p) && !/\.test\.(ts|tsx|js)$/.test(p)) {
      out.push(p);
    }
  };
  CLIENT_ROOTS.forEach(root => walk(path.resolve(root)));
  return out;
}

describe('no client path to AI smart replies (SG-01)', () => {
  const files = clientSourceFiles();

  it('scans the client source tree', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.some(f => f.endsWith(path.join('views', 'MessagesView.tsx')))).toBe(true);
  });

  it('no client source names the generateSmartReplies callable or a smart-reply client', () => {
    const offenders = files.filter(f => /generateSmartReplies|createSmartReplyRequestKey|smartRepl/i.test(
      readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''),
    ));
    expect(offenders.map(f => path.relative(process.cwd(), f))).toEqual([]);
  });

  it('MessagesView does not import the AI service module', () => {
    const src = readFileSync(path.resolve('views/MessagesView.tsx'), 'utf8');
    expect(src).not.toMatch(/from ['"][^'"]*geminiService['"]/);
    expect(src).not.toMatch(/@google\/genai|generativelanguage|gemini/i);
  });
});

// Temporary Ping bridge (until WP-50): App passes the Ping only together with
// the chat it opened, and drops it whenever Messages is left or the account changes.
describe('App wiring of the explicit Ping context', () => {
  const app = readFileSync(path.resolve('App.tsx'), 'utf8');

  it('passes a Ping only with an explicit Ping-opened chat context', () => {
    expect(app).toContain('contextPingId={activeChatContext ? chatReturnSpotId : null}');
    expect(app.match(/contextPingId=/g)).toHaveLength(1);
    // The only writer of a non-null Ping is the explicit entry point (handleMessageUser).
    const writes = app.match(/setChatReturnSpotId\(([^)]*)\)/g) ?? [];
    expect(writes.filter(w => w !== 'setChatReturnSpotId(null)')).toEqual(['setChatReturnSpotId(returnSpotId ?? null)']);
  });

  it('clears the Ping when Messages is left by any route and when the account changes', () => {
    expect(app).toMatch(/useEffect\(\(\) => \{\s*if \(currentView !== AppView\.MESSAGES\) setChatReturnSpotId\(null\);\s*\}, \[currentView\]\);/);
    expect(app).toMatch(/useEffect\(\(\) => \{\s*setChatReturnSpotId\(null\);\s*\}, \[user\?\.id\]\);/);
  });
});
