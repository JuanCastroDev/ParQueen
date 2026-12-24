// T01/T02: the deploy workspace is exactly main's blobs plus a lockfile-exact install, and the
// uploaded archive is compared path by path. Disposable standalone repositories only.
import { describe, it, expect } from 'vitest';
import { mkdirSync, writeFileSync, symlinkSync, renameSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import {
  sealManifest, materialize, verifyWorkspace, verifyLockedInstall, readZip, compareUpload, expectedUpload, cliSourceHash, listTree, digestOf, CLI_IGNORED, gitEnv,
} from './functions-deploy-artifact.mjs';
import { tmp, initRepo, writeFiles, commit, g, storedZip, walkUpload, npmTarball, cachePut } from './functions-deploy-fixtures.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const sha1 = b => createHash('sha1').update(b).digest('hex');
function repoWith(files) { const dir = initRepo(join(tmp(), 'r')); writeFiles(dir, files); return { dir, head: commit(dir, 'c') }; }
const FILES = { 'functions/index.js': 'exports.a = 1;\n', 'functions/lib/b.js': 'module.exports = 2;\n', 'functions/package-lock.json': '{}', 'firebase.json': '{}' };
const fresh = (manifest, bytes) => { const ws = join(tmp(), 'ws'); mkdirSync(ws); materialize(ws, manifest, bytes); return ws; };
const writable = f => chmodSync(f, 0o644);

describe('T01/T02 sealed manifest and workspace', () => {
  it('builds identical manifests from the same commit, with path, mode, size, sha256 and blob id', () => {
    const r = repoWith(FILES);
    const a = sealManifest(r.dir, r.head, ['functions', 'firebase.json']);
    const b = sealManifest(r.dir, r.head, ['functions', 'firebase.json']);
    expect(digestOf(a.manifest)).toBe(digestOf(b.manifest));
    expect(a.manifest.entries.map(e => e.path)).toEqual(['firebase.json', 'functions/index.js', 'functions/lib/b.js', 'functions/package-lock.json']);
    expect(a.manifest.entries[1]).toMatchObject({ mode: '100644', size: 15 });
  });
  it('uses committed blobs only: untracked files, working-tree edits and replacement objects never enter', () => {
    const r = repoWith(FILES);
    writeFileSync(join(r.dir, 'functions', 'untracked.js'), 'x');
    writeFileSync(join(r.dir, 'functions', 'index.js'), 'exports.a = "edited";\n');
    const blob = g(r.dir, ['rev-parse', `${r.head}:functions/index.js`]).trim();
    const other = g(r.dir, ['hash-object', '-w', '--stdin'], { input: 'exports.a = "replaced";\n' }).trim();
    g(r.dir, ['replace', blob, other]);
    const { manifest, bytes } = sealManifest(r.dir, r.head, ['functions']);
    expect(manifest.entries.map(e => e.path)).not.toContain('functions/untracked.js');
    expect(bytes.get(manifest.entries.find(e => e.path === 'functions/index.js').blob).toString()).toBe('exports.a = 1;\n');
  });
  it('refuses executable files and symbolic links in the tree', () => {
    const r = repoWith(FILES);
    g(r.dir, ['update-index', '--chmod=+x', 'functions/index.js']); g(r.dir, ['commit', '-q', '-m', 'x']);
    expect(() => listTree(r.dir, g(r.dir, ['rev-parse', 'HEAD']).trim(), ['functions'])).toThrow(/artifact-mode/);
    const r2 = repoWith(FILES);
    const link = g(r2.dir, ['hash-object', '-w', '--stdin'], { input: '../firebase.json' }).trim();
    g(r2.dir, ['update-index', '--add', '--cacheinfo', `120000,${link},functions/link.js`]); g(r2.dir, ['commit', '-q', '-m', 'l']);
    expect(() => listTree(r2.dir, g(r2.dir, ['rev-parse', 'HEAD']).trim(), ['functions'])).toThrow(/artifact-mode/);
  });
  it('detects an extra, missing, changed, renamed or line-ending-changed file, and links', () => {
    const r = repoWith(FILES);
    const { manifest, bytes } = sealManifest(r.dir, r.head, ['functions', 'firebase.json']);
    expect(verifyWorkspace(fresh(manifest, bytes), manifest).ok).toBe(true);
    const cases = [
      ws => writeFileSync(join(ws, 'functions', 'extra.js'), 'x'),
      ws => { writable(join(ws, 'functions', 'lib', 'b.js')); renameSync(join(ws, 'functions', 'lib', 'b.js'), join(ws, 'functions', 'lib', 'c.js')); },
      ws => { const f = join(ws, 'functions', 'index.js'); writable(f); writeFileSync(f, 'exports.a = 2;\n'); },
      ws => { const f = join(ws, 'functions', 'index.js'); writable(f); writeFileSync(f, 'exports.a = 1;\r\n'); },
    ];
    for (const edit of cases) { const ws = fresh(manifest, bytes); edit(ws); expect(verifyWorkspace(ws, manifest).ok).toBe(false); }
    const ws = fresh(manifest, bytes); mkdirSync(join(tmp(), 'target'), { recursive: true });
    symlinkSync(tmp(), join(ws, 'functions', 'linked'), 'junction');
    expect(() => verifyWorkspace(ws, manifest)).toThrow(/workspace-link/);
  });
  it('detects two files swapping contents (the old content-multiset hash did not)', () => {
    const r = repoWith({ 'functions/a.js': 'A', 'functions/b.js': 'B' });
    const { manifest, bytes } = sealManifest(r.dir, r.head, ['functions']);
    const ws = fresh(manifest, bytes);
    for (const f of ['a.js', 'b.js']) writable(join(ws, 'functions', f));
    writeFileSync(join(ws, 'functions', 'a.js'), 'B'); writeFileSync(join(ws, 'functions', 'b.js'), 'A');
    expect(verifyWorkspace(ws, manifest).problems).toEqual(['changed functions/a.js', 'changed functions/b.js']);
  });
  it('with a sealed dependency tree, nothing under node_modules escapes the comparison', () => {
    const r = repoWith({ 'functions/a.js': 'A' });
    const { manifest, bytes } = sealManifest(r.dir, r.head, ['functions']);
    const ws = fresh(manifest, bytes);
    writeFiles(ws, { 'functions/node_modules/x/index.js': 'ok' });
    const dependencies = { entries: [{ path: 'functions/node_modules/x/index.js', size: 2, sha256: createHash('sha256').update('ok').digest('hex'), dependency: true }] };
    expect(verifyWorkspace(ws, manifest, { dependencies }).ok).toBe(true);
    writeFiles(ws, { 'functions/node_modules/x/index.js': 'no', 'functions/node_modules/y.js': '' });
    expect(verifyWorkspace(ws, manifest, { dependencies }).problems).toEqual(['changed functions/node_modules/x/index.js', 'unexpected file functions/node_modules/y.js']);
  });
});

describe('T01 lockfile-exact dependency install', () => {
  // Package a's real tarball, in a cache the way npm stores it; the lock records its sha512.
  const cacheDir = tmp();
  const A_FILES = { 'package.json': JSON.stringify({ version: '1.0.0' }), 'index.js': 'module.exports = 1;\n', 'lib/util.js': 'exports.u = 2;\n' };
  const aIntegrity = cachePut(cacheDir, npmTarball(A_FILES));
  const lock = { lockfileVersion: 3, requires: true, packages: { '': { name: 'functions' },
    'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: aIntegrity },
    'node_modules/opt': { version: '2.0.0', resolved: 'https://registry.npmjs.org/opt/-/opt-2.0.0.tgz', integrity: 'sha512-o', optional: true } } };
  function install(dir, { hidden = lock.packages, dirs = { 'node_modules/a': '1.0.0' } } = {}) {
    const { '': _root, ...pk } = hidden;
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: pk }));
    for (const [p, v] of Object.entries(dirs)) {
      mkdirSync(join(dir, p), { recursive: true });
      if (p === 'node_modules/a' && v === '1.0.0') writeFiles(join(dir, p), A_FILES);
      else writeFileSync(join(dir, p, 'package.json'), JSON.stringify({ version: v }));
    }
  }
  const bytes = Buffer.from(JSON.stringify(lock));
  it('accepts the exact install, with a platform-optional package absent', () => {
    const d = tmp(); install(d);
    const v = verifyLockedInstall(d, bytes, { cacheDir });
    expect(v).toMatchObject({ ok: true, problems: [] });
    expect(v.entries.map(e => e.path)).toEqual(['node_modules/.package-lock.json', 'node_modules/a/index.js', 'node_modules/a/lib/util.js', 'node_modules/a/package.json']);
  });
  it('Stage 3 D1: refuses installed bytes that differ from the lockfile tarball, even with a valid lockfile', () => {
    const cases = [
      [d => writeFileSync(join(d, 'node_modules/a/index.js'), 'module.exports = "tampered";\n'), 'differs from tarball node_modules/a/index.js'],
      [d => writeFileSync(join(d, 'node_modules/a/lib/extra.js'), 'x'), 'file not in node_modules/a tarball lib/extra.js'],
      [d => writeFileSync(join(d, 'node_modules/a/lib/util.js'), ''), 'differs from tarball node_modules/a/lib/util.js'],
      [d => { mkdirSync(join(d, 'node_modules/.bin')); writeFileSync(join(d, 'node_modules/.bin/a'), '#!'); }, 'file outside every locked package node_modules/.bin/a'],
    ];
    for (const [mutate, problem] of cases) {
      const d = tmp(); install(d); mutate(d);
      const v = verifyLockedInstall(d, bytes, { cacheDir });
      expect(v.ok).toBe(false); expect(v.problems).toContain(problem);
    }
    const missing = tmp(); install(missing); renameSync(join(missing, 'node_modules/a/lib/util.js'), join(tmp(), 'moved.js'));
    expect(verifyLockedInstall(missing, bytes, { cacheDir }).problems).toContain('tarball file not installed node_modules/a/lib/util.js');
  });
  it('refuses without the cache, with a tarball missing from it, or with a cached tarball whose bytes are not the lock digest', () => {
    const d = tmp(); install(d);
    expect(verifyLockedInstall(d, bytes).problems).toEqual(['no dependency cache to verify node_modules/a against']);
    expect(verifyLockedInstall(d, bytes, { cacheDir: tmp() }).problems).toEqual(['tarball not in cache node_modules/a']);
    const bad = tmp(); const integrity = cachePut(bad, npmTarball(A_FILES));
    const hexd = Buffer.from(integrity.slice(7), 'base64').toString('hex');
    writeFileSync(join(bad, '_cacache', 'content-v2', 'sha512', hexd.slice(0, 2), hexd.slice(2, 4), hexd.slice(4)), npmTarball({ ...A_FILES, 'index.js': 'evil' }));
    expect(verifyLockedInstall(d, bytes, { cacheDir: bad }).problems).toEqual(['tarball integrity differs node_modules/a']);
  });
  it('refuses a missing record, an extra or nested package, a different version or integrity, and a link', () => {
    const variants = [
      d => { mkdirSync(join(d, 'node_modules')); },
      d => install(d, { dirs: { 'node_modules/a': '1.0.0', 'node_modules/evil': '9.9.9' } }),
      d => install(d, { dirs: { 'node_modules/a': '1.0.0', 'node_modules/a/node_modules/x': '1.0.0' } }),
      d => install(d, { dirs: { 'node_modules/a': '1.0.1' } }),
      d => install(d, { hidden: { ...lock.packages, 'node_modules/a': { ...lock.packages['node_modules/a'], integrity: 'sha512-other' } } }),
      d => { install(d, { dirs: {} }); symlinkSync(tmp(), join(d, 'node_modules', 'a'), 'junction'); },
    ];
    for (const v of variants) { const d = tmp(); v(d); expect(verifyLockedInstall(d, bytes, { cacheDir }).ok).toBe(false); }
  });
});

describe('T02 upload comparison', () => {
  const manifest = { entries: [
    { path: 'functions/index.js', size: 3, sha256: createHash('sha256').update('abc').digest('hex') },
    { path: 'functions/x/y.js', size: 1, sha256: createHash('sha256').update('y').digest('hex') },
    { path: 'firebase.json', size: 2, sha256: 'z' },
  ] };
  it('accepts the exact upload and ignores what the CLI ignores', () => {
    expect(expectedUpload(manifest).map(e => e.path)).toEqual(['index.js', 'x/y.js']);
    expect(compareUpload(readZip(storedZip([['index.js', Buffer.from('abc')], ['x/y.js', Buffer.from('y')]])), expectedUpload(manifest)).ok).toBe(true);
    for (const p of ['node_modules/a.js', 'x/node_modules/b.js', 'firebase-debug.log', 'x/firebase-debug.2.log', 'x/.runtimeconfig.json', '.git/HEAD']) expect(CLI_IGNORED(p)).toBe(true);
    expect(CLI_IGNORED('index.js')).toBe(false);
  });
  it('rejects swapped, extra, missing, non-regular, duplicate and traversal entries', () => {
    const want = expectedUpload(manifest);
    expect(compareUpload(readZip(storedZip([['index.js', Buffer.from('y')], ['x/y.js', Buffer.from('abc')]])), want).ok).toBe(false);
    expect(compareUpload(readZip(storedZip([['index.js', Buffer.from('abc')], ['x/y.js', Buffer.from('y')], ['z.js', Buffer.from('')]])), want).ok).toBe(false);
    expect(compareUpload(readZip(storedZip([['index.js', Buffer.from('abc')]])), want).ok).toBe(false);
    expect(compareUpload(readZip(storedZip([['index.js', Buffer.from('abc'), 0o120777], ['x/y.js', Buffer.from('y')]])), want).problems).toEqual(['upload entry is not a regular file index.js']);
    expect(() => readZip(storedZip([['index.js', Buffer.from('abc')], ['index.js', Buffer.from('abc')]]))).toThrow(/duplicate/);
    expect(() => readZip(storedZip([['../index.js', Buffer.from('abc')]]))).toThrow(/upload-zip/);
  });
  it('computes the CLI source hash the same way as an independent packager', () => {
    const r = repoWith({ ...FILES, 'functions/node_modules/ignored.js': 'n' });
    const { manifest: m, bytes } = sealManifest(r.dir, r.head, ['functions']);
    const ws = fresh(m, bytes);
    const independent = sha1(walkUpload(join(ws, 'functions')).map(([, b]) => sha1(b)).sort().join(''));
    expect(cliSourceHash(m, bytes)).toBe(independent);
    expect(readFileSync(join(ws, 'functions', 'index.js'), 'utf8')).toBe(FILES['functions/index.js']);
  });
});

// Guard-test reliability (Stage 4): no detached background maintenance rewrites a guard repository
// while the guard reads it. Every guard Git command (runner cache, fixture repositories) carries
// the settings, and a fetch into a bare cache starts no `maintenance` child.
describe('Stage 4 reliability: no background Git maintenance in guard repositories', () => {
  it('runs every guard Git command with automatic maintenance and auto-gc off, and a fetch starts no maintenance child', async () => {
    const { GIT_ARGS } = await import('./functions-deploy-artifact.mjs');
    expect(GIT_ARGS).toEqual(expect.arrayContaining(['maintenance.auto=false', 'gc.auto=0']));
    const src = initRepo(join(tmp(), 'src'));
    writeFiles(src, Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`f${i}.txt`, `${i}\n`])));
    const a = commit(src, 'a');
    writeFiles(src, Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`g${i}.txt`, `${i}\n`])));
    const b = commit(src, 'b');
    const cache = join(tmp(), 'cache.git'); mkdirSync(cache); g(cache, ['init', '--bare', '-q']);
    expect(g(cache, ['config', '--get', 'maintenance.auto']).trim()).toBe('false');
    expect(g(cache, ['config', '--get', 'gc.auto']).trim()).toBe('0');
    g(cache, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', src, `+${a}:refs/x/a`]);
    // The second fetch is the one that, with maintenance on, starts a detached geometric repack.
    const trace = join(tmp(), 'trace.json');
    execFileSync('git', [...GIT_ARGS, '-C', cache, 'fetch', '-q', '--no-tags', '--no-write-fetch-head', src, `+${b}:refs/x/b`],
      { env: { ...gitEnv(), GIT_TRACE2_EVENT: trace }, stdio: 'ignore' });
    const children = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.event === 'child_start').map(e => e.argv.join(' '));
    expect(children.some(c => /\bmaintenance\b|\brepack\b|\bgc\b/.test(c))).toBe(false);
  });
});
