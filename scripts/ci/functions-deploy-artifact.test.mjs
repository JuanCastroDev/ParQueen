// T01/T02: the deploy workspace is exactly main's blobs plus a lockfile-exact install, and the
// uploaded archive is compared path by path. Disposable standalone repositories only.
import { describe, it, expect } from 'vitest';
import { mkdirSync, writeFileSync, symlinkSync, renameSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import {
  sealManifest, materialize, verifyWorkspace, verifyLockedInstall, readZip, compareUpload, expectedUpload, cliSourceHash, listTree, digestOf, CLI_IGNORED,
} from './functions-deploy-artifact.mjs';
import { tmp, initRepo, writeFiles, commit, g, storedZip, walkUpload } from './functions-deploy-fixtures.mjs';
import { createHash } from 'node:crypto';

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
});

describe('T01 lockfile-exact dependency install', () => {
  const lock = { lockfileVersion: 3, requires: true, packages: { '': { name: 'functions' },
    'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-a' },
    'node_modules/opt': { version: '2.0.0', resolved: 'https://registry.npmjs.org/opt/-/opt-2.0.0.tgz', integrity: 'sha512-o', optional: true } } };
  function install(dir, { hidden = lock.packages, dirs = { 'node_modules/a': '1.0.0' } } = {}) {
    const { '': _root, ...pk } = hidden;
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '.package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: pk }));
    for (const [p, v] of Object.entries(dirs)) { mkdirSync(join(dir, p), { recursive: true }); writeFileSync(join(dir, p, 'package.json'), JSON.stringify({ version: v })); }
  }
  const bytes = Buffer.from(JSON.stringify(lock));
  it('accepts the exact install, with a platform-optional package absent', () => {
    const d = tmp(); install(d);
    expect(verifyLockedInstall(d, bytes)).toEqual({ ok: true, problems: [] });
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
    for (const v of variants) { const d = tmp(); v(d); expect(verifyLockedInstall(d, bytes).ok).toBe(false); }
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
