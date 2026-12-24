'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { APPROVED_LION } = require('./successorReleasePolicy');
const { localDemoSession } = require('./localGeosupportTransport');
const { normalizeBlockFaceId, CSCL_RESOURCE_ID } = require('./curbIdentity');
const { nyLongIslandUsFtToWgs84 } = require('./lionStatePlane');
const {
  loadPinnedRelationshipIndex,
  relationshipIndexPath,
} = require('./lionRelationshipIndex');

const MAX_ENDPOINT_RESIDUAL_METERS = 2;
const seals = new WeakMap();
const SUFFIXES = Object.freeze({
  AVENUE: 'AVE',
  STREET: 'ST',
  BOULEVARD: 'BLVD',
  PLACE: 'PL',
  ROAD: 'RD',
  PARKWAY: 'PKWY',
  LANE: 'LN',
  DRIVE: 'DR',
  COURT: 'CT',
  TERRACE: 'TER',
  EXPRESSWAY: 'EXPY',
});
const DIRECTIONS = Object.freeze({
  EAST: 'E',
  WEST: 'W',
  NORTH: 'N',
  SOUTH: 'S',
});

const closed = reason => Object.freeze({ ok: false, reason });

function digitKey(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  return text.replace(/^0+/, '') || '0';
}

function faceId(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return normalizeBlockFaceId(String(value));
  return normalizeBlockFaceId(typeof value === 'string' ? value : '');
}

function compactName(value) {
  const parts = String(value ?? '').trim().toUpperCase().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  const last = parts[parts.length - 1];
  if (SUFFIXES[last]) parts[parts.length - 1] = SUFFIXES[last];
  if (parts.length >= 2 && DIRECTIONS[parts[0]]) parts[0] = DIRECTIONS[parts[0]];
  return parts.join(' ');
}

function endpoints(geometry) {
  const lines = geometry?.type === 'MultiLineString' ? geometry.coordinates : null;
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (!Array.isArray(first) || first.length < 2 || !Array.isArray(last) || last.length < 2) return null;
  const start = first[0];
  const end = last[last.length - 1];
  if (!Array.isArray(start) || !Array.isArray(end)) return null;
  if (![start[0], start[1], end[0], end[1]].every(Number.isFinite)) return null;
  return [start, end];
}

function meters(left, right) {
  const lat = ((left[1] + right[1]) / 2) * Math.PI / 180;
  const dLat = (right[1] - left[1]) * 111320;
  const dLng = (right[0] - left[0]) * 111320 * Math.cos(lat);
  return Math.hypot(dLat, dLng);
}

function sharesNode(segment, nodeId) {
  return digitKey(segment.nodeIdFrom) === nodeId || digitKey(segment.nodeIdTo) === nodeId;
}

function transitLine(segment) {
  return !digitKey(segment.physicalId) && compactName(segment.street).endsWith(' LINE');
}

function crossStreet(nodeId, subject, segments, nodeNames) {
  const incident = segments.filter(segment => sharesNode(segment, nodeId)
    && digitKey(segment.streetCode) !== digitKey(subject.streetCode)
    && !transitLine(segment));
  const codes = [...new Set(incident.map(segment => digitKey(segment.streetCode)).filter(Boolean))];
  if (codes.length !== 1) {
    return closed(codes.length === 0 ? 'lion_cross_street_missing' : 'lion_node_ambiguous');
  }
  const names = [...new Set(incident.map(segment => compactName(segment.street)).filter(Boolean))];
  if (names.length !== 1) return closed('lion_node_ambiguous');
  const onStreet = compactName(subject.street);
  const labels = nodeNames
    .filter(entry => digitKey(entry.nodeId) === nodeId)
    .map(entry => compactName(entry.name))
    .filter(Boolean);
  const foreign = [...new Set(labels.filter(label => label !== onStreet && !label.endsWith(' LINE')))];
  if (foreign.length !== 1 || foreign[0] !== names[0]) return closed('lion_node_name_conflict');
  const street = incident.find(segment => compactName(segment.street) === names[0])?.street;
  if (typeof street !== 'string' || !street.trim()) return closed('lion_cross_street_missing');
  return Object.freeze({ ok: true, street: street.trim() });
}

function uniqueSegments(subjects) {
  const seen = new Set();
  const unique = [];
  subjects.forEach(segment => {
    const id = digitKey(segment.segmentId);
    if (!id || seen.has(id)) return;
    seen.add(id);
    unique.push(segment);
  });
  return unique;
}

function nodePoint(segment, nodeId) {
  const line = segment.geometry?.coordinates?.[0];
  if (!Array.isArray(line) || line.length < 2) return null;
  const key = digitKey(nodeId);
  if (digitKey(segment.nodeIdFrom) === key) return line[0];
  if (digitKey(segment.nodeIdTo) === key) return line[line.length - 1];
  return null;
}

function stitchCenterline(subjects) {
  if (subjects.length < 2) return null;
  const streetCode = digitKey(subjects[0].streetCode);
  const left = faceId(subjects[0].leftBlockFaceId);
  const right = faceId(subjects[0].rightBlockFaceId);
  if (!streetCode || !left || !right || !subjects.every(segment => (
    digitKey(segment.streetCode) === streetCode
    && faceId(segment.leftBlockFaceId) === left
    && faceId(segment.rightBlockFaceId) === right
  ))) return null;
  const degree = new Map();
  const byNode = new Map();
  for (const segment of subjects) {
    const from = digitKey(segment.nodeIdFrom);
    const to = digitKey(segment.nodeIdTo);
    if (!from || !to || from === to) return null;
    degree.set(from, (degree.get(from) || 0) + 1);
    degree.set(to, (degree.get(to) || 0) + 1);
    [from, to].forEach(node => {
      const list = byNode.get(node) || [];
      list.push(segment);
      byNode.set(node, list);
    });
  }
  const outer = [...degree.entries()].filter(([, count]) => count === 1).map(([key]) => key);
  if (outer.length !== 2 || [...degree.values()].some(count => count > 2)) return null;
  const startKey = outer.find(key => (byNode.get(key) || []).some(segment => digitKey(segment.nodeIdFrom) === key));
  const endKey = outer.find(key => key !== startKey);
  if (!startKey || !endKey) return null;
  const seen = new Set();
  let node = startKey;
  while (seen.size < subjects.length) {
    const next = (byNode.get(node) || []).find(segment => !seen.has(digitKey(segment.segmentId)));
    if (!next || digitKey(next.nodeIdFrom) !== node) return null;
    seen.add(digitKey(next.segmentId));
    node = digitKey(next.nodeIdTo);
  }
  if (node !== endKey) return null;
  const startPoint = nodePoint((byNode.get(startKey) || [])[0], startKey);
  const endPoint = nodePoint((byNode.get(endKey) || [])[0], endKey);
  if (!startPoint || !endPoint) return null;
  return {
    ...subjects[0],
    nodeIdFrom: startKey,
    nodeIdTo: endKey,
    geometry: { type: 'MultiLineString', coordinates: [[startPoint, endPoint]] },
  };
}

function geometryAgrees(csclGeometry, lionGeometry) {
  const cscl = endpoints(csclGeometry);
  const lion = endpoints(lionGeometry);
  if (!cscl || !lion) return closed('lion_geometry_incompatible');
  const forward = meters(cscl[0], lion[0]) <= MAX_ENDPOINT_RESIDUAL_METERS
    && meters(cscl[1], lion[1]) <= MAX_ENDPOINT_RESIDUAL_METERS;
  const reverse = meters(cscl[0], lion[1]) <= MAX_ENDPOINT_RESIDUAL_METERS
    && meters(cscl[1], lion[0]) <= MAX_ENDPOINT_RESIDUAL_METERS;
  if (reverse && !forward) return closed('lion_direction_mismatch');
  if (!forward || reverse) return closed('lion_geometry_incompatible');
  return Object.freeze({ ok: true });
}

function evaluateOfficialLionRelationship(record, packet) {
  if (!record || !packet || !Array.isArray(packet.segments) || !Array.isArray(packet.nodeNames)) {
    return closed('lion_relationship_incomplete');
  }
  if (record.sourceVersion?.resourceId !== CSCL_RESOURCE_ID
    || typeof record.sourceVersion?.version !== 'string'
    || !record.sourceVersion.version.trim()) {
    return closed('lion_cscl_incompatible');
  }
  const physicalId = digitKey(record.sourceNative?.physicalid);
  const streetCode = digitKey(record.sourceNative?.b5sc);
  const left = faceId(record.leftBlockFaceId);
  const right = faceId(record.rightBlockFaceId);
  if (!physicalId || !streetCode || !left || !right || left === right) {
    return closed(!left || !right ? 'lion_bfi_missing' : 'lion_bfi_conflict');
  }
  let subjects = uniqueSegments(packet.segments.filter(segment => digitKey(segment.physicalId) === physicalId));
  if (subjects.length === 0) return closed('lion_physical_id_ambiguous');
  if (subjects.length > 1) {
    const stitched = stitchCenterline(subjects);
    if (stitched) subjects = [stitched];
    else {
      subjects = subjects.filter(segment => geometryAgrees(record.geometry, segment.geometry).ok);
      if (subjects.length !== 1) return closed('lion_physical_id_ambiguous');
    }
  }
  const subject = subjects[0];
  if (digitKey(subject.streetCode) !== streetCode) return closed('lion_street_code_mismatch');
  if (faceId(subject.leftBlockFaceId) !== left || faceId(subject.rightBlockFaceId) !== right) {
    return closed('lion_bfi_conflict');
  }
  const fromNode = digitKey(subject.nodeIdFrom);
  const toNode = digitKey(subject.nodeIdTo);
  if (!fromNode || !toNode || fromNode === toNode) return closed('lion_relationship_incomplete');
  const geometry = geometryAgrees(record.geometry, subject.geometry);
  if (!geometry.ok) return geometry;
  const fromStreet = crossStreet(fromNode, subject, packet.segments, packet.nodeNames);
  if (!fromStreet.ok) return fromStreet;
  const toStreet = crossStreet(toNode, subject, packet.segments, packet.nodeNames);
  if (!toStreet.ok) return toStreet;
  if (compactName(fromStreet.street) === compactName(toStreet.street)
    || compactName(fromStreet.street) === compactName(subject.street)
    || compactName(toStreet.street) === compactName(subject.street)) {
    return closed('lion_node_ambiguous');
  }
  return Object.freeze({
    ok: true,
    onStreet: String(subject.street).trim(),
    fromStreet: fromStreet.street,
    toStreet: toStreet.street,
    segmentId: String(subject.segmentId).trim(),
    certificationStatus: 'NOT_CERTIFIED',
    productionAuthoritative: false,
  });
}

const REQUIRED_GDB_FILE = ['lion.gdb', 'a00000001.gdbtable'];

function readArchive(filePath) {
  const hash = createHash('sha256');
  const descriptor = fs.openSync(filePath, 'r');
  const chunks = [];
  const buffer = Buffer.alloc(1024 * 1024);
  let position = 0;
  try {
    const stat = fs.fstatSync(descriptor);
    while (position < stat.size) {
      const read = fs.readSync(descriptor, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      const slice = Buffer.from(buffer.subarray(0, read));
      hash.update(slice);
      chunks.push(slice);
      position += read;
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return { byteLength: position, sha256: hash.digest('hex'), bytes: Buffer.concat(chunks, position) };
}

function approvedArchive(filePath) {
  let identity;
  try {
    identity = readArchive(filePath);
  } catch {
    return null;
  }
  if (identity.sha256 !== APPROVED_LION.sha256
    || identity.byteLength !== APPROVED_LION.byteLength
    || APPROVED_LION.edition !== '26B') return null;
  return identity;
}

function relativeFiles(directory) {
  if (!fs.existsSync(directory)) return null;
  const files = [];
  const pending = [''];
  while (pending.length > 0) {
    const relative = pending.pop();
    const absolute = path.join(directory, relative);
    let stat;
    try {
      stat = fs.lstatSync(absolute);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute)) pending.push(path.join(relative, name));
      continue;
    }
    if (!stat.isFile()) return null;
    files.push(relative.split(path.sep).join('/'));
  }
  files.sort();
  return files;
}

function digestTree(directory) {
  const files = relativeFiles(directory);
  if (!files || files.length === 0) return null;
  const hash = createHash('sha256');
  for (const relative of files) {
    const bytes = fs.readFileSync(path.join(directory, ...relative.split('/')));
    hash.update(relative);
    hash.update('\0');
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
  }
  return { files, sha256: hash.digest('hex') };
}

function verifiedExtraction(directory, treeSha256) {
  if (typeof directory !== 'string' || typeof treeSha256 !== 'string' || !treeSha256) return false;
  const required = path.join(directory, ...REQUIRED_GDB_FILE);
  let stat;
  try {
    stat = fs.lstatSync(required);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size <= 0) return false;
  const tree = digestTree(directory);
  return Boolean(tree && tree.sha256 === treeSha256 && tree.files.includes(REQUIRED_GDB_FILE.join('/')));
}

function extractVerifiedBytes(bytes, digest) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || typeof digest !== 'string') return null;
  if (createHash('sha256').update(bytes).digest('hex') !== digest) return null;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'parqueen-lion-bind-'));
  const archiveCopy = path.join(scratch, 'verified.zip');
  const destination = path.join(scratch, 'extracted');
  try {
    const archiveDescriptor = fs.openSync(archiveCopy, 'wx');
    try {
      fs.writeFileSync(archiveDescriptor, bytes);
    } finally {
      fs.closeSync(archiveDescriptor);
    }
    fs.mkdirSync(destination);
    const extracted = spawnSync('tar', ['-xf', archiveCopy, '-C', destination], {
      stdio: 'pipe',
      windowsHide: true,
    });
    fs.rmSync(archiveCopy, { force: true });
    const directory = path.join(destination, 'lion');
    if (extracted.status !== 0) {
      fs.rmSync(scratch, { recursive: true, force: true });
      return null;
    }
    const tree = digestTree(directory);
    if (!tree || !verifiedExtraction(directory, tree.sha256)) {
      fs.rmSync(scratch, { recursive: true, force: true });
      return null;
    }
    return { directory, treeSha256: tree.sha256, byteLength: bytes.length, sha256: digest };
  } catch {
    fs.rmSync(scratch, { recursive: true, force: true });
    return null;
  }
}

function writeVrt(directory, name, sql) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<OGRVRTDataSource>
  <OGRVRTLayer name="${name}">
    <SrcDataSource relativeToVRT="1">lion.gdb</SrcDataSource>
    <SrcSQL>${sql}</SrcSQL>
  </OGRVRTLayer>
</OGRVRTDataSource>
`;
  const file = path.join(directory, `${name}.vrt`);
  fs.writeFileSync(file, xml);
  return file;
}

const GDAL_PACKAGE_MARKER = 'node_modules/gdal3.js/dist/package/';
const GDAL_RESOURCE_NAMES = Object.freeze(['gdal3WebAssembly.data', 'gdal3WebAssembly.wasm']);
let gdalResourceDirectory = null;
let gdalModuleFile = null;
let gdalReadOriginals = null;
let gdalOpenChain = Promise.resolve();

function restoreWorkingDirectory(previous) {
  if (process.cwd() !== previous) process.chdir(previous);
}

function calledByConfiguredGdalModule() {
  if (!gdalModuleFile) return false;
  const stack = String(new Error().stack || '').replaceAll('\\', '/').toLowerCase();
  const needle = gdalModuleFile.replaceAll('\\', '/').toLowerCase();
  return stack.includes(needle);
}

function mapGdalResource(target) {
  if (!gdalResourceDirectory || !calledByConfiguredGdalModule() || typeof target !== 'string') return target;
  const normalized = target.replaceAll('\\', '/');
  const markerAt = normalized.lastIndexOf(GDAL_PACKAGE_MARKER);
  if (markerAt === -1) return target;
  const name = normalized.slice(markerAt + GDAL_PACKAGE_MARKER.length);
  if (!GDAL_RESOURCE_NAMES.includes(name)) return target;
  return path.join(gdalResourceDirectory, name);
}

function installGdalResourceRedirect() {
  if (gdalReadOriginals) return;
  gdalReadOriginals = { readFile: fs.readFile, readFileSync: fs.readFileSync };
  const readFile = fs.readFile;
  const readFileSync = fs.readFileSync;
  fs.readFile = function readGdalResource(target, ...args) {
    return readFile.call(this, mapGdalResource(target), ...args);
  };
  fs.readFileSync = function readGdalResourceSync(target, ...args) {
    return readFileSync.call(this, mapGdalResource(target), ...args);
  };
}

function restoreGdalResourceRedirect() {
  if (!gdalReadOriginals) return;
  fs.readFile = gdalReadOriginals.readFile;
  fs.readFileSync = gdalReadOriginals.readFileSync;
  gdalReadOriginals = null;
  gdalResourceDirectory = null;
  gdalModuleFile = null;
}

function resolveGdalResourceDirectory(modulePath) {
  if (typeof modulePath !== 'string' || modulePath.trim() === '') return null;
  let resolved;
  try {
    resolved = fs.realpathSync(modulePath);
    if (!fs.statSync(resolved).isFile()) return null;
  } catch {
    return null;
  }
  const normalized = resolved.replaceAll('\\', '/');
  if (!normalized.includes(GDAL_PACKAGE_MARKER)) return null;
  const directory = path.dirname(resolved);
  for (const name of GDAL_RESOURCE_NAMES) {
    let stat;
    try {
      stat = fs.lstatSync(path.join(directory, name));
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return null;
  }
  return directory;
}

function gdalSession(gdal) {
  const queryCache = new Map();
  return {
    async query(directory, name, sql) {
      const key = `${directory}\n${name}\n${sql}`;
      if (queryCache.has(key)) return queryCache.get(key);
      const pending = (async () => {
        const opened = await gdal.open(writeVrt(directory, name, sql));
        if (!opened.datasets || !opened.datasets[0]) return null;
        const info = await gdal.ogrinfo(opened.datasets[0], ['-features']);
        await gdal.close(opened.datasets[0]);
        const layer = (info.layers || [])[0] || {};
        return (layer.features || []).map(feature => ({
          attributes: feature.properties || {},
          geometry: feature.geometry || null,
        }));
      })();
      queryCache.set(key, pending);
      try {
        return await pending;
      } catch (error) {
        queryCache.delete(key);
        throw error;
      }
    },
  };
}

async function openGdalSessionOnce(env = process.env) {
  const previous = process.cwd();
  const directory = resolveGdalResourceDirectory(env?.CURB_LION_GDAL_MODULE);
  if (!directory) return null;
  gdalModuleFile = fs.realpathSync(env.CURB_LION_GDAL_MODULE);
  gdalResourceDirectory = directory;
  installGdalResourceRedirect();
  let session = null;
  try {
    const initGdalJs = require(gdalModuleFile);
    if (typeof initGdalJs !== 'function') return null;
    const gdal = await initGdalJs({
      useWorker: false,
      errorHandler: () => {},
      logHandler: () => {},
    });
    if (!gdal || typeof gdal.open !== 'function' || typeof gdal.ogrinfo !== 'function' || typeof gdal.close !== 'function') {
      return null;
    }
    session = gdalSession(gdal);
    return session;
  } catch {
    return null;
  } finally {
    restoreWorkingDirectory(previous);
    restoreGdalResourceRedirect();
  }
}

function openGdalSession(env = process.env) {
  const run = gdalOpenChain.then(() => openGdalSessionOnce(env));
  gdalOpenChain = run.then(() => {}, () => {});
  return run;
}

function sqlNode(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  return text.padStart(7, '0');
}

function projectGeometry(geometry) {
  if (geometry?.type !== 'MultiLineString' || !Array.isArray(geometry.coordinates)) return null;
  const coordinates = geometry.coordinates.map(line => line.map(point => {
    const projected = nyLongIslandUsFtToWgs84(point[0], point[1]);
    return projected ? [projected[0], projected[1]] : null;
  }));
  if (coordinates.some(line => line.some(point => point == null))) return null;
  return { type: 'MultiLineString', coordinates };
}

function officialEndpointGeometry(geometry) {
  const projected = projectGeometry(geometry);
  const points = endpoints(projected);
  if (!points) return null;
  return {
    type: 'MultiLineString',
    coordinates: [[points[0], points[1]]],
  };
}

function segmentFromFeature(feature) {
  const attributes = feature.attributes || {};
  const geometry = projectGeometry(feature.geometry);
  return {
    segmentId: attributes.SegmentID,
    physicalId: attributes.PhysicalID,
    street: attributes.Street,
    streetCode: attributes.StreetCode,
    nodeIdFrom: attributes.NodeIDFrom,
    nodeIdTo: attributes.NodeIDTo,
    leftBlockFaceId: attributes.LBlockFaceID,
    rightBlockFaceId: attributes.RBlockFaceID,
    geometry,
  };
}

function createCatalog(directory, session, index = null) {
  const cache = new Map();
  return Object.freeze({
    async packetFor(physicalId) {
      const key = digitKey(physicalId);
      if (!key) return null;
      if (cache.has(key)) return cache.get(key);
      if (index) {
        const started = performance.now();
        const packet = index.packetFor(key);
        noteLionLookup(started, packet ? 'packet' : 'closed');
        cache.set(key, packet);
        return packet;
      }
      const subjectFeatures = await session.query(
        directory,
        `subject-${key}`,
        `SELECT SegmentID, PhysicalID, Street, StreetCode, NodeIDFrom, NodeIDTo, LBlockFaceID, RBlockFaceID FROM lion WHERE PhysicalID = ${key}`,
      );
      const matches = Array.isArray(subjectFeatures)
        ? subjectFeatures.filter(feature => digitKey(feature?.attributes?.PhysicalID) === key)
        : [];
      if (matches.length !== 1) {
        cache.set(key, null);
        return null;
      }
      const subject = matches[0].attributes;
      const fromText = sqlNode(subject?.NodeIDFrom);
      const toText = sqlNode(subject?.NodeIDTo);
      if (!fromText || !toText) {
        cache.set(key, null);
        return null;
      }
      const incidentFeatures = await session.query(
        directory,
        `incident-${key}`,
        `SELECT SegmentID, PhysicalID, Street, StreetCode, NodeIDFrom, NodeIDTo, LBlockFaceID, RBlockFaceID FROM lion WHERE NodeIDFrom IN ('${fromText}','${toText}') OR NodeIDTo IN ('${fromText}','${toText}')`,
      );
      const nameFeatures = await session.query(
        directory,
        `names-${key}`,
        `SELECT NODEID, STNAME FROM node_stname WHERE NODEID IN ('${fromText}','${toText}')`,
      );
      if (!incidentFeatures || !nameFeatures) {
        cache.set(key, null);
        return null;
      }
      const packet = Object.freeze({
        segments: incidentFeatures.map(segmentFromFeature),
        nodeNames: nameFeatures.map(feature => ({
          nodeId: feature.attributes.NODEID,
          name: feature.attributes.STNAME,
        })),
      });
      cache.set(key, packet);
      return packet;
    },
    async relationshipsFor(records) {
      const relationships = new Map();
      for (const record of records) {
        const packet = await this.packetFor(record?.sourceNative?.physicalid);
        relationships.set(record, packet
          ? evaluateOfficialLionRelationship(record, packet)
          : closed('lion_primary_unavailable'));
      }
      return relationships;
    },
  });
}

function noteLionLookup(started, outcome) {
  if (process.env.FUNCTIONS_EMULATOR !== 'true') return;
  if (process.env.GCLOUD_PROJECT !== 'demo-parkqueen-functions-test') return;
  const elapsedMs = Math.max(0, Math.round(performance.now() - started));
  try {
    console.log(JSON.stringify({ record: 'parqueen_lion_index_lookup', elapsedMs, outcome }));
  } catch { /* timing never changes the relationship */ }
}

function createUnavailableCatalog() {
  return {
    async packetFor() {
      noteLionLookup(performance.now(), 'unavailable');
      return null;
    },
    async relationshipsFor(records) {
      const relationships = new Map();
      for (const record of records || []) {
        relationships.set(record, closed('lion_primary_unavailable'));
      }
      return relationships;
    },
  };
}

function sealCatalog(catalog) {
  const admitted = Object.freeze({
    ok: true,
    certificationStatus: 'NOT_CERTIFIED',
    productionAuthoritative: false,
    topologyApproved: false,
    async relationshipsFor(records) {
      return catalog.relationshipsFor(records);
    },
  });
  seals.set(admitted, catalog);
  return admitted;
}

function readOfficialLionPrimary(value) {
  return seals.has(value) ? value : null;
}

async function openApprovedLionArchive(archivePath) {
  if (typeof archivePath !== 'string' || !archivePath) return null;
  const identity = approvedArchive(archivePath);
  if (!identity) return null;
  const indexed = loadPinnedRelationshipIndex(relationshipIndexPath(archivePath));
  if (indexed?.lionSha256 === identity.sha256 && indexed.lionByteLength === identity.byteLength) {
    return sealCatalog(createCatalog(null, null, indexed));
  }
  return sealCatalog(createUnavailableCatalog());
}

let admittedCatalog = null;

async function loadOfficialLionPrimary(env = process.env) {
  if (!localDemoSession(env) || env.CURB_OFFICIAL_LION_PRIMARY !== 'local') return null;
  if (typeof env.CURB_LION_PRIMARY_ARCHIVE !== 'string') return null;
  if (admittedCatalog) return admittedCatalog;
  const admitted = await openApprovedLionArchive(env.CURB_LION_PRIMARY_ARCHIVE);
  if (admitted?.ok === true) admittedCatalog = admitted;
  return admitted;
}

module.exports = {
  MAX_ENDPOINT_RESIDUAL_METERS,
  createCatalog,
  evaluateOfficialLionRelationship,
  extractVerifiedBytes,
  loadOfficialLionPrimary,
  openGdalSession,
  resolveGdalResourceDirectory,
  officialEndpointGeometry,
  openApprovedLionArchive,
  readOfficialLionPrimary,
  verifiedExtraction,
};
