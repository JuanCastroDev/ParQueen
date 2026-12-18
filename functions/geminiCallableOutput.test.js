import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: 'demo', storageBucket: 'demo.appspot.com' });
process.env.GCLOUD_PROJECT = 'demo';
const {
  _parseListingDescription,
  _listingDescriptionConfig,
  _signAnalysisConfig,
} = require('./index.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX_SRC = readFileSync(resolve(HERE, 'index.js'), 'utf-8');

const sliceFn = (name) => {
  const start = INDEX_SRC.indexOf(`exports.${name} = onCall`);
  const end = INDEX_SRC.indexOf('\nexports.', start + 10);
  return INDEX_SRC.slice(start, end === -1 ? undefined : end);
};

describe('_parseListingDescription', () => {
  const ok = (d) => JSON.stringify({ description: d });

  it('returns a complete description', () => {
    expect(_parseListingDescription(ok('Secure covered parking steps from the subway.')))
      .toBe('Secure covered parking steps from the subway.');
  });

  it('trims whitespace', () => {
    expect(_parseListingDescription(ok('  Premium spot.  '))).toBe('Premium spot.');
  });

  it('bounds an overlong description', () => {
    const r = _parseListingDescription(ok('x'.repeat(2000)));
    expect(r).toHaveLength(_listingDescriptionConfig.maxDescriptionLength);
  });

  it('rejects empty and whitespace-only descriptions', () => {
    expect(_parseListingDescription(ok(''))).toBeNull();
    expect(_parseListingDescription(ok('    '))).toBeNull();
  });

  it('rejects empty, malformed, blocked and wrong-shaped responses', () => {
    for (const t of ['', '   ', 'not json', '{"description":', undefined, null, 42]) {
      expect(_parseListingDescription(t)).toBeNull();
    }
    expect(_parseListingDescription('{"description":123}')).toBeNull();
    expect(_parseListingDescription('{"text":"hello"}')).toBeNull();
  });

  it('rejects a truncated object', () => {
    expect(_parseListingDescription('{"description":"Secure the ultimate pre')).toBeNull();
  });
});

describe('callable wiring — truncation, fallback and contracts', () => {
  const smart = sliceFn('generateSmartReplies');
  const listing = sliceFn('generateListingDescription');

  it('rejects a MAX_TOKENS finish outright in the listing callable', () => {
    expect(listing).toContain('finishReason === "MAX_TOKENS"');
  });

  it('smart replies (retired, WP-01b) always answer an empty array, never a suggestion', () => {
    expect(smart).toContain('return { replies: [] };');
    expect(smart).not.toContain('.split(",")');
  });

  it('listing description falls back to the safe canned string', () => {
    expect(listing).toContain('parsed ?? LISTING_DESCRIPTION_FALLBACK');
    expect(_listingDescriptionConfig.fallback).toBe('A great parking spot in the heart of the city.');
  });

  it('preserves the existing client contracts', () => {
    expect(smart).toMatch(/return \{ replies: \[\] \}/);
    expect(listing).toMatch(/return \{ description: /);
  });

  it('sends the intended schema, mime type and thinking budget', () => {
    expect(listing).toContain('responseSchema: LISTING_DESCRIPTION_SCHEMA');
    expect(listing).toContain('thinkingConfig: { thinkingBudget: LISTING_DESCRIPTION_THINKING_BUDGET }');
  });

  it('uses the measured token caps, with thinking disabled', () => {
    // Complete answers measured 43 and 45 output tokens with thinking off.
    expect(_listingDescriptionConfig.thinkingBudget).toBe(0);
    expect(_listingDescriptionConfig.maxOutputTokens).toBe(256);
  });

  it('describes exactly the client shape in each schema', () => {
    expect(Object.keys(_listingDescriptionConfig.schema.properties)).toEqual(['description']);
  });
});

describe('failure logging leaks nothing', () => {
  it('records shape and budget only — never message text, prompt or key', () => {
    const start = INDEX_SRC.indexOf('function _logGeminiShortfall');
    const body = INDEX_SRC.slice(start, INDEX_SRC.indexOf('\n}', start));
    expect(body).toContain('finish:');
    expect(body).toContain('thoughtTokens:');
    expect(body).toContain('category:');
    // Only the length of the text is recorded, never the text itself.
    expect(body).toContain('response.text.length');
    expect(body).not.toMatch(/\$\{response\?\.text\}/);
    for (const forbidden of ['safeMessage', 'safeContext', 'lastMessage', 'features', 'geminiApiKey']) {
      expect(body).not.toContain(forbidden);
    }
  });

  it('neither callable logs the conversation or the feature list', () => {
    for (const src of [sliceFn('generateSmartReplies'), sliceFn('generateListingDescription')]) {
      const logs = src.split('\n').filter(l => /console\.(log|error|warn)/.test(l)).join('\n');
      expect(logs).not.toContain('safeMessage');
      expect(logs).not.toContain('safeContext');
      expect(logs).not.toContain('features');
    }
  });
});

describe('analyzeSign is untouched by this change', () => {
  it('keeps the PR #139 configuration exactly', () => {
    expect(_signAnalysisConfig.maxOutputTokens).toBe(512);
    expect(_signAnalysisConfig.thinkingBudget).toBe(0);
    expect(Object.keys(_signAnalysisConfig.schema.properties).sort()).toEqual(
      ['actionableAdvice', 'explanation', 'restrictionEndsAt', 'restrictionStartsAt', 'status']
    );
    expect(_signAnalysisConfig.schema.properties.status.enum).toEqual(['YES', 'NO', 'CONDITIONAL']);
  });

  it('still sends its own schema and budget', () => {
    const sign = sliceFn('analyzeSign');
    expect(sign).toContain('responseSchema: SIGN_ANALYSIS_SCHEMA');
    expect(sign).toContain('maxOutputTokens: SIGN_ANALYSIS_MAX_OUTPUT_TOKENS');
    expect(sign).toContain('thinkingConfig: { thinkingBudget: SIGN_ANALYSIS_THINKING_BUDGET }');
  });
});

describe('no cross-callable configuration leakage', () => {
  it('each callable references only its own schema and budget', () => {
    const pairs = [
      ['analyzeSign', 'SIGN_ANALYSIS', ['SMART_REPLIES', 'LISTING_DESCRIPTION']],
      ['generateListingDescription', 'LISTING_DESCRIPTION', ['SIGN_ANALYSIS', 'SMART_REPLIES']],
    ];
    for (const [fn, own, foreign] of pairs) {
      const src = sliceFn(fn);
      expect(src).toContain(own + '_SCHEMA');
      for (const other of foreign) expect(src).not.toContain(other + '_SCHEMA');
    }
    expect(sliceFn('generateSmartReplies')).not.toMatch(/_SCHEMA/);
  });

  it('the two remaining AI callables share the one model constant and the one secret', () => {
    expect(INDEX_SRC).toContain('const GEMINI_MODEL = "gemini-3.5-flash";');
    for (const fn of ['analyzeSign', 'generateListingDescription']) {
      expect(sliceFn(fn)).toContain('secrets: [geminiApiKey]');
    }
    expect(sliceFn('generateSmartReplies')).not.toMatch(/secrets:|geminiApiKey/);
    expect(INDEX_SRC).toContain('defineSecret("GEMINI_API_KEY")');
  });

  it('keeps the existing rate limit on the listing callable', () => {
    expect(sliceFn('generateListingDescription')).toMatch(/checkRateLimit\([^)]*'generateListingDescription'[^)]*limit: 20/s);
  });
});

describe('generateSmartReplies is retired without breaking older clients (WP-01b)', () => {
  const smart = sliceFn('generateSmartReplies');

  it('never reaches Gemini or any other model, and holds no Gemini secret', () => {
    for (const forbidden of ['GoogleGenAI', 'generateContent', 'geminiApiKey', 'GEMINI_MODEL', 'smartRepliesResponse', 'fetch(', 'https.request', 'ImageAnnotatorClient']) {
      expect(smart).not.toContain(forbidden);
    }
    expect(smart).not.toMatch(/secrets:/);
  });

  it('never reads, logs or stores the request', () => {
    expect(smart).not.toMatch(/request\.data|lastMessage|context\b/);
    expect(smart).not.toMatch(/console\.|logger\./);
    expect(smart).not.toMatch(/checkRateLimit|\.set\(|\.add\(|\.update\(|runTransaction|collection\(|\.doc\(/);
  });

  it('leaves no smart-reply parser, schema, config export or provider hook behind', () => {
    const mod = require('./index.js');
    expect(mod._parseSmartReplies).toBeUndefined();
    expect(mod._smartRepliesConfig).toBeUndefined();
    expect(INDEX_SRC).not.toMatch(/SMART_REPL|_parseSmartReplies|smartRepliesResponse|MAX_REPLY_LENGTH/);
  });

  it('keeps sign-in and product access, and returns exactly the empty suggestions shape', () => {
    expect(smart).toContain('if (!request.auth) throw new HttpsError("unauthenticated", "Must be signed in.");');
    expect(smart).toContain('await assertProductAccess(request.auth.uid);');
    expect(smart.match(/return /g)).toHaveLength(1);
    expect(smart).toContain('return { replies: [] };');
    expect(smart).not.toMatch(/throw new HttpsError\((?!"unauthenticated")/);
  });

  it('keeps its runtime identity and App Check posture (older clients have no App Check token)', () => {
    expect(smart).toMatch(/serviceAccount:\s*'parqueen-ai@parkqueen-46475363-ccf36\.iam\.gserviceaccount\.com'/);
    expect(smart).toMatch(/enforceAppCheck:\s*false/);
  });
});
