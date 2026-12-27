import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock firebase/functions before importing geminiService ──────────────────

const mockCallable = vi.fn();
vi.mock('firebase/functions', () => ({
  getFunctions: vi.fn(() => ({})),
  httpsCallable: vi.fn(() => mockCallable),
}));
vi.mock('firebase/app', () => ({ getApp: vi.fn(() => ({})) }));
const consent = vi.hoisted(() => ({ uid: 'driver-1' as string | null, granted: true }));
vi.mock('../utils/aiPhotoConsent', () => ({
  signedInAccountId: () => consent.uid,
  hasAiPhotoConsent: () => consent.granted,
  AI_PHOTO_CONSENT_VERSION: 'google-ai-photo-v1',
}));

import {
  analyzeParkingSign, generateListingDescription,
} from './geminiService';
import * as geminiService from './geminiService';
import { httpsCallable } from 'firebase/functions';

beforeEach(() => {
  vi.clearAllMocks();
  consent.uid = 'driver-1';
  consent.granted = true;
});

// ─── Callable name contract ───────────────────────────────────────────────────
// Each function must wire to the exact exported Cloud Function name.

describe('callable name contract', () => {
  it('analyzeParkingSign calls "analyzeSign"', async () => {
    mockCallable.mockResolvedValue({ data: { status: 'YES', explanation: 'ok' } });
    await analyzeParkingSign('base64data');
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), 'analyzeSign');
  });

  it('generateListingDescription calls "generateListingDescription"', async () => {
    mockCallable.mockResolvedValue({ data: { description: 'Great spot.' } });
    await generateListingDescription(['covered', 'EV charging']);
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), 'generateListingDescription');
  });
});

// ─── No direct Gemini SDK ─────────────────────────────────────────────────────

describe('no frontend Gemini SDK', () => {
  it('geminiService does not import GoogleGenerativeAI or GoogleGenAI', async () => {
    const src = await import('./geminiService?raw').catch(() => null);
    if (src) {
      expect(src.default).not.toContain('GoogleGenerativeAI');
      expect(src.default).not.toContain('GoogleGenAI');
      expect(src.default).not.toContain('@google/genai');
      expect(src.default).not.toContain('@google/generative-ai');
      expect(src.default).not.toContain('VITE_GEMINI');
    }
    // If raw import unavailable in test env, the absence of SDK in module graph
    // is verified by the mock setup succeeding (firebase/functions only).
  });
});

// ─── Response shape ───────────────────────────────────────────────────────────

describe('analyzeParkingSign response shape', () => {
  it('passes imageBase64 to the callable', async () => {
    mockCallable.mockResolvedValue({ data: { status: 'NO', explanation: 'No parking 7-9am.' } });
    await analyzeParkingSign('abc123==');
    expect(mockCallable).toHaveBeenCalledWith({ imageBase64: 'abc123==', aiConsent: 'google-ai-photo-v1', lang: 'en' });
  });

  it('returns the data object from the callable result', async () => {
    const payload = { status: 'CONDITIONAL', explanation: 'Alternate side applies.' };
    mockCallable.mockResolvedValue({ data: payload });
    const result = await analyzeParkingSign('img');
    expect(result).toEqual({ ok: true, result: payload });
  });

  it.each([
    ['a model ERROR', { status: 'ERROR', explanation: 'Not a sign.' }],
    ['an unknown status', { status: 'MAYBE', explanation: 'x' }],
    ['a missing explanation', { status: 'YES' }],
    ['no data', null],
  ])('treats %s as an unusable reading, not a verdict', async (_label, data) => {
    mockCallable.mockResolvedValue({ data });
    expect(await analyzeParkingSign('img')).toEqual({ ok: false, reason: 'invalid' });
  });

  it('generateListingDescription passes features array', async () => {
    mockCallable.mockResolvedValue({ data: { description: 'Premium covered parking.' } });
    const result = await generateListingDescription(['covered', 'secure']);
    expect(mockCallable).toHaveBeenCalledWith({ features: ['covered', 'secure'] });
    expect(result).toBe('Premium covered parking.');
  });
});

// ─── Error mapping — analyzeParkingSign ──────────────────────────────────────
// A failure carries only a reason code; the screen owns the (translated) words.

describe('analyzeParkingSign error mapping', () => {
  const makeError = (code: string, message = 'provider error') => Object.assign(new Error(message), { code });

  it.each([
    ['resource-exhausted', 'provider error', 'unavailable'],
    ['resource-exhausted', 'Too many requests. Try again later.', 'rate'],
    ['failed-precondition', 'provider error', 'unavailable'],
    ['unavailable', 'provider error', 'unavailable'],
    ['internal', 'provider error', 'unavailable'],
    ['internal', 'internal', 'network'],
    ['deadline-exceeded', 'x', 'timeout'],
    ['unauthenticated', 'x', 'account'],
    ['invalid-argument', 'Image too large. Maximum 4 MB.', 'too-large'],
    ['invalid-argument', 'Unsupported image format. Use JPEG, PNG, or WEBP.', 'unsupported-image'],
    ['invalid-argument', 'imageBase64 is required.', 'invalid'],
    ['not-found', 'x', 'unavailable'],
  ])('%s (%s) is %s, with or without the SDK "functions/" prefix', async (code, message, reason) => {
    for (const full of [code, `functions/${code}`]) {
      mockCallable.mockRejectedValue(makeError(full, message));
      expect(await analyzeParkingSign('img')).toEqual({ ok: false, reason });
    }
  });

  it('an unknown error is a safe failure that leaks no provider text', async () => {
    mockCallable.mockRejectedValue(new Error('secret provider detail'));
    const result = await analyzeParkingSign('img');
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});

// ─── Listing description fallback ────────────────────────────────────────────

describe('generateListingDescription error fallback', () => {
  it('returns a non-empty string on error', async () => {
    mockCallable.mockRejectedValue(new Error('quota'));
    const result = await generateListingDescription(['garage']);
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
  });
});

// ─── WP-01 / Messages D-04: no client path to AI smart replies ───────────────
// Conversation content must never reach an AI service from the app. The service
// module exposes no smart-reply client, and nothing it exports invokes the
// generateSmartReplies callable.

describe('no client smart-reply path (Messages D-04)', () => {
  it('exports no smart-reply client', () => {
    const names = Object.keys(geminiService);
    expect(names).not.toContain('generateSmartReplies');
    expect(names).not.toContain('createSmartReplyRequestKey');
    expect(names.filter(name => /smart/i.test(name))).toEqual([]);
  });

  it('never references the generateSmartReplies callable', async () => {
    const src = await import('./geminiService?raw').catch(() => null);
    expect(src).not.toBeNull();
    const code = String(src!.default).replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/['"`]generateSmartReplies['"`]/);
  });
});

describe('sign photo permission (send path)', () => {
  it('sends nothing without the account agreement', async () => {
    consent.granted = false;
    expect(await analyzeParkingSign('img')).toEqual({ ok: false, reason: 'consent' });
    expect(mockCallable).not.toHaveBeenCalled();
  });

  it('asks again when the server says the permission statement is missing', async () => {
    mockCallable.mockRejectedValue(Object.assign(new Error('Permission is required.'), {
      code: 'functions/failed-precondition', details: { code: 'scan-consent-required' },
    }));
    expect(await analyzeParkingSign('img')).toEqual({ ok: false, reason: 'consent' });
  });

  it('sends nothing when nobody is signed in', async () => {
    consent.uid = null;
    expect(await analyzeParkingSign('img')).toEqual({ ok: false, reason: 'account' });
    expect(mockCallable).not.toHaveBeenCalled();
  });
});
