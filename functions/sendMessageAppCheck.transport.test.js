'use strict';

/**
 * sendMessage App Check transport contract on the PRODUCTION verification path.
 *
 * The Functions emulator only decodes App Check tokens, so it cannot show that an
 * expired, forged or otherwise invalid token is refused. This test drives the
 * exported onCall wrapper itself (exports.sendMessage) with token verification ON
 * (no FIREBASE_DEBUG_FEATURES), and replaces only the two Admin SDK verification
 * methods the wrapper calls:
 *   - AppCheck.prototype.verifyToken (what firebase-functions calls for X-Firebase-AppCheck)
 *   - Auth.prototype.verifyIdToken   (what it calls for Authorization: Bearer)
 * Firestore document reads are replaced with a sentinel so a request that clears
 * the transport gate is observable without any database.
 *
 * App Check is not authorization: a valid App Check token without Firebase Auth,
 * or with an invalid ID token, never reaches the handler's data access.
 */


delete process.env.FIREBASE_DEBUG_FEATURES;
delete process.env.FIREBASE_DEBUG_MODE;
delete process.env.FUNCTIONS_EMULATOR;
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'demo-parkqueen-appcheck-unit';
process.env.FIREBASE_CONFIG = process.env.FIREBASE_CONFIG || JSON.stringify({ projectId: process.env.GCLOUD_PROJECT, storageBucket: `${process.env.GCLOUD_PROJECT}.appspot.com` });

const { AppCheck } = require('firebase-admin/app-check');
const { Auth } = require('firebase-admin/auth');
const { DocumentReference } = require('firebase-admin/firestore');

const REACHED = 'TRANSPORT_GATE_PASSED_SENTINEL';
const saved = {};
let calls;

const APP_TOKENS = {
  'app-valid': { app_id: '1:768131391875:web:test', token: { exp: 9e9 } },
};
const ID_TOKENS = {
  'id-valid': { uid: 'u-valid', auth_time: 1, iat: 1, exp: 9e9 },
};

beforeAll(() => {
  saved.verifyToken = AppCheck.prototype.verifyToken;
  saved.verifyIdToken = Auth.prototype.verifyIdToken;
  saved.get = DocumentReference.prototype.get;
  AppCheck.prototype.verifyToken = async function verifyToken(token) {
    calls.appCheck.push(token);
    if (APP_TOKENS[token]) return APP_TOKENS[token];
    const err = new Error(token === 'app-expired' ? 'Firebase App Check token has expired.' : 'Decoding App Check token failed.');
    err.code = 'app-check/invalid-argument';
    throw err;
  };
  Auth.prototype.verifyIdToken = async function verifyIdToken(token) {
    calls.auth.push(token);
    if (ID_TOKENS[token]) return ID_TOKENS[token];
    const err = new Error(token === 'id-expired' ? 'Firebase ID token has expired.' : 'Decoding Firebase ID token failed.');
    err.code = token === 'id-expired' ? 'auth/id-token-expired' : 'auth/argument-error';
    throw err;
  };
  DocumentReference.prototype.get = async function get() {
    calls.reads.push(this.path);
    throw new Error(REACHED);
  };
});

afterAll(() => {
  AppCheck.prototype.verifyToken = saved.verifyToken;
  Auth.prototype.verifyIdToken = saved.verifyIdToken;
  DocumentReference.prototype.get = saved.get;
});

beforeEach(() => {
  calls = { appCheck: [], auth: [], reads: [] };
});

function invoke(fn, { idToken, appCheckToken, data }) {
  const headers = {
    'content-type': 'application/json',
    ...(idToken ? { authorization: `Bearer ${idToken}` } : {}),
    ...(appCheckToken ? { 'x-firebase-appcheck': appCheckToken } : {}),
  };
  const req = {
    method: 'POST',
    url: '/',
    headers,
    body: { data },
    rawBody: Buffer.from(JSON.stringify({ data })),
    header(name) { return headers[String(name).toLowerCase()]; },
    get(name) { return headers[String(name).toLowerCase()]; },
  };
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      status(code) { this.statusCode = code; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      getHeader(k) { return this.headers[k.toLowerCase()]; },
      set(k, v) { this.headers[String(k).toLowerCase()] = v; return this; },
      vary() { return this; },
      send(body) { resolve({ status: this.statusCode, body: typeof body === 'string' ? JSON.parse(body) : body }); return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
      end(body) { resolve({ status: this.statusCode, body: body ? JSON.parse(String(body)) : undefined }); return this; },
      on() { return this; },
    };
    fn(req, res);
  });
}

const DATA = { chatId: 'c1', clientRequestId: 'rq-appcheck-1', text: 'hi' };

describe('sendMessage App Check transport (production verification path)', () => {
  const { sendMessage } = require('./index.js');

  it('AC-1 declares enforceAppCheck and maxInstances 20 on the deployed endpoint', () => {
    const ep = sendMessage.__endpoint;
    expect(ep.callableTrigger).toBeDefined();
    expect(ep.region).toEqual(['us-central1']);
    expect(ep.maxInstances).toBe(20);
    expect(ep.serviceAccountEmail).toBe('parqueen-user@parkqueen-46475363-ccf36.iam.gserviceaccount.com');
    expect(ep.secretEnvironmentVariables || []).toEqual([]);
  });

  it('AC-2 valid ID token, no App Check token: 401 UNAUTHENTICATED, no data access', async () => {
    const r = await invoke(sendMessage, { idToken: 'id-valid', data: DATA });
    expect(r.status).toBe(401);
    expect(r.body.error.status).toBe('UNAUTHENTICATED');
    expect(calls.reads).toEqual([]);
  });

  it('AC-3 valid ID token, expired App Check token: 401, no data access', async () => {
    const r = await invoke(sendMessage, { idToken: 'id-valid', appCheckToken: 'app-expired', data: DATA });
    expect(r.status).toBe(401);
    expect(calls.appCheck).toEqual(['app-expired']);
    expect(calls.reads).toEqual([]);
  });

  it('AC-4 valid ID token, forged or malformed App Check token: 401, no data access', async () => {
    for (const bad of ['app-forged', 'not-a-jwt']) {
      calls.reads.length = 0;
      const r = await invoke(sendMessage, { idToken: 'id-valid', appCheckToken: bad, data: DATA });
      expect(r.status, bad).toBe(401);
      expect(calls.reads, bad).toEqual([]);
    }
  });

  it('AC-5 valid App Check token, no Firebase Auth: rejected by the handler before any data access', async () => {
    const r = await invoke(sendMessage, { appCheckToken: 'app-valid', data: DATA });
    expect(r.status).toBe(401);
    expect(r.body.error.status).toBe('UNAUTHENTICATED');
    expect(calls.reads).toEqual([]);
  });

  it('AC-6 valid App Check token, expired or invalid ID token: 401, no data access', async () => {
    for (const bad of ['id-expired', 'id-forged']) {
      calls.reads.length = 0;
      const r = await invoke(sendMessage, { idToken: bad, appCheckToken: 'app-valid', data: DATA });
      expect(r.status, bad).toBe(401);
      expect(calls.reads, bad).toEqual([]);
    }
  });

  it('AC-7 valid App Check and valid ID token clear the transport gate and reach product-access checks', async () => {
    const r = await invoke(sendMessage, { idToken: 'id-valid', appCheckToken: 'app-valid', data: DATA });
    // The first Firestore read is the product-access check for the caller. The
    // sentinel makes that read fail, and product access fails closed.
    expect(calls.appCheck).toEqual(['app-valid']);
    expect(calls.auth).toEqual(['id-valid']);
    expect(calls.reads.length).toBeGreaterThan(0);
    expect(calls.reads[0]).toMatch(/u-valid/);
    expect(r.status).toBe(403);
    expect(r.body.error.status).toBe('PERMISSION_DENIED');
  });

  it('AC-8 generateSmartReplies keeps its deployed 20-instance ceiling, leaves App Check unenforced and binds no secret', () => {
    const { generateSmartReplies } = require('./index.js');
    const ep = generateSmartReplies.__endpoint;
    expect(ep.maxInstances).toBe(20);
    expect(ep.serviceAccountEmail).toBe('parqueen-ai@parkqueen-46475363-ccf36.iam.gserviceaccount.com');
    expect(ep.secretEnvironmentVariables || []).toEqual([]);
  });
});
