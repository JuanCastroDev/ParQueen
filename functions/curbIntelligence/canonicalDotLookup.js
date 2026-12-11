'use strict';

const { osmNameToDOT, dotSideToCardinal, stripNYCODNoise } = require('../nycOpenDataNormalizer');
const { parseNYCOpenDataRestriction, isCurrentUnvoidedRow, classifyExtent, DEFERRED_MARKERS } = require('../nycOpenDataRestriction');
const { CATEGORIES, categoriesForSign, categoryOf } = require('./regulationCoverage');
const { classifyStreetCleaningSign } = require('./cleaningClassifier');
const { normalizeBlockFaceId } = require('./curbIdentity');
const { CURB_RESOLUTION_POLICY } = require('./curbResolutionPolicy');
const { childBudgetMs } = require('./requestDeadline');
const { letterForCardinal } = require('./productMeterModel');

const RESOURCE_ID = 'nfid-uabd';
const DATA_URL = `https://data.cityofnewyork.us/resource/${RESOURCE_ID}.json`;
const MAX_ROWS = 200;
const DISPLAY_CARDINALS = new Set(['Northeast', 'Southeast', 'Southwest', 'Northwest']);
const COMPASS_LETTERS = ['N', 'S', 'E', 'W'];

const unavailable = reason => ({ state: 'unavailable', reason, rules: [] });
const text = value => (typeof value === 'string' && value.trim()
  ? value.trim().toUpperCase() : null);
const dotName = value => text(osmNameToDOT(value));

function context(identity) {
  const names = identity?.names;
  const cardinal = identity?.side?.cardinal;
  const side = letterForCardinal(cardinal);
  const displayDiagonal = DISPLAY_CARDINALS.has(cardinal);
  const blockFaceId = normalizeBlockFaceId(identity?.officialBlockFaceId);
  if (identity?.schemaVersion !== 2 || identity?.jurisdiction !== 'NYC'
    || !blockFaceId || (!side && !displayDiagonal) || !names) return null;
  const onStreetNames = [...new Set([
    names.onStreet,
    ...(Array.isArray(names.aliases) ? names.aliases : []),
  ].map(dotName).filter(Boolean))];
  const bounds = [dotName(names.fromStreet), dotName(names.toStreet)];
  const borough = text(names.borough);
  return onStreetNames.length && bounds.every(Boolean) && borough
    ? { blockFaceId, onStreetNames, bounds, borough, side, cardinal, displayDiagonal } : null;
}

function sameBounds(row, bounds) {
  const actual = [dotName(row?.from_street), dotName(row?.to_street)];
  return (actual[0] === bounds[0] && actual[1] === bounds[1])
    || (actual[0] === bounds[1] && actual[1] === bounds[0]);
}

function rowSideLetter(row) {
  const raw = text(row?.side_of_street);
  if (!raw) return null;
  return letterForCardinal(dotSideToCardinal(raw)) || (COMPASS_LETTERS.includes(raw) ? raw : null);
}

function sameSide(row, acceptedSides) {
  const letter = rowSideLetter(row);
  return Boolean(letter && acceptedSides.includes(letter));
}

async function officialSides(identity, blockFaceId, blockfaceResolver, signal) {
  const borough = text(identity?.names?.borough);
  const matched = [];
  for (const compassDirection of COMPASS_LETTERS) {
    if (signal?.aborted) throw new Error('request_aborted');
    const result = await blockfaceResolver.resolve({
      borough,
      onStreet: identity.names.onStreet,
      crossStreetOne: identity.names.fromStreet,
      crossStreetTwo: identity.names.toStreet,
      compassDirection,
      signal,
    });
    if (normalizeBlockFaceId(result?.officialBlockFaceId) === blockFaceId) {
      matched.push(compassDirection);
    }
  }
  return matched;
}

function wholeFace(row) {
  return classifyExtent(stripNYCODNoise(String(row?.sign_description || '')).provenance.arrows) === 'whole_face';
}

function tupleFor(row) {
  const cardinal = dotSideToCardinal(row.side_of_street);
  return {
    borough: text(row.borough),
    onStreet: dotName(row.on_street),
    crossStreetOne: dotName(row.from_street),
    crossStreetTwo: dotName(row.to_street),
    compassDirection: letterForCardinal(cardinal) || text(row.side_of_street),
  };
}

function tupleKey(tuple) {
  const bounds = [tuple.crossStreetOne, tuple.crossStreetTwo].sort();
  return JSON.stringify([tuple.borough, tuple.onStreet, bounds, tuple.compassDirection]);
}

function defaultDotSource(options) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  return {
    async query({ identity, signal }) {
      const curb = context(identity);
      if (!curb) return { rows: [], completeness: { state: 'INCOMPLETE', reason: 'invalid_identity' } };
      const from = curb.bounds[0].replace(/'/g, "''");
      const to = curb.bounds[1].replace(/'/g, "''");
      const names = curb.onStreetNames.map(name => `'${name.replace(/'/g, "''")}'`).join(',');
      const where = [
        "record_type='Current'",
        'sign_design_voided_on_date IS NULL',
        `upper(borough)='${curb.borough.replace(/'/g, "''")}'`,
        `upper(on_street) in(${names})`,
        `((upper(from_street)='${from}' AND upper(to_street)='${to}') OR (upper(from_street)='${to}' AND upper(to_street)='${from}'))`,
      ].join(' AND ');
      const parameters = new URLSearchParams({
        '$where': where,
        '$limit': String(MAX_ROWS + 1),
        '$order': ':id',
      });
      const headers = { Accept: 'application/json' };
      const token = options.getSocrataToken?.();
      if (token) headers['X-App-Token'] = token;
      const response = await fetchFn(`${DATA_URL}?${parameters}`, { headers, signal });
      if (!response?.ok) throw new Error('source_unavailable');
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('source_response_malformed');
      if (rows.length > MAX_ROWS) throw new Error('source_truncated');
      return {
        rows,
        completeness: { state: 'COMPLETE', reason: null },
        sourceVersion: { resourceId: RESOURCE_ID, version: 'live-current' },
      };
    },
  };
}

async function bounded(operation, parentSignal, deadlineAt) {
  if (parentSignal?.aborted) return { ok: false, reason: 'execution_timeout' };
  const budget = childBudgetMs(CURB_RESOLUTION_POLICY.sourceDeadlineMs, {
    deadlineAt,
    signal: parentSignal,
  });
  if (budget <= 0) return { ok: false, reason: 'execution_timeout' };
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  parentSignal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, budget);
  try {
    return { ok: true, value: await operation(controller.signal) };
  } catch {
    return { ok: false, reason: timedOut || parentSignal?.aborted ? 'execution_timeout' : 'source_unavailable' };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', abort);
  }
}

function publicRule(row, curb) {
  if (!wholeFace(row)) return null;
  // These parsers establish one category only. A compound sign cannot borrow
  // that interpretation for its other terms or supply an invented schedule.
  if (categoriesForSign(row.sign_description).length !== 1) return null;
  const cleaning = classifyStreetCleaningSign(row, {
    street: curb.onStreetNames[0],
    fromCross: curb.bounds[0],
    toCross: curb.bounds[1],
    side: curb.cardinal,
  });
  if (cleaning.classified) {
    const description = String(row.sign_description).toUpperCase();
    if (/\bEXCEPT|\bEXCLUDING/.test(description) || DEFERRED_MARKERS.some(marker => description.includes(marker))) return null;
    return { category: 'cleaning', source: 'dot', schedules: [cleaning.schedule] };
  }
  const parsed = parseNYCOpenDataRestriction(row.sign_description);
  if (!parsed.ok || parsed.extent !== 'whole_face') return null;
  const schedules = parsed.anytime
    ? [{ side: curb.cardinal, days: parsed.days, anytime: true }]
    : parsed.windows.map(window => ({
      side: curb.cardinal,
      days: parsed.days,
      startTime: window.startTime,
      endTime: window.endTime,
      anytime: false,
    }));
  return {
    category: parsed.kind === 'timeLimited' ? 'timeLimit' : 'restriction',
    type: parsed.kind,
    source: 'dot',
    restrictionLevel: parsed.restrictionLevel,
    schedules,
    ...(parsed.kind === 'timeLimited'
      ? { maxStayMinutes: parsed.hourLimit * 60 } : {}),
  };
}

async function runCanonicalDotLookup(input = {}, options = {}) {
  const curb = context(input.identity);
  if (!curb) return unavailable('invalid_identity');
  const dotSource = options.dotSource || defaultDotSource(options);
  const blockfaceResolver = options.blockfaceResolver;
  if (!blockfaceResolver || typeof blockfaceResolver.resolve !== 'function') {
    return unavailable('official_blockface_lookup_unavailable');
  }

  const attempt = await bounded(async (signal) => {
    const snapshot = await dotSource.query({ identity: input.identity, signal });
    if (snapshot?.completeness?.state !== 'COMPLETE' || !Array.isArray(snapshot.rows)) {
      return unavailable('candidate_source_incomplete');
    }
    const acceptedSides = curb.displayDiagonal
      ? await officialSides(input.identity, curb.blockFaceId, blockfaceResolver, signal)
      : [curb.side];
    if (!acceptedSides.length) return unavailable('official_blockface_mismatch');
    const regulationCoverage = Object.fromEntries(CATEGORIES.map(category => [category, 'verified_empty']));
    const uncertain = row => categoriesForSign(row?.sign_description).forEach(category => { regulationCoverage[category] = 'incomplete'; });
    const rows = [];
    for (const row of snapshot.rows) {
      // Unknown labels are not evidence that an otherwise applicable sign is obsolete.
      if (row?.record_type === 'Historical') continue;
      if (row?.sign_design_voided_on_date != null && String(row.sign_design_voided_on_date).trim()) continue;
      const street = dotName(row?.on_street), side = rowSideLetter(row);
      const boundsKnown = dotName(row?.from_street) && dotName(row?.to_street);
      if ((street && !curb.onStreetNames.includes(street))
        || (text(row?.borough) && text(row.borough) !== curb.borough)
        || (boundsKnown && !sameBounds(row, curb.bounds)) || (side && !sameSide(row, acceptedSides))) continue;
      if (!isCurrentUnvoidedRow(row) || !street || !boundsKnown || !side) { uncertain(row); continue; }
      rows.push(row);
    }
    const tupleResults = new Map();
    const matchingRows = [];
    let mismatch = false;
    for (const row of rows) {
      const tuple = tupleFor(row);
      const key = tupleKey(tuple);
      if (!tupleResults.has(key)) {
        tupleResults.set(key, await blockfaceResolver.resolve({ ...tuple, signal }));
      }
      const resolvedFace = normalizeBlockFaceId(tupleResults.get(key)?.officialBlockFaceId);
      if (resolvedFace === curb.blockFaceId) matchingRows.push(row);
      else { mismatch = true; if (!resolvedFace) uncertain(row); }
    }
    const rules = [];
    for (const row of matchingRows) {
      if (!categoriesForSign(row.sign_description).length) continue;
      const rule = publicRule(row, curb);
      if (!rule) { uncertain(row); continue; }
      rules.push(rule);
      const category = categoryOf(rule);
      if (category === 'timeLimits' && (!Number.isSafeInteger(rule.maxStayMinutes) || rule.maxStayMinutes <= 0)) regulationCoverage[category] = 'incomplete';
      else if (regulationCoverage[category] !== 'incomplete') regulationCoverage[category] = 'verified';
    }
    const uniqueRules = [...new Map(rules.map(rule => [JSON.stringify(rule), rule])).values()];
    return {
      state: 'complete',
      rules: uniqueRules,
      regulationCoverage,
      reasons: mismatch ? ['official_blockface_mismatch'] : [],
    };
  }, input.signal, input.deadlineAt ?? options.deadlineAt);
  return attempt.ok ? attempt.value : unavailable(attempt.reason);
}

module.exports = { runCanonicalDotLookup };
