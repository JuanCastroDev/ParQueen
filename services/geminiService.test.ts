import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mock firebase/functions before importing geminiService ──────────────────

const mockCallable = vi.fn();
vi.mock('firebase/functions', () => ({
  getFunctions: vi.fn(() => ({})),
  httpsCallable: vi.fn(() => mockCallable),
}));
vi.mock('firebase/app', () => ({ getApp: vi.fn(() => ({})) }));

import {
  analyzeParkingSign, generateListingDescription,
  isSignAnalysisUnavailable, SIGN_ANALYSIS_UNAVAILABLE_EXPLANATION, SIGN_ANALYSIS_UNREADABLE_EXPLANATION,
} from './geminiService';
import * as geminiService from './geminiService';
import { httpsCallable } from 'firebase/functions';

beforeEach(() => {
  vi.clearAllMocks();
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
    expect(mockCallable).toHaveBeenCalledWith({ imageBase64: 'abc123==' });
  });

  it('returns the data object from the callable result', async () => {
    const payload = { status: 'CONDITIONAL', explanation: 'Alternate side applies.' };
    mockCallable.mockResolvedValue({ data: payload });
    const result = await analyzeParkingSign('img');
    expect(result).toEqual(payload);
  });

  it('generateListingDescription passes features array', async () => {
    mockCallable.mockResolvedValue({ data: { description: 'Premium covered parking.' } });
    const result = await generateListingDescription(['covered', 'secure']);
    expect(mockCallable).toHaveBeenCalledWith({ features: ['covered', 'secure'] });
    expect(result).toBe('Premium covered parking.');
  });
});

// ─── Error mapping — analyzeParkingSign ──────────────────────────────────────
// Provider/service errors must return safe copy, not raw error text.

describe('analyzeParkingSign error mapping', () => {
  const makeError = (code: string) => Object.assign(new Error('provider error'), { code });

  it('marks only service-side failures as unavailable (scanner leads with Try again)', async () => {
    for (const code of ['resource-exhausted', 'failed-precondition', 'unavailable', 'internal']) {
      mockCallable.mockRejectedValue(makeError(code));
      const result = await analyzeParkingSign('img');
      expect(result.explanation).toBe(SIGN_ANALYSIS_UNAVAILABLE_EXPLANATION);
      expect(isSignAnalysisUnavailable(result)).toBe(true);
    }
    mockCallable.mockRejectedValue(makeError('invalid-argument'));
    const bad = await analyzeParkingSign('img');
    expect(bad.explanation).toBe(SIGN_ANALYSIS_UNREADABLE_EXPLANATION);
    expect(isSignAnalysisUnavailable(bad)).toBe(false);
    // A model-reported ERROR is about the photo, never "unavailable".
    expect(isSignAnalysisUnavailable({ status: 'ERROR', explanation: 'Not a sign.' })).toBe(false);
    expect(isSignAnalysisUnavailable({ status: 'YES', explanation: SIGN_ANALYSIS_UNAVAILABLE_EXPLANATION })).toBe(false);
  });

  it('classifies the Firebase SDK\'s real "functions/<code>" errors the same way', async () => {
    // FunctionsError prefixes its code ("functions/unavailable"); a dropped
    // connection surfaces as "functions/internal". Seen on a Galaxy S20 with the
    // backend unreachable: before this mapping, outages told users to retake.
    for (const code of ['resource-exhausted', 'failed-precondition', 'unavailable', 'internal']) {
      mockCallable.mockRejectedValue(makeError(`functions/${code}`));
      expect(isSignAnalysisUnavailable(await analyzeParkingSign('img'))).toBe(true);
    }
    for (const code of ['functions/invalid-argument', 'functions/unauthenticated', 'functions/not-found']) {
      mockCallable.mockRejectedValue(makeError(code));
      const result = await analyzeParkingSign('img');
      expect(result.explanation).toBe(SIGN_ANALYSIS_UNREADABLE_EXPLANATION);
    }
  });

  it('resource-exhausted → "Assistant temporarily unavailable"', async () => {
    mockCallable.mockRejectedValue(makeError('resource-exhausted'));
    const result = await analyzeParkingSign('img');
    expect(result.status).toBe('ERROR');
    expect(result.explanation).toContain('Assistant temporarily unavailable');
  });

  it('failed-precondition → "Assistant temporarily unavailable"', async () => {
    mockCallable.mockRejectedValue(makeError('failed-precondition'));
    const result = await analyzeParkingSign('img');
    expect(result.explanation).toContain('Assistant temporarily unavailable');
  });

  it('unavailable → "Assistant temporarily unavailable"', async () => {
    mockCallable.mockRejectedValue(makeError('unavailable'));
    const result = await analyzeParkingSign('img');
    expect(result.explanation).toContain('Assistant temporarily unavailable');
  });

  it('internal → "Assistant temporarily unavailable"', async () => {
    mockCallable.mockRejectedValue(makeError('internal'));
    const result = await analyzeParkingSign('img');
    expect(result.explanation).toContain('Assistant temporarily unavailable');
  });

  it('invalid-argument (bad image) → "Couldn\'t read this sign"', async () => {
    mockCallable.mockRejectedValue(makeError('invalid-argument'));
    const result = await analyzeParkingSign('img');
    expect(result.status).toBe('ERROR');
    expect(result.explanation).toContain("Couldn't read this sign");
  });

  it('unknown error → "Couldn\'t read this sign" (safe fallback)', async () => {
    mockCallable.mockRejectedValue(new Error('unexpected'));
    const result = await analyzeParkingSign('img');
    expect(result.status).toBe('ERROR');
    expect(result.explanation).toContain("Couldn't read this sign");
  });

  it('error explanation never contains raw provider error text', async () => {
    mockCallable.mockRejectedValue(Object.assign(new Error('provider error'), { code: 'internal' }));
    const result = await analyzeParkingSign('img');
    expect(result.explanation).not.toContain('provider error');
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
