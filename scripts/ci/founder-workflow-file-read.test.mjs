import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Passthrough instrumentation uses only this file's disposable fixtures.
// Metadata/error faults are synthetic, not a pathname-swap reproduction.
const observed = vi.hoisted(() => ({ opens: [], reads: [], closes: [], statCalls: 0,
  failStatAt: 0, failRead: false, mismatch: false, symlink: false, unknownIdentity: false, changed: false }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs,
    openSync: (...args) => { const fd = fs.openSync(...args); observed.opens.push({ fd, flags: args[1] }); return fd; },
    closeSync: (fd) => { observed.closes.push(fd); return fs.closeSync(fd); },
    readFileSync: (target, ...args) => {
      if (typeof target === 'number') { observed.reads.push(target); if (observed.failRead) throw new Error('SYNTHETIC_READ_FAILURE'); }
      return fs.readFileSync(target, ...args);
    },
    fstatSync: (fd, options) => {
      observed.statCalls += 1;
      if (observed.statCalls === observed.failStatAt) throw new Error('SYNTHETIC_STAT_FAILURE');
      const stats = fs.fstatSync(fd, options);
      if (observed.unknownIdentity) stats.ino = 0n;
      if (observed.changed && observed.statCalls === 2) stats.mtimeNs += 1n;
      return stats;
    },
    lstatSync: (...args) => {
      const stats = fs.lstatSync(...args);
      if (observed.mismatch) stats.ino += 1n;
      if (observed.symlink) stats.isSymbolicLink = () => true;
      return stats;
    },
  };
});
import { regular } from './founder-workflow-core.mjs';
const fs = await vi.importActual('node:fs');
const folders = [];
function reset() {
  Object.assign(observed, { opens: [], reads: [], closes: [], statCalls: 0,
    failStatAt: 0, failRead: false, mismatch: false, symlink: false, unknownIdentity: false, changed: false });
}
function temp() { const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'parqueen-regular-read-'))); folders.push(folder); return folder; }
function fixture(contents = 'synthetic data') { const file = path.join(temp(), 'sample.txt'); fs.writeFileSync(file, contents); return file; }
function closed() {
  expect(observed.closes).toEqual(observed.opens.map((item) => item.fd));
  for (const { fd } of observed.opens) {
    let error;
    try { fs.fstatSync(fd); } catch (caught) { error = caught; }
    expect(error?.code).toBe('EBADF');
  }
}
beforeEach(reset);
afterEach(() => {
  for (const folder of folders.splice(0)) {
    expect(path.dirname(folder)).toBe(fs.realpathSync.native(tmpdir()));
    expect(path.basename(folder).startsWith('parqueen-regular-read-')).toBe(true);
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

describe('descriptor-bound regular reads with disposable files', () => {
  it('reads exact bytes through the checked descriptor and always closes it', () => {
    const bytes = Buffer.from('synthetic UTF-8 — data'); const file = fixture(bytes);
    expect(regular(file)).toEqual(bytes);
    expect(observed.opens).toHaveLength(1);
    expect(observed.opens[0].flags).toBe(fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    expect(observed.reads).toEqual([observed.opens[0].fd]); closed();
  });
  it('supports empty and repeated reads without modifying evidence bytes', () => {
    const file = fixture('');
    expect(regular(file)).toEqual(Buffer.alloc(0)); expect(regular(file)).toEqual(Buffer.alloc(0));
    expect(fs.readFileSync(file).length).toBe(0); expect(observed.opens).toHaveLength(2); closed();
  });
  it('rejects missing paths and directories without returning file contents', () => {
    expect(() => regular(path.join(temp(), 'missing'))).toThrow();
    expect(() => regular(temp())).toThrow(); expect(observed.reads).toEqual([]); closed();
  });
  it('preserves rejection of a static directory-junction alias', () => {
    const folder = temp(), actual = path.join(folder, 'actual'), alias = path.join(folder, 'alias');
    fs.mkdirSync(actual); fs.writeFileSync(path.join(actual, 'sample.txt'), 'synthetic'); fs.symlinkSync(actual, alias, 'junction');
    expect(() => regular(path.join(alias, 'sample.txt'))).toThrow('UNSAFE_FILE');
    expect(observed.reads).toEqual([]); closed();
  });
  it('rejects synthetic symlink metadata before reading the opened object', () => {
    const file = fixture(); observed.symlink = true;
    expect(() => regular(file)).toThrow('UNSAFE_FILE'); expect(observed.reads).toEqual([]); closed();
  });
  it('fails closed for unknown opened identity or inconsistent named identity', () => {
    for (const mode of ['unknownIdentity', 'mismatch']) {
      reset(); const file = fixture(); observed[mode] = true;
      expect(() => regular(file)).toThrow('UNSAFE_FILE'); expect(observed.reads).toEqual([]); closed();
    }
  });
  it('closes descriptors after initial or final metadata errors', () => {
    for (const call of [1, 2]) {
      reset(); const file = fixture(); observed.failStatAt = call;
      expect(() => regular(file)).toThrow('SYNTHETIC_STAT_FAILURE'); closed();
    }
  });
  it('closes descriptors when a synthetic read fails', () => {
    const file = fixture(); observed.failRead = true;
    expect(() => regular(file)).toThrow('SYNTHETIC_READ_FAILURE'); closed();
  });
  it('rejects inconsistent post-read metadata and preserves the fixture', () => {
    const file = fixture(); observed.changed = true;
    expect(() => regular(file)).toThrow('FILE_CHANGED_DURING_READ'); closed();
    expect(fs.readFileSync(file, 'utf8')).toBe('synthetic data');
  });
});
