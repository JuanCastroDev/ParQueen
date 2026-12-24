// Artifact identity for the Functions deploy guard.
//
// The deploy never reads the editable checkout. It builds a disposable workspace from exact Git
// blobs of verified main, described by a sealed manifest (path, Git mode, size, SHA-256, blob id),
// then installs Functions dependencies from the lockfile, the only accounted-for addition. The
// predeploy hook re-verifies the manifest. After the write, the uploaded archive is downloaded and
// its entries are compared with the same manifest.
//
// This module is copied into the workspace for the hook, so it imports Node built-ins only.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, chmodSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { gunzipSync, inflateRawSync } from 'node:zlib';

export class ArtifactError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new ArtifactError(code, detail); };

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const stableJson = value => JSON.stringify(value, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v));
export const digestOf = value => sha256(stableJson(value));
export const sessionDigest = digestOf;
const gitBlobId = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const SHA1 = /^[0-9a-f]{40}$/;

// ── Git, with user and system configuration and replacement objects ignored ─────────────────────
// The global config is a private empty file (Git for Windows cannot read NUL as a config file).
let emptyGitConfig = null;
function emptyConfig() {
  if (!emptyGitConfig) { const d = mkdtempSync(join(tmpdir(), 'pq-gitcfg-')); emptyGitConfig = join(d, 'empty'); writeFileSync(emptyGitConfig, '', { flag: 'wx' }); }
  return emptyGitConfig;
}
export function gitEnv(base = process.env) {
  return {
    PATH: base.PATH || base.Path || '', SYSTEMROOT: base.SYSTEMROOT || '', HOME: base.HOME || base.USERPROFILE || '',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig(), GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  };
}
// No automatic maintenance: since Git 2.5x a fetch or commit starts a DETACHED background
// `maintenance run --auto` (geometric `repack -d --cruft --write-midx`, multi-pack-index rewrite)
// that deletes and replaces pack files while the guard's next command reads the same repository.
// The guard's repositories (the runner's canonical cache, the fixture repositories) are read
// while nothing else writes them.
export const GIT_ARGS = Object.freeze(['--no-replace-objects', '-c', 'core.autocrlf=false', '-c', 'core.fsmonitor=false',
  '-c', 'core.safecrlf=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0']);
export function git(repo, args, { input, encoding = 'utf8' } = {}) {
  return execFileSync('git', [...GIT_ARGS, '-C', repo, ...args], {
    env: gitEnv(), input: typeof input === 'string' ? Buffer.from(input, 'utf8') : input, encoding, maxBuffer: 1 << 29, stdio: ['pipe', 'pipe', 'pipe'] });
}

// Tree entries under `paths` at `commit`: regular, non-executable blobs only.
export function listTree(repo, commit, paths) {
  if (!SHA1.test(commit)) fail('artifact-commit');
  const out = git(repo, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit, '--', ...paths]);
  const entries = out.split('\0').filter(Boolean).map((line) => {
    const m = /^(\d{6}) (\w+) ([0-9a-f]{40}) +(\d+|-)\t(.+)$/s.exec(line);
    if (!m) fail('artifact-tree', line.slice(0, 80));
    const [, mode, type, blob, size, path] = m;
    if (type !== 'blob' || mode !== '100644') fail('artifact-mode', `${path} ${mode} ${type}`);
    if (path.split('/').some(s => s === '' || s === '.' || s === '..')) fail('artifact-path', path);
    return { path, mode, blob, size: Number(size) };
  });
  for (const p of paths) if (!entries.some(e => e.path === p || e.path.startsWith(`${p}/`))) fail('artifact-missing', p);
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// Reads blobs through one `cat-file --batch` and checks every object id against its bytes.
export function readBlobs(repo, blobs) {
  const unique = [...new Set(blobs)];
  const out = git(repo, ['cat-file', '--batch'], { input: `${unique.join('\n')}\n`, encoding: 'buffer' });
  const map = new Map(); let at = 0;
  for (const id of unique) {
    const nl = out.indexOf(0x0a, at);
    const header = out.subarray(at, nl).toString('utf8');
    const m = /^([0-9a-f]{40}) blob (\d+)$/.exec(header);
    if (!m || m[1] !== id) fail('artifact-blob', header.slice(0, 60));
    const bytes = out.subarray(nl + 1, nl + 1 + Number(m[2]));
    if (gitBlobId(bytes) !== id) fail('artifact-blob-corrupt', id);
    map.set(id, Buffer.from(bytes));
    at = nl + 1 + Number(m[2]) + 1;
  }
  return map;
}

// ── Sealed manifest ─────────────────────────────────────────────────────────────────────────────
export function sealManifest(repo, commit, paths) {
  const tree = listTree(repo, commit, paths);
  const bytes = readBlobs(repo, tree.map(e => e.blob));
  const entries = tree.map((e) => {
    const b = bytes.get(e.blob);
    if (b.length !== e.size) fail('artifact-size', e.path);
    return { path: e.path, mode: e.mode, size: b.length, sha256: sha256(b), blob: e.blob };
  });
  return { manifest: { schema: 'parqueen-functions-deploy-manifest/v1', commit, entries }, bytes };
}
export const manifestDigest = manifest => digestOf(manifest);

function writeExclusive(path, bytes) {
  const fd = openSync(path, 'wx', 0o644);
  try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

// Writes the exact blobs into an empty directory and makes every file read-only.
export function materialize(dir, manifest, bytes) {
  if (readdirSync(dir).length) fail('workspace-not-empty');
  for (const e of manifest.entries) {
    const abs = join(dir, ...e.path.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeExclusive(abs, bytes.get(e.blob));
    chmodSync(abs, 0o444);
  }
}

// Every regular file under `dir`, except accounted-for roots. Links of any kind refuse.
export function walkFiles(dir, accounted = []) {
  const files = [];
  const walk = (abs) => {
    for (const d of readdirSync(abs, { withFileTypes: true })) {
      const full = join(abs, d.name); const rel = relative(dir, full).split(sep).join('/');
      if (accounted.includes(rel)) continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink() || d.isSymbolicLink()) fail('workspace-link', rel);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files.push({ rel, st });
      else fail('workspace-entry', rel);
    }
  };
  walk(dir);
  return files;
}

// Path-aware comparison: same set of paths, sizes and bytes; on POSIX no executable bit. With
// `dependencies` (the sealed, tarball-verified dependency tree), the accounted-for root must hold
// exactly those files too: nothing under it escapes the comparison.
export function verifyWorkspace(dir, manifest, { accounted = [], dependencies = null } = {}) {
  const want = new Map([...manifest.entries, ...(dependencies ? dependencies.entries : [])].map(e => [e.path, e]));
  const problems = [];
  const walked = walkFiles(dir, dependencies ? [] : accounted);
  for (const { rel, st } of walked) {
    const e = want.get(rel);
    if (!e) { problems.push(`unexpected file ${rel}`); continue; }
    want.delete(rel);
    if (st.size !== e.size || sha256(readFileSync(join(dir, ...rel.split('/')))) !== e.sha256) problems.push(`changed ${rel}`);
    // Dependency files keep their tarball modes; workspace sources are never executable.
    if (process.platform !== 'win32' && !e.dependency && (st.mode & 0o111)) problems.push(`executable ${rel}`);
  }
  for (const rel of want.keys()) problems.push(`missing ${rel}`);
  return { ok: problems.length === 0, problems };
}

// ── Dependency contents: the lockfile's tarballs, byte for byte ─────────────────────────────────
// npm stores every tarball it installs in its content-addressed cache (cacache content-v2), keyed
// by the sha512 digest the lockfile records. The guard reads each tarball by that address, hashes
// it itself, unpacks it with its own tar reader and compares every installed file with it. npm is
// not trusted to report what it installed: a valid lockfile with edited installed bytes refuses.
export function cacacheContentPath(cacheDir, integrity) {
  const m = /(?:^|\s)sha512-([A-Za-z0-9+/]{86}==)(?:\s|$)/.exec(String(integrity || ''));
  if (!m) return null;
  const hex = Buffer.from(m[1], 'base64').toString('hex');
  return { path: join(cacheDir, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)), base64: m[1] };
}
// Regular files of an npm tarball, keyed by path without its first component (npm extracts with
// strip 1). Directories are implied; link entries are dropped, as npm drops them. PAX `path` and
// GNU long names are honoured. Anything else malformed refuses.
export function tarballFiles(tgz) {
  let buf; try { buf = gunzipSync(tgz); } catch { fail('dependency-tarball', 'not gzip'); }
  const files = new Map(); let at = 0; let paxPath = null; let longName = null;
  const str = (b, s, n) => { const x = b.subarray(s, s + n); const z = x.indexOf(0); return (z < 0 ? x : x.subarray(0, z)).toString('utf8'); };
  const num = (b, s, n) => {
    if (b[s] & 0x80) { let v = 0; for (let i = s + 1; i < s + n; i++) v = v * 256 + b[i]; return v; }
    const t = str(b, s, n).trim(); if (!/^[0-7]*$/.test(t)) fail('dependency-tarball', 'size'); return t ? parseInt(t, 8) : 0;
  };
  while (at + 512 <= buf.length) {
    const h = buf.subarray(at, at + 512);
    if (h.every(x => x === 0)) break;
    const size = num(h, 124, 12); const type = String.fromCharCode(h[156] || 48);
    const data = buf.subarray(at + 512, at + 512 + size);
    if (data.length !== size) fail('dependency-tarball', 'truncated');
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { for (const rec of data.toString('utf8').split('\n')) { const m = /^\d+ path=(.*)$/.exec(rec); if (m) paxPath = m[1]; } continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = str(data, 0, data.length); continue; }
    const prefix = str(h, 345, 155); const raw = paxPath ?? longName ?? (prefix ? `${prefix}/${str(h, 0, 100)}` : str(h, 0, 100));
    paxPath = null; longName = null;
    if (type === '5' || type === '1' || type === '2') continue;
    if (type !== '0' && type !== '7') fail('dependency-tarball', `entry type ${type}`);
    const parts = raw.replace(/\\/g, '/').split('/').filter(s => s !== '' && s !== '.');
    if (parts.length < 2 || parts.includes('..')) fail('dependency-tarball', `path ${raw.slice(0, 80)}`);
    files.set(parts.slice(1).join('/'), Buffer.from(data));
  }
  return files;
}

// ── Locked dependency install ───────────────────────────────────────────────────────────────────
// The install must be exactly the lockfile: npm's hidden lockfile lists the same packages with
// the same versions, resolved URLs and integrity, every installed package.json agrees, and no
// package directory exists that the lock does not name. Platform-optional packages may be absent.
// With `cacheDir`, every installed file must also be byte-identical to its package's tarball, no
// file may exist that no tarball contains, and `entries` seals the verified dependency tree.
export function verifyLockedInstall(functionsDir, lockBytes, { cacheDir = null } = {}) {
  const base = verifyLockedMetadata(functionsDir, lockBytes);
  if (!base.ok) return base;
  const { lock, got } = base;
  const problems = [];
  // A package the installed record names but whose directory is absent: only an optional one.
  const present = Object.keys(got).filter((k) => {
    if (existsSync(join(functionsDir, ...k.split('/')))) return true;
    if (!lock.packages[k]?.optional) problems.push(`recorded but absent ${k}`);
    return false;
  });
  const owners = present.sort((a, b) => b.length - a.length);
  const expected = new Map();
  for (const key of owners) {
    const lockEntry = lock.packages[key];
    if (!cacheDir) { problems.push(`no dependency cache to verify ${key} against`); continue; }
    const where = cacacheContentPath(cacheDir, lockEntry.integrity);
    if (!where) { problems.push(`no sha512 integrity for ${key}`); continue; }
    let tgz; try { tgz = readFileSync(where.path); } catch { problems.push(`tarball not in cache ${key}`); continue; }
    if (createHash('sha512').update(tgz).digest('base64') !== where.base64) { problems.push(`tarball integrity differs ${key}`); continue; }
    try { expected.set(key, tarballFiles(tgz)); } catch (e) { problems.push(`${e.code || 'tarball'} ${key}`); }
  }
  const entries = [];
  const root = join(functionsDir, 'node_modules');
  if (existsSync(root)) {
    for (const { rel, st } of walkFiles(functionsDir).filter(f => f.rel === 'node_modules' || f.rel.startsWith('node_modules/'))) {
      const bytes = readFileSync(join(functionsDir, ...rel.split('/')));
      entries.push({ path: rel, size: st.size, sha256: sha256(bytes) });
      if (rel === 'node_modules/.package-lock.json') continue;
      const owner = owners.find(k => rel.startsWith(`${k}/`));
      if (!owner) { problems.push(`file outside every locked package ${rel}`); continue; }
      const want = expected.get(owner);
      if (!want) continue;
      const inner = rel.slice(owner.length + 1);
      const w = want.get(inner);
      if (!w) problems.push(`file not in ${owner} tarball ${inner}`);
      else { want.delete(inner); if (sha256(w) !== sha256(bytes)) problems.push(`differs from tarball ${rel}`); }
    }
  }
  for (const [owner, want] of expected) for (const inner of want.keys()) problems.push(`tarball file not installed ${owner}/${inner}`);
  return { ok: problems.length === 0, problems: [...new Set(problems)], entries: entries.sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

function verifyLockedMetadata(functionsDir, lockBytes) {
  const problems = [];
  let lock; let hidden;
  try { lock = JSON.parse(lockBytes.toString('utf8')); } catch { return { ok: false, problems: ['lockfile unreadable'] }; }
  const hiddenPath = join(functionsDir, 'node_modules', '.package-lock.json');
  if (!existsSync(hiddenPath)) return { ok: false, problems: ['no installed dependency record'] };
  try { hidden = JSON.parse(readFileSync(hiddenPath, 'utf8')); } catch { return { ok: false, problems: ['installed dependency record unreadable'] }; }
  if (lock.lockfileVersion !== 3 || !lock.packages) return { ok: false, problems: ['unsupported lockfile'] };
  const want = Object.entries(lock.packages).filter(([k, v]) => k && !v.dev && !v.link);
  const got = hidden.packages || {};
  for (const [k, v] of want) {
    const h = got[k];
    if (!h) { if (!v.optional) problems.push(`not installed ${k}`); continue; }
    if (h.version !== v.version || h.integrity !== v.integrity || h.resolved !== v.resolved) problems.push(`differs from lock ${k}`);
  }
  const allowed = new Set(want.map(([k]) => k));
  for (const k of Object.keys(got)) if (!allowed.has(k)) problems.push(`not in lock ${k}`);
  // Directory scan: every package directory must be a recorded package, with the recorded version.
  const scan = (abs, relBase) => {
    if (!existsSync(abs)) return;
    for (const d of readdirSync(abs, { withFileTypes: true })) {
      if (d.name === '.bin' || d.name === '.package-lock.json' || d.name === '.cache') continue;
      const full = join(abs, d.name); const st = lstatSync(full);
      if (st.isSymbolicLink()) { problems.push(`link in dependencies ${relBase}/${d.name}`); continue; }
      if (!st.isDirectory()) continue;
      if (d.name.startsWith('@')) { scan(full, `${relBase}/${d.name}`); continue; }
      const key = `${relBase}/${d.name}`.replace(/^\//, '');
      if (!allowed.has(key) || !got[key]) { problems.push(`unrecorded package ${key}`); continue; }
      let version = null; try { version = JSON.parse(readFileSync(join(full, 'package.json'), 'utf8')).version; } catch { /* below */ }
      if (version !== got[key].version) problems.push(`installed version differs ${key}`);
      scan(join(full, 'node_modules'), `${key}/node_modules`);
    }
  };
  scan(join(functionsDir, 'node_modules'), 'node_modules');
  return { ok: problems.length === 0, problems: [...new Set(problems)], lock, got };
}

// ── Upload ──────────────────────────────────────────────────────────────────────────────────────
// What the pinned CLI uploads from functions/: every file except its default ignores
// (prepareFunctionsUpload.js: node_modules, .git, firebase-debug.log, firebase-debug.*.log and
// .runtimeconfig.json, matched by minimatch with matchBase, so against every path segment's base).
// The runner requires firebase.json to declare no `ignore`, so these defaults are the whole list.
export const CLI_IGNORED = rel => rel.split('/').some(s => s === 'node_modules' || s === '.git'
  || s === '.runtimeconfig.json' || s === 'firebase-debug.log' || /^firebase-debug\..*\.log$/.test(s));
export function expectedUpload(manifest, source = 'functions') {
  return manifest.entries.filter(e => e.path.startsWith(`${source}/`)).map(e => ({ path: e.path.slice(source.length + 1), size: e.size, sha256: e.sha256 }))
    .filter(e => !CLI_IGNORED(e.path));
}

// The CLI's firebase-functions-hash source part: sha1 of the sorted sha1 of each uploaded file.
// Used only as corroboration, never as identity.
export function cliSourceHash(manifest, bytes, source = 'functions') {
  const list = manifest.entries.filter(e => e.path.startsWith(`${source}/`) && !CLI_IGNORED(e.path.slice(source.length + 1)))
    .map(e => createHash('sha1').update(bytes.get(e.blob)).digest('hex'));
  return createHash('sha1').update(list.sort().join('')).digest('hex');
}

// Minimal ZIP reader (central directory; stored and deflated entries).
export function readZip(buf) {
  const b = Buffer.from(buf);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) fail('upload-zip', 'no end record');
  const count = b.readUInt16LE(eocd + 10); let at = b.readUInt32LE(eocd + 16);
  if (count === 0xffff || at === 0xffffffff) fail('upload-zip', 'zip64 not supported');
  const entries = []; const seen = new Set();
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(at) !== 0x02014b50) fail('upload-zip', 'bad central header');
    const flags = b.readUInt16LE(at + 8); const method = b.readUInt16LE(at + 10);
    const csize = b.readUInt32LE(at + 20); const size = b.readUInt32LE(at + 24);
    const nlen = b.readUInt16LE(at + 28); const xlen = b.readUInt16LE(at + 30); const clen = b.readUInt16LE(at + 32);
    const attrs = b.readUInt32LE(at + 38); const local = b.readUInt32LE(at + 42);
    const name = b.subarray(at + 46, at + 46 + nlen).toString('utf8');
    at += 46 + nlen + xlen + clen;
    if (flags & 0x1) fail('upload-zip', `encrypted ${name}`);
    if (name.endsWith('/')) continue;
    if (name.startsWith('/') || name.includes('\\') || name.split('/').some(s => s === '..' || s === '.' || s === '')) fail('upload-zip', `path ${name}`);
    if (seen.has(name)) fail('upload-zip', `duplicate ${name}`);
    seen.add(name);
    if (b.readUInt32LE(local) !== 0x04034b50) fail('upload-zip', 'bad local header');
    const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw; else if (method === 8) data = inflateRawSync(raw); else fail('upload-zip', `method ${method}`);
    if (data.length !== size) fail('upload-zip', `size ${name}`);
    const unixMode = attrs >>> 16;
    entries.push({ path: name, size, sha256: sha256(data), fileType: unixMode ? (unixMode & 0o170000) : 0o100000 });
  }
  return entries.sort((x, y) => (x.path < y.path ? -1 : 1));
}

export function compareUpload(zipEntries, expected) {
  const want = new Map(expected.map(e => [e.path, e])); const problems = [];
  for (const z of zipEntries) {
    const e = want.get(z.path);
    if (!e) { problems.push(`upload has extra ${z.path}`); continue; }
    want.delete(z.path);
    if (z.size !== e.size || z.sha256 !== e.sha256) problems.push(`upload differs ${z.path}`);
    if (z.fileType !== 0o100000) problems.push(`upload entry is not a regular file ${z.path}`);
  }
  for (const p of want.keys()) problems.push(`upload lacks ${p}`);
  return { ok: problems.length === 0, problems };
}

// ── Toolchain ───────────────────────────────────────────────────────────────────────────────────
// Content digest of an installed package tree: every file's path and SHA-256, links marked. A
// changed byte anywhere (not just a changed version string) changes the digest.
export function treeDigest(root) {
  const out = [];
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, d.name); const rel = relative(root, abs).split(sep).join('/');
      if (d.isSymbolicLink()) out.push([rel, 'link']);
      else if (d.isDirectory()) walk(abs);
      else if (d.isFile()) out.push([rel, sha256(readFileSync(abs))]);
    }
  };
  walk(root);
  out.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  return { files: out.length, sha256: sha256(JSON.stringify(out)) };
}
