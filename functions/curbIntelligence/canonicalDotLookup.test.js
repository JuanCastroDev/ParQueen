import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { runCanonicalDotLookup } = require('./canonicalDotLookup');
const { loadCanonicalRules } = require('./canonicalRuleSources');
const { buildHighConfidenceResponse } = require('./canonicalCurbPublicResponse');

const identity = Object.freeze({
  schemaVersion: 2,
  jurisdiction: 'NYC',
  officialBlockFaceId: '1000000001',
  csclSide: 'LEFT',
  names: {
    borough: 'Bronx',
    onStreet: 'MARAN PLACE',
    fromStreet: 'WHITE PLAINS ROAD',
    toStreet: 'LURTING AVENUE',
    aliases: ['MARAN PL'],
  },
  side: { cardinal: 'North' },
});
const baseRow = Object.freeze({
  record_type: 'Current',
  sign_design_voided_on_date: null,
  borough: 'Bronx',
  on_street: 'MARAN PLACE',
  from_street: 'WHITE PLAINS ROAD',
  to_street: 'LURTING AVENUE',
  side_of_street: 'N',
  order_number: 'P-100',
  sign_code: 'PS-1',
  sign_description: 'NO STANDING MON-FRI 4PM-7PM <->',
});
const source = rows => ({
  query: vi.fn(async () => ({
    rows,
    completeness: { state: 'COMPLETE', reason: null },
    sourceVersion: { resourceId: 'nfid-uabd', version: 'dot-v1' },
  })),
});
const resolver = (officialBlockFaceId = '1000000001') => ({
  resolve: vi.fn(async () => ({
    ok: true,
    returnCode: '00',
    officialBlockFaceId,
    sourceVersion: 'geosupport-v1',
  })),
});

describe('runCanonicalDotLookup', () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ['NO PARKING (SANITATION BROOM SYMBOL) MON 8AM-9AM EXCEPT 2 HOUR PARKING <->', ['cleaning', 'timeLimits']],
    ['NO STANDING EXCEPT 2 HOUR PARKING MON 9AM-7PM <->', ['restrictions', 'timeLimits']],
    ['2 HOUR METERED PARKING EXCEPT AUTHORIZED VEHICLES <->', ['meters', 'timeLimits']],
  ])('downgrades every affected category of unsupported compound %s', async (sign_description, categories) => {
    const result = await runCanonicalDotLookup({ identity }, {
      dotSource: source([{ ...baseRow, sign_description }]), blockfaceResolver: resolver(),
    });
    for (const category of categories) expect(result.regulationCoverage[category]).toBe('incomplete');
    expect(result.rules).toEqual([]);
  });

  it('bounds the default source to the official Current inventory and rejects truncation', async () => {
    // DOT's record_type metadata defines Current sign orders as the current
    // asset inventory; repair orders are historical. Unknown injected rows
    // remain conservative without expanding this live inventory query.
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => [baseRow] }));
    const result = await runCanonicalDotLookup({ identity }, { fetchFn, blockfaceResolver: resolver() });
    const params = new URL(fetchFn.mock.calls[0][0]).searchParams;
    expect(params.get('$where')).toContain("record_type='Current'");
    expect(params.get('$where')).toContain('sign_design_voided_on_date IS NULL');
    expect(params.get('$where')).toContain("upper(borough)='BRONX'");
    expect(params.get('$limit')).toBe('201');
    expect(params.get('$order')).toBe(':id');
    expect(result.rules).toHaveLength(1);
    const truncated = await runCanonicalDotLookup({ identity }, {
      fetchFn: async () => ({ ok: true, json: async () => Array(201).fill(baseRow) }), blockfaceResolver: resolver(),
    });
    expect(truncated.state).toBe('unavailable');
    expect(truncated.rules).toEqual([]);
  });

  it.each(['NO STOPPING ANYTIME -->', 'NO STANDING EXCEPT AUTHORIZED VEHICLES <->', 'UNRESOLVED CURB REGULATION <->'])('R5 retains category uncertainty for %s', async (sign_description) => {
    const result = await runCanonicalDotLookup({ identity }, { dotSource: source([baseRow, { ...baseRow, sign_description }]), blockfaceResolver: resolver() });
    expect(result.state).toBe('complete'); // Retrieval is complete; interpretation is not.
    expect(result.rules).toHaveLength(1);
    expect(result.regulationCoverage.restrictions).toBe('incomplete');
  });

  it('R5 excludes proven irrelevant, obsolete and opposite-face signs without contamination', async () => {
    const result = await runCanonicalDotLookup({ identity }, { dotSource: source([
      baseRow, { ...baseRow, sign_description: 'ONE WAY -->' },
      { ...baseRow, record_type: 'Historical', sign_description: 'UNRESOLVED' },
      { ...baseRow, side_of_street: 'S', sign_description: 'NO STOPPING ANYTIME -->' },
    ]), blockfaceResolver: resolver() });
    expect(result.regulationCoverage.restrictions).toBe('verified');
    expect(result.regulationCoverage.timeLimits).toBe('verified_empty');
  });

  it('R5 preserves the supported prohibition in a v1 partial response, with retrieval kept complete', async () => {
    const { sources, selected } = await loadCanonicalRules(identity, { dotSource: source([
      baseRow, { ...baseRow, sign_description: 'NO STOPPING ANYTIME -->' },
      { ...baseRow, sign_description: 'NO STANDING EXCEPT AUTHORIZED VEHICLES <->' },
    ]), blockfaceResolver: resolver(), parkNycLookup: async () => ({ state: 'unavailable' }) });
    const result = buildHighConfidenceResponse({ segmentId: 'curb2_' + 'a'.repeat(32), streetName: 'MARAN PLACE', sideLabel: 'North' },
      { ...selected, sources }, { includeExtended: true });
    expect(sources.dot.state).toBe('complete');
    expect(result.responseVersion).toBe(1);
    expect(result.regulationStatus).toBe('partial');
    expect(result.regulationCompleteness).toBe('incomplete');
    expect(result.publicRules).toHaveLength(1);
    expect(result.publicRules[0].type).toBe('noStanding');
    expect(result.ruleSummary.meterAvailability).toBe('unavailable');
    expect(result).not.toHaveProperty('regulationCoverage'); // Do not add fields rejected by old clients.
  });

  it.each([{ side_of_street: null }, { record_type: 'Unrecognized' }, { sign_description: 'NO PARKING UNKNOWN HOURS <->' }])('R5 conservatively handles ambiguous metadata or parsing: %j', async extra => {
    const result = await runCanonicalDotLookup({ identity }, { dotSource: source([baseRow, { ...baseRow, ...extra }]), blockfaceResolver: resolver() });
    expect(result.regulationCoverage.restrictions).toBe('incomplete');
    expect(result.rules).toHaveLength(1);
  });

  it('R5 does not treat unsupported cleaning exceptions or unresolved face lookup as verified absence', async () => {
    const cleaning = { ...baseRow, sign_description: 'NO PARKING (SANITATION BROOM SYMBOL) MON 8AM-9AM EXCEPT AUTHORIZED VEHICLES <->' };
    const result = await runCanonicalDotLookup({ identity }, { dotSource: source([baseRow, cleaning]), blockfaceResolver: resolver() });
    expect(result.regulationCoverage.cleaning).toBe('incomplete');
    expect(result.rules).toHaveLength(1);
    const unresolved = await runCanonicalDotLookup({ identity }, { dotSource: source([baseRow]), blockfaceResolver: resolver(null) });
    expect(unresolved.regulationCoverage.restrictions).toBe('incomplete');
    expect(unresolved.rules).toEqual([]);
  });

  it('resolves one unique Function 3C tuple and parses whole-face rule dimensions', async () => {
    const dotSource = source([
      { ...baseRow, sign_description: 'NO PARKING (SANITATION BROOM SYMBOL) MON 8AM-9:30AM <->' },
      baseRow,
      { ...baseRow, sign_code: 'R7-1', sign_description: '2 HOUR PARKING MON-SAT 9AM-7PM <->' },
    ]);
    const blockfaceResolver = resolver();

    const result = await runCanonicalDotLookup({ identity }, { dotSource, blockfaceResolver });

    expect(result.state).toBe('complete');
    expect(result.rules.map(rule => rule.category).sort())
      .toEqual(['cleaning', 'restriction', 'timeLimit']);
    const publishedSides = result.rules.flatMap(rule => rule.schedules || []).map(schedule => schedule.side);
    expect(publishedSides.length).toBeGreaterThan(0);
    expect(publishedSides.every(side => side === 'North')).toBe(true);
    expect(blockfaceResolver.resolve).toHaveBeenCalledOnce();
    expect(blockfaceResolver.resolve).toHaveBeenCalledWith(expect.objectContaining({
      borough: 'BRONX',
      onStreet: 'MARAN PLACE',
      crossStreetOne: 'WHITE PLAINS ROAD',
      crossStreetTwo: 'LURTING AVENUE',
      compassDirection: 'N',
    }));
  });

  it('accepts aliases and reversed bounds but omits wrong-side rows', async () => {
    const result = await runCanonicalDotLookup({ identity }, {
      dotSource: source([
        {
          ...baseRow,
          on_street: 'MARAN PL',
          from_street: 'LURTING AVENUE',
          to_street: 'WHITE PLAINS ROAD',
        },
        { ...baseRow, order_number: 'P-200', side_of_street: 'S' },
      ]),
      blockfaceResolver: resolver(),
    });

    expect(result.rules).toHaveLength(1);
    expect(result.rules[0].category).toBe('restriction');
  });

  it('filters historical, voided, partial-face, and mismatched Block Face rows', async () => {
    const ignored = [
      { ...baseRow, record_type: 'Historical' },
      { ...baseRow, sign_design_voided_on_date: '2020-01-01' },
      { ...baseRow, sign_description: 'NO STANDING MON-FRI 4PM-7PM -->' },
    ];
    const filtered = await runCanonicalDotLookup({ identity }, {
      dotSource: source(ignored),
      blockfaceResolver: resolver(),
    });
    const mismatch = await runCanonicalDotLookup({ identity }, {
      dotSource: source([baseRow]),
      blockfaceResolver: resolver('9999999999'),
    });

    expect(filtered).toMatchObject({ state: 'complete', rules: [] });
    expect(mismatch).toMatchObject({ state: 'complete', rules: [] });
    expect(mismatch.reasons).toContain('official_blockface_mismatch');
  });

  it('returns unavailable on the shared 2.5 second source deadline without retry', async () => {
    vi.useFakeTimers();
    const dotSource = {
      query: vi.fn(({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      })),
    };
    const pending = runCanonicalDotLookup({ identity }, { dotSource, blockfaceResolver: resolver() });

    await vi.advanceTimersByTimeAsync(2500);

    await expect(pending).resolves.toEqual({
      state: 'unavailable',
      reason: 'execution_timeout',
      rules: [],
    });
    expect(dotSource.query).toHaveBeenCalledOnce();
  });

  it('asks DOT for either cross-street order in one valid clause', async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      json: async () => [],
    }));
    const result = await runCanonicalDotLookup({ identity }, {
      fetchFn,
      blockfaceResolver: resolver(),
    });
    const where = new URL(fetchFn.mock.calls[0][0]).searchParams.get('$where');
    expect(where).toContain("(upper(from_street)='WHITE PLAINS ROAD' AND upper(to_street)='LURTING AVENUE') OR (upper(from_street)='LURTING AVENUE' AND upper(to_street)='WHITE PLAINS ROAD')");
    expect(where).not.toContain('AND OR');
    expect(result).toMatchObject({ state: 'complete', rules: [] });
  });
});
