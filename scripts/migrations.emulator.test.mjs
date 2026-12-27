// The three data migrations as real command lines against the Firestore emulator only (no functions,
// so no trigger does their work for them): dry run, a killed apply resumed, a second apply, verify.
// Part of `npm run test:rules:unit`.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const require = createRequire(new URL('../functions/index.js', import.meta.url));
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');

// Its own demo project, so the rules suites' data is never touched.
const PROJECT_ID = 'demo-parkqueen-migrations';
const HOST = process.env.FIRESTORE_EMULATOR_HOST;
const PAGE = 200;
const USERS = 450;
const uid = (i) => `m${String(i).padStart(4, '0')}`;
let app;
let db;
// Each step is a whole CLI run over hundreds of accounts.
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

const script = (name) => fileURLToPath(new URL(`./${name}.js`, import.meta.url));

/** Runs a CLI; with killOnResume it is killed as soon as it reports its first completed page. */
function cli(name, args = [], { killOnResume = false, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script(name), ...args], {
      env: { ...process.env, GCLOUD_PROJECT: PROJECT_ID, FIRESTORE_EMULATOR_HOST: HOST, ...env },
    });
    let out = '';
    const read = (chunk) => {
      out += chunk;
      if (killOnResume && /resume with --after=\S+\n/.test(out)) child.kill('SIGKILL');
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('close', (code, signal) => resolve({
      code, signal, out, cursor: /resume with --after=(\S+)/.exec(out)?.[1],
    }));
  });
}

// Every document with its write time: equal stamps mean nothing was written.
async function stamps() {
  const queries = [
    ...['users', 'chats', 'publicProfiles', 'userLocations', 'accountLifecycle'].map((name) => db.collection(name)),
    db.collectionGroup('private'),
  ];
  const snaps = await Promise.all(queries.map((query) => query.get()));
  return snaps.flatMap((snap) => snap.docs.map((doc) => `${doc.ref.path} ${doc.updateTime.seconds}.${doc.updateTime.nanoseconds}`)).sort();
}

async function write(entries) {
  for (let i = 0; i < entries.length; i += 400) {
    const batch = db.batch();
    entries.slice(i, i + 400).forEach(([path, data]) => batch.set(db.doc(path), data));
    await batch.commit();
  }
}

async function clear() {
  const response = await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
  expect(response.ok).toBe(true);
}

beforeAll(() => {
  expect(HOST, 'run under firebase emulators:exec').toMatch(/^(127\.0\.0\.1|localhost):\d+$/);
  app = initializeApp({ projectId: PROJECT_ID }, 'migrations-test');
  db = getFirestore(app);
});
afterAll(async () => {
  await clear();
  await deleteApp(app);
});

describe('which project the migration CLIs accept', () => {
  const { assertMigrationProject, PRODUCTION_PROJECT_ID } = require('../scripts/migrationTarget.js');

  it('is production, or a demo project only together with a local emulator', () => {
    expect(assertMigrationProject({ GCLOUD_PROJECT: PRODUCTION_PROJECT_ID })).toBe(PRODUCTION_PROJECT_ID);
    expect(assertMigrationProject({ GCLOUD_PROJECT: 'demo-x', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' })).toBe('demo-x');
    for (const env of [
      {}, { GCLOUD_PROJECT: 'demo-x' }, { GCLOUD_PROJECT: 'demo-x', FIRESTORE_EMULATOR_HOST: 'firestore.example.com:443' },
      { GCLOUD_PROJECT: 'other-project', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' },
    ]) expect(() => assertMigrationProject(env)).toThrow(PRODUCTION_PROJECT_ID);
  });

  it('stops each CLI before it touches anything', async () => {
    for (const name of ['retire-private-root-fields', 'backfill-block-restrictions', 'backfill-public-profiles']) {
      const result = await cli(name, ['--apply'], { env: { GCLOUD_PROJECT: 'some-other-project' } });
      expect(result.code, name).toBe(1);
      expect(result.out).toContain('Set GCLOUD_PROJECT');
    }
  });
});

describe('retire-private-root-fields.js', () => {
  const fenced = uid(USERS - 1);
  const users = () => db.collection('users').get().then((snap) => snap.docs.map((doc) => [doc.id, doc.data()]));
  const withPrivateRoot = async () => (await users()).filter(([, data]) => 'email' in data || 'dob' in data).map(([id]) => id);

  beforeAll(async () => {
    await clear();
    const entries = [];
    for (let i = 0; i < USERS; i += 1) {
      const name = { fullName: `Driver ${i}`, status: 'Active' };
      const extra = i % 3 === 0 ? { email: `d${i}@example.test`, fcmToken: `token-${i}`, phone: '+10000000000' }
        : i % 3 === 1 ? { dob: '1990-01-01', lang: 'es' } : {};
      entries.push([`users/${uid(i)}`, { ...name, ...extra }]);
    }
    entries.push([`users/${uid(0)}/private/account`, { email: 'newer@example.test' }]);
    entries.push([`users/${fenced}`, { email: 'leaving@example.test' }]);
    entries.push([`accountLifecycle/${fenced}`, { decision: 'delete' }]);
    await write(entries);
  });

  it('writes nothing on a dry run', async () => {
    const before = await stamps();
    const result = await cli('retire-private-root-fields');
    expect(result.code).toBe(0);
    expect(result.out).toContain('Dry run (no writes)');
    expect(result.out).toContain("'would-migrate'");
    expect(result.out).not.toContain('example.test');
    expect(await stamps()).toEqual(before);
  });

  it('survives being killed part-way and resumes from the printed cursor', async () => {
    const all = (await withPrivateRoot()).length;
    const killed = await cli('retire-private-root-fields', ['--apply'], { killOnResume: true });
    expect(killed.out).not.toContain('Applied');
    expect(killed.cursor).toBe(uid(PAGE - 1));
    const left = await withPrivateRoot();
    expect(left.length).toBeGreaterThan(1);
    expect(left.length).toBeLessThan(all);
    // Each account is either untouched or done: nothing removed without being kept.
    for (const [id, data] of await users()) {
      const i = Number(id.slice(1));
      if (i % 3 !== 0 || id === fenced || 'email' in data) continue;
      expect((await db.doc(`users/${id}/private/preferences`).get()).data().fcmToken).toBe(`token-${i}`);
    }

    const resumed = await cli('retire-private-root-fields', ['--apply', `--after=${killed.cursor}`]);
    expect(resumed.code).toBe(0);
    expect(await withPrivateRoot()).toEqual([fenced]);
    expect((await db.doc(`users/${uid(0)}/private/account`).get()).data().email).toBe('newer@example.test');
    expect((await db.doc(`users/${uid(3)}/private/account`).get()).data().email).toBe('d3@example.test');
    expect((await db.doc(`users/${uid(4)}/private/profile`).get()).data().dob).toBe('1990-01-01');
    expect((await db.doc(`users/${uid(3)}`).get()).data()).toEqual({ fullName: 'Driver 3', status: 'Active' });
  });

  it('changes nothing the second time, and verify passes only once no account is left', async () => {
    const before = await stamps();
    const again = await cli('retire-private-root-fields', ['--apply']);
    expect(again.code).toBe(0);
    expect(again.out).not.toContain('migrated');
    expect(await stamps()).toEqual(before);
    // The account being deleted still holds a field, so this must not pass.
    expect((await cli('retire-private-root-fields', ['--verify'])).code).toBe(1);
    await db.doc(`users/${fenced}`).delete();
    expect((await cli('retire-private-root-fields', ['--verify'])).code).toBe(0);
  });
});

describe('backfill-block-restrictions.js', () => {
  const blockers = Array.from({ length: USERS }, (_, i) => i).filter((i) => i % 4 === 0 && i + 1 < USERS);
  const pair = (i) => [uid(i), uid(i + 1)];
  const restricted = async () => (await db.collection('chats').get()).docs.filter((doc) => doc.data().restrictedAt).length;

  beforeAll(async () => {
    await clear();
    const entries = [];
    for (let i = 0; i < USERS; i += 1) entries.push([`users/${uid(i)}`, { status: 'Active' }]);
    for (const i of blockers) {
      const [me, them] = pair(i);
      entries.push([`users/${me}/private/social`, { blockedUsers: [them] }]);
      entries.push([`chats/${me}_${them}`, { id: `${me}_${them}`, participants: [me, them], createdAt: Timestamp.now() }]);
    }
    await write(entries);
  });

  it('writes nothing on a dry run', async () => {
    const before = await stamps();
    const result = await cli('backfill-block-restrictions');
    expect(result.code).toBe(0);
    expect(result.out).toContain('Dry run (no writes)');
    expect(result.out).toContain(`blocks: ${blockers.length}`);
    expect(await stamps()).toEqual(before);
  });

  it('survives being killed part-way, resumes, and changes nothing the second time', async () => {
    const killed = await cli('backfill-block-restrictions', ['--apply'], { killOnResume: true });
    expect(killed.cursor).toBe(uid(PAGE - 1));
    expect(await restricted()).toBeLessThan(blockers.length);

    const resumed = await cli('backfill-block-restrictions', ['--apply', `--after=${killed.cursor}`]);
    expect(resumed.code).toBe(0);
    expect(await restricted()).toBe(blockers.length);
    for (const i of blockers) {
      const [me, them] = pair(i);
      const [mine, theirs] = await db.getAll(db.doc(`users/${me}/private/restrictions`), db.doc(`users/${them}/private/restrictions`));
      expect(mine.data().hiddenUserIds, me).toEqual([them]);
      expect(theirs.data().hiddenUserIds, them).toEqual([me]);
    }

    const before = await stamps();
    const again = await cli('backfill-block-restrictions', ['--apply']);
    expect(again.out).toContain('conversations: 0');
    expect(await stamps()).toEqual(before);
  });
});

describe('backfill-public-profiles.js', () => {
  beforeAll(async () => {
    await clear();
    await write(Array.from({ length: USERS }, (_, i) => [`users/${uid(i)}`, { fullName: `Driver ${i}`, crowns: i }]));
  });

  it('dry run, a killed apply resumed, then nothing left to do', async () => {
    const before = await stamps();
    expect((await cli('backfill-public-profiles')).out).toContain(`created: ${USERS}`);
    expect(await stamps()).toEqual(before);

    const killed = await cli('backfill-public-profiles', ['--apply'], { killOnResume: true });
    expect(killed.cursor).toBe(uid(PAGE - 1));
    expect((await db.collection('publicProfiles').get()).size).toBeLessThan(USERS);
    expect((await cli('backfill-public-profiles', ['--apply', `--after=${killed.cursor}`])).code).toBe(0);
    expect((await db.collection('publicProfiles').get()).size).toBe(USERS);

    const done = await stamps();
    expect((await cli('backfill-public-profiles', ['--apply'])).out).toContain(`unchanged: ${USERS}`);
    expect(await stamps()).toEqual(done);
  });
});
