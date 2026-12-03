'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { APPROVED_LION } = require('./successorReleasePolicy');
const {
  PINNED_RELATIONSHIP_INDEX_SHA256,
  loadPinnedRelationshipIndex,
} = require('./lionRelationshipIndex');
const { evaluateOfficialLionRelationship } = require('./officialLionPrimaryTopology');

const AUTHORITY_ID = 'lion-26b-node-street-name-cross-street-1';
const SCOPE = 'on_street_and_cross_street_identity';
const PACKAGED_DIRECTORY = path.join(__dirname, 'cross-street-authority');
const PACKAGED_INDEX_PATH = path.join(PACKAGED_DIRECTORY, 'lion-26b-relationship-index.bin');
const ADMISSION_PATH = path.join(PACKAGED_DIRECTORY, 'admission.json');

const seals = new WeakMap();
let cached;

const closed = reason => Object.freeze({ ok: false, reason });

function readAdmission() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(ADMISSION_PATH, 'utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.authorityId !== AUTHORITY_ID || parsed.scope !== SCOPE) return null;
  if (parsed.lionEdition !== APPROVED_LION.edition || APPROVED_LION.edition !== '26B') return null;
  if (parsed.lionSha256 !== APPROVED_LION.sha256 || parsed.lionByteLength !== APPROVED_LION.byteLength) return null;
  if (parsed.relationshipIndexSha256 !== PINNED_RELATIONSHIP_INDEX_SHA256) return null;
  if (parsed.publisher !== 'NYC Department of City Planning') return null;
  if (parsed.centerlineLayer !== 'lion' || parsed.nodeStreetNameLayer !== 'node_stname') return null;
  if (parsed.successorReleaseCertified !== false
    || parsed.curbSideCertified !== false
    || parsed.parkingLegalityCertified !== false
    || parsed.regulationCompletenessCertified !== false) return null;
  return Object.freeze({ ...parsed });
}

function seal(index, admission) {
  const admitted = Object.freeze({
    ok: true,
    authorityId: admission.authorityId,
    scope: admission.scope,
    lionEdition: admission.lionEdition,
    lionSha256: admission.lionSha256,
    lionByteLength: admission.lionByteLength,
    relationshipIndexSha256: admission.relationshipIndexSha256,
    publisher: admission.publisher,
    successorReleaseCertified: false,
    curbSideCertified: false,
    parkingLegalityCertified: false,
    regulationCompletenessCertified: false,
    async relationshipsFor(records) {
      const relationships = new Map();
      for (const record of records || []) {
        const packet = index.packetFor(record?.sourceNative?.physicalid);
        relationships.set(record, packet
          ? evaluateOfficialLionRelationship(record, packet)
          : closed('lion_primary_unavailable'));
      }
      return relationships;
    },
  });
  seals.set(admitted, index);
  return admitted;
}

function openOfficialCrossStreetAuthority(filePath) {
  const admission = readAdmission();
  if (!admission) return null;
  const index = loadPinnedRelationshipIndex(filePath);
  if (!index
    || index.lionSha256 !== admission.lionSha256
    || index.lionByteLength !== admission.lionByteLength) return null;
  return seal(index, admission);
}

function loadOfficialCrossStreetAuthority() {
  if (cached !== undefined) return cached;
  cached = openOfficialCrossStreetAuthority(PACKAGED_INDEX_PATH);
  return cached;
}

function readOfficialCrossStreetAuthority(value) {
  return seals.has(value) ? value : null;
}

module.exports = {
  ADMISSION_PATH,
  AUTHORITY_ID,
  PACKAGED_INDEX_PATH,
  SCOPE,
  loadOfficialCrossStreetAuthority,
  openOfficialCrossStreetAuthority,
  readOfficialCrossStreetAuthority,
};
