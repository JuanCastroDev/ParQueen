import { describe, expect, it, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const { normalizeCsclRow } = require('./csclNormalizer');
const { createCsclCandidateStore } = require('./csclSocrataAdapter');
const { buildCanonicalSearchEnvelope } = require('./canonicalSearchEnvelope');
const {
  resolveCanonicalCurb,
  hasPrimaryTopologyAuthority,
} = require('./canonicalCurbResolver');
const { proveCanonicalCurbIdentity } = require('./canonicalCurbIdentityProof');
const { createPrivateBlockfaceResolver } = require('./privateBlockfaceResolver');
const { runCanonicalDotLookup } = require('./canonicalDotLookup');
const { loadCanonicalRules } = require('./canonicalRuleSources');
const {
  ADMISSION_PATH,
  PACKAGED_INDEX_PATH,
  loadOfficialCrossStreetAuthority,
  openOfficialCrossStreetAuthority,
  readOfficialCrossStreetAuthority,
} = require('./officialCrossStreetAuthority');

const FIXTURE = require('./fixtures/officialCrossStreetCsclRows.json');
const SERVICE_URL = 'https://local-demo-disabled.run.app';
const IMAGE = 'parqueen-curb-resolver:2a8';
const ACCEPTED = Object.freeze({
  98053: {
    onStreet: 'MELVILLE STREET', fromStreet: 'VAN NEST AVENUE', toStreet: 'MORRIS PARK AVENUE', segmentId: '0085847',
  },
  820: { fromStreet: 'CEDAR STREET', toStreet: 'LIBERTY STREET', segmentId: '0023184' },
  40573: {
    onStreet: 'VAN NEST AVENUE', fromStreet: 'MELVILLE STREET', toStreet: 'TAYLOR AVENUE', segmentId: '0085848',
  },
  56255: {
    onStreet: 'MORRIS PARK AVENUE', fromStreet: 'VAN BUREN STREET', toStreet: 'MELVILLE STREET', segmentId: '0079542',
  },
  79741: { fromStreet: 'WASHINGTON STREET', toStreet: 'WEST STREET' },
  91090: { fromStreet: 'SHORE BOULEVARD', toStreet: 'HAMPTON AVENUE' },
  31380: { fromStreet: '113 AVENUE', toStreet: 'MURDOCK AVENUE' },
  55421: { fromStreet: 'KELLY BOULEVARD', toStreet: 'FRASER STREET' },
});
const REJECTED = Object.freeze({
  61170: 'lion_node_name_conflict',
  79867: 'lion_node_ambiguous',
  98247: 'lion_node_name_conflict',
  82117: 'lion_cross_street_missing',
});

function dockerBin() {
  const standard = 'C:/Program Files/Docker/Docker/resources/bin/docker.exe';
  return existsSync(standard) ? standard : 'docker';
}

function imageReady() {
  const result = spawnSync(dockerBin(), ['image', 'inspect', IMAGE], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return result.status === 0;
}

const geosupportAvailable = imageReady();
let geosupport = null;

function startGeosupport() {
  const script = [
    'import json, sys',
    'from resolver_service.native_adapter import Geosupport26CAdapter',
    'from resolver_service.service import ResolverService',
    'service = ResolverService(Geosupport26CAdapter())',
    'for line in sys.stdin:',
    '    line = line.strip()',
    '    if not line: continue',
    '    result = service.resolve_payload(json.loads(line))',
    '    sys.stdout.write("PARQUEEN_GEO " + json.dumps({"status": result.status_code, "payload": result.payload}) + "\\n")',
    '    sys.stdout.flush()',
  ].join('\n');
  const child = spawn(dockerBin(), [
    'run', '-i', '--rm', '--entrypoint', 'python', IMAGE, '-u', '-c', script,
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let buffer = '';
  let stderr = '';
  const waiters = [];
  const failWaiters = error => {
    while (waiters.length) waiters.shift().reject(error);
  };
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.startsWith('PARQUEEN_GEO ')) {
        const waiter = waiters.shift();
        if (waiter) waiter.resolve(JSON.parse(line.slice('PARQUEEN_GEO '.length)));
      }
      newline = buffer.indexOf('\n');
    }
  });
  child.stderr.on('data', chunk => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
  });
  child.on('exit', code => failWaiters(new Error(`Function 3C exited ${code}: ${stderr}`)));
  child.on('error', error => failWaiters(error));
  let chain = Promise.resolve();
  const lookup = tuple => {
    const run = chain.then(() => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Function 3C timed out: ${stderr}`)), 30000);
      waiters.push({
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      child.stdin.write(`${JSON.stringify(tuple)}\n`);
    }));
    chain = run.then(() => {}, () => {});
    return run;
  };
  return { child, lookup };
}

function realResolver() {
  return createPrivateBlockfaceResolver({
    mode: 'shadow',
    serviceUrl: SERVICE_URL,
    getIdToken: async () => 'local-geosupport',
    transport: async request => {
      const result = await geosupport.lookup(JSON.parse(request.body));
      return { status: result.status, text: async () => JSON.stringify(result.payload) };
    },
  });
}

function rowById(physicalId) {
  return FIXTURE.rows.find(row => row.physicalid === physicalId);
}

function normalized(physicalId) {
  return normalizeCsclRow(rowById(physicalId), FIXTURE.sourceVersion);
}

function offsetPoint(geometry, meters) {
  const line = geometry.coordinates[0];
  const mid = [(line[0][0] + line[line.length - 1][0]) / 2, (line[0][1] + line[line.length - 1][1]) / 2];
  const dx = line[line.length - 1][0] - line[0][0];
  const dy = line[line.length - 1][1] - line[0][1];
  const length = Math.hypot(dx, dy);
  const ux = -dy / length;
  const uy = dx / length;
  const scale = meters / 111320;
  return {
    lat: mid[1] + uy * scale,
    lng: mid[0] + ux * (meters / (111320 * Math.cos(mid[1] * Math.PI / 180))),
  };
}

function location(point) {
  return { ...point, accuracyMeters: 1, sampleCount: 3, consistencyMeters: 1 };
}

function fetchOfficialRow(row) {
  const metadata = {
    id: 'inkn-q76z',
    rowsUpdatedAt: Number(FIXTURE.sourceVersion.version.split(':')[0]),
    viewLastModified: Number(FIXTURE.sourceVersion.version.split(':')[1]),
  };
  return async url => {
    if (String(url).includes('/api/views/')) {
      return { ok: true, status: 200, json: async () => metadata };
    }
    return { ok: true, status: 200, json: async () => [row] };
  };
}

describe('official cross-street authority', () => {
  const started = performance.now();
  const authority = loadOfficialCrossStreetAuthority();
  const loadMs = performance.now() - started;

  afterAll(() => {
    geosupport?.child.kill();
  });

  it('admits only the pinned LION 26B index and rejects caller-built authority', () => {
    const admission = JSON.parse(readFileSync(ADMISSION_PATH, 'utf8'));
    expect(authority).toMatchObject({
      ok: true,
      authorityId: admission.authorityId,
      scope: 'on_street_and_cross_street_identity',
      lionEdition: '26B',
      successorReleaseCertified: false,
      curbSideCertified: false,
      parkingLegalityCertified: false,
      regulationCompletenessCertified: false,
    });
    expect(authority.productionAuthoritative).toBeUndefined();
    expect(authority.certificationStatus).toBeUndefined();
    expect(readOfficialCrossStreetAuthority(authority)).toBe(authority);
    expect(readOfficialCrossStreetAuthority({
      ok: true,
      scope: 'on_street_and_cross_street_identity',
      relationshipsFor: async () => new Map(),
    })).toBeNull();
    expect(openOfficialCrossStreetAuthority(`${PACKAGED_INDEX_PATH}.missing`)).toBeNull();
    const production = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const branch = production.slice(production.indexOf('} else {'), production.indexOf('try {\n    const outcome = await runCanonicalCurbOrchestrator'));
    expect(branch).toContain('loadOfficialCrossStreetAuthority');
    expect(branch).not.toContain('productionAuthoritative');
    expect(branch).not.toContain("certificationStatus: 'CERTIFIED'");
    expect(loadMs).toBeLessThan(3000);
    expect(process.memoryUsage().rss).toBeLessThan(220 * 1024 * 1024);
  });

  it('names official CSCL rows from the pinned index and keeps successor flags uncertified', async () => {
    expect(FIXTURE.rows.every(row => row.from_street == null && row.to_street == null)).toBe(true);
    for (const [physicalId, expected] of Object.entries(ACCEPTED)) {
      const result = normalized(physicalId);
      expect(result.ok).toBe(true);
      const relationships = await authority.relationshipsFor([result.record]);
      const relationship = relationships.get(result.record);
      expect(relationship).toMatchObject({
        ok: true,
        ...expected,
        certificationStatus: 'NOT_CERTIFIED',
        productionAuthoritative: false,
      });
      expect(relationship.onStreet).not.toBe(relationship.fromStreet);
      expect(relationship.onStreet).not.toBe(relationship.toStreet);
      expect(result.record.leftBlockFaceId).toMatch(/^\d{10}$/);
      expect(result.record.rightBlockFaceId).toMatch(/^\d{10}$/);
    }
    for (const [physicalId, reason] of Object.entries(REJECTED)) {
      const result = normalized(physicalId);
      expect(result.ok).toBe(true);
      const relationships = await authority.relationshipsFor([result.record]);
      expect(relationships.get(result.record)).toMatchObject({ ok: false, reason });
    }
    const lookupStarted = performance.now();
    await authority.relationshipsFor([normalized('98053').record]);
    expect(performance.now() - lookupStarted).toBeLessThan(20);
  });

  it('constructs the Melville candidate from official CSCL plus the admitted index, and fails closed without it', async () => {
    const row = rowById('98053');
    const point = offsetPoint(row.the_geom, 5);
    const admitted = await resolveCanonicalCurb(location(point), {
      fetchFn: fetchOfficialRow(row),
      getSocrataToken: () => 'official-fixture-token',
      officialCrossStreetAuthority: authority,
    });
    expect(admitted).toMatchObject({
      state: 'SUPPORTED',
      identity: {
        names: {
          borough: 'Bronx',
          onStreet: 'MELVILLE STREET',
          fromStreet: 'VAN NEST AVENUE',
          toStreet: 'MORRIS PARK AVENUE',
        },
        roadway: { physicalId: '98053', b5sc: '250420' },
        sourceVersion: FIXTURE.sourceVersion,
      },
    });
    expect(hasPrimaryTopologyAuthority(admitted)).toBe(true);
    expect(new Set([
      normalizeCsclRow(row, FIXTURE.sourceVersion).record.leftBlockFaceId,
      normalizeCsclRow(row, FIXTURE.sourceVersion).record.rightBlockFaceId,
    ])).toEqual(new Set(['1522611401', '1522607000']));
    expect(['1522611401', '1522607000']).toContain(admitted.identity.officialBlockFaceId);

    const closed = await resolveCanonicalCurb(location(point), {
      fetchFn: fetchOfficialRow(row),
      getSocrataToken: () => 'official-fixture-token',
      officialCrossStreetAuthority: { ok: true, relationshipsFor: async () => new Map() },
    });
    expect(closed.state).toBe('UNSUPPORTED');
    expect(closed.reasons).toEqual(['candidate_incomplete']);
  });

  it('rejects an official conflicting cross-street row instead of inventing a name', async () => {
    const row = rowById('61170');
    const point = offsetPoint(row.the_geom, 5);
    const result = await resolveCanonicalCurb(location(point), {
      fetchFn: fetchOfficialRow(row),
      getSocrataToken: () => 'official-fixture-token',
      officialCrossStreetAuthority: authority,
    });
    expect(result.state).toBe('UNSUPPORTED');
    expect(result.reasons).toEqual(['lion_node_name_conflict']);
  });

  it('keeps an invalid block-face retrieval fail-closed before cross-street admission', async () => {
    const row = { ...rowById('98247'), l_blockfaceid: 'not-a-block-face' };
    const metadata = {
      id: 'inkn-q76z',
      rowsUpdatedAt: Number(FIXTURE.sourceVersion.version.split(':')[0]),
      viewLastModified: Number(FIXTURE.sourceVersion.version.split(':')[1]),
    };
    const store = createCsclCandidateStore({
      getSocrataToken: () => 'official-fixture-token',
      fetchFn: async url => ({
        ok: true,
        status: 200,
        json: async () => (String(url).includes('/api/views/') ? metadata : [row]),
      }),
    });
    const point = offsetPoint(rowById('98247').the_geom, 5);
    const envelope = buildCanonicalSearchEnvelope(point, 80);
    const retrieved = await store.queryCandidates({
      ...point,
      searchRadiusMeters: 80,
      canonicalEnvelope: envelope,
    });
    expect(retrieved.completeness).toEqual({ state: 'INCOMPLETE', reason: 'invalid_candidate_row' });
  });

  it.skipIf(!geosupportAvailable)('proves Melville with Geosupport 26C and reaches DOT lookup without a parking verdict', async () => {
    geosupport = geosupport || startGeosupport();
    const resolver = realResolver();
    const row = rowById('98053');
    const sides = [-5, 5].map(meters => offsetPoint(row.the_geom, meters));
    const resolutions = [];
    for (const point of sides) {
      resolutions.push(await resolveCanonicalCurb(location(point), {
        fetchFn: fetchOfficialRow(row),
        getSocrataToken: () => 'official-fixture-token',
        officialCrossStreetAuthority: authority,
      }));
    }
    expect(resolutions.map(result => result.state)).toEqual(['SUPPORTED', 'SUPPORTED']);
    const faces = new Set(resolutions.map(result => result.identity.officialBlockFaceId));
    expect(faces).toEqual(new Set(['1522611401', '1522607000']));
    for (const resolution of resolutions) {
      const proof = await proveCanonicalCurbIdentity(resolution, { blockfaceResolver: resolver });
      expect(proof).toEqual({ state: 'IDENTITY_PROVEN' });
    }

    const proven = resolutions[0];
    const requests = [];
    const fetchFn = async url => {
      requests.push(String(url));
      return { ok: true, status: 200, json: async () => [] };
    };
    const dot = await runCanonicalDotLookup({ identity: proven.identity }, {
      fetchFn,
      blockfaceResolver: resolver,
    });
    expect(dot.state).toBe('complete');
    expect(dot.rules).toEqual([]);
    expect(requests.some(url => {
      const decoded = decodeURIComponent(url.replace(/\+/g, ' '));
      return decoded.includes('nfid-uabd')
        && decoded.includes('VAN NEST AVENUE')
        && decoded.includes('MORRIS PARK AVENUE')
        && decoded.includes('MELVILLE STREET');
    })).toBe(true);
    const rules = await loadCanonicalRules(proven.identity, {
      fetchFn,
      blockfaceResolver: resolver,
      parkNycLookup: async () => ({ state: 'complete', rules: [], product: null }),
      adminLookup: async () => ({ state: 'complete', rules: [] }),
    });
    expect(rules.sources.dot.rules).toEqual([]);
    expect(rules.selected.restrictions).toEqual([]);
    expect(rules.selected.cleaning).toBeNull();
  }, 90000);

  it.skipIf(!geosupportAvailable)('proves other official streets through the same Geosupport block-face contract', async () => {
    geosupport = geosupport || startGeosupport();
    const resolver = realResolver();
    const boroughs = { 1: 'MANHATTAN', 2: 'BRONX', 3: 'BROOKLYN', 4: 'QUEENS', 5: 'STATEN ISLAND' };
    for (const physicalId of ['79741', '40573', '91090']) {
      const result = normalized(physicalId);
      const relationships = await authority.relationshipsFor([result.record]);
      const relationship = relationships.get(result.record);
      const faces = new Set();
      for (const compassDirection of ['N', 'S', 'E', 'W']) {
        const answer = await resolver.resolve({
          borough: boroughs[result.record.sourceNative.boroughcode],
          onStreet: relationship.onStreet,
          crossStreetOne: relationship.fromStreet,
          crossStreetTwo: relationship.toStreet,
          compassDirection,
        });
        if (answer?.ok === true) faces.add(answer.officialBlockFaceId);
      }
      expect(faces).toEqual(new Set([
        result.record.leftBlockFaceId,
        result.record.rightBlockFaceId,
      ]));
    }
  }, 90000);
});
