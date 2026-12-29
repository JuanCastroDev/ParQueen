import { describe, expect, it } from 'vitest';
import { createRequire } from 'module';

const { stripNYCODNoise, parseNYCOpenDataSign } = createRequire(import.meta.url)('./nycOpenDataNormalizer');

// The same function as it was before its patterns were made linear.
const ARROWS = new RegExp(['<-+>', '-+>', '<-+'].join('|'), 'g'); // double, right, left
const NOISE = [/\(SANITATION BROOM SYMBOL\)/gi, /\(MOON\s*&\s*STARS\s*\(SYMBOLS\)\)/gi, /MOON\s*&\s*STARS\s*\(SYMBOLS\)/gi, /W\/\s*\(MOON\/STARS SYMBOLS\)/gi,
  /\(SUPERSEDES[^)]*\)/gi, /\(SUPERSEDED BY[^)]*\)/gi, /\(DON'?T LITTER\)/gi, /\(SINGLE ARROW\)/gi, /W\/\s*SINGLE ARROW/gi];
function before(text) {
  const provenance = { arrows: [], notes: [] }; let out = String(text || '');
  const arrows = out.match(ARROWS);
  if (arrows) provenance.arrows = arrows.map(a => a.trim());
  if (/W\/\s*SINGLE ARROW/i.test(out)) provenance.arrows.push('W/SINGLE ARROW');
  for (const re of NOISE) { const hits = out.match(re); if (hits) provenance.notes.push(...hits.map(h => h.trim())); out = out.replace(re, ' '); }
  out = out.replace(ARROWS, ' ');
  const leftovers = out.match(/\([^)]*\)/g);
  if (leftovers) provenance.notes.push(...leftovers.map(h => h.trim()));
  out = out.replace(/\([^)]*\)/g, ' ');
  return { text: out.replace(/\s+/g, ' ').trim(), provenance, unknownParens: !!leftovers };
}

const PIECES = ['<', '-', '--', '>', '(', ')', ' ', '\n', '<->', '-->', '<--', '--!>', 'W/', 'SINGLE ARROW', "(DON'T LITTER)", '(SUPERSEDES', '(SUPERSEDED BY SP-1', 'SP-369C)',
  '(SANITATION BROOM SYMBOL)', 'MOON & STARS', '(SYMBOLS)', '(MOON & STARS (SYMBOLS))', '(MOON/STARS SYMBOLS)', '(SINGLE ARROW)', 'NO PARKING', 'MONDAY', 'THRU', 'FRIDAY', '8:30AM-10AM', '9:30-11AM'];
let seed = 20261229;
const next = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };

describe('NYC sign text clean-up in linear time', () => {
  it('gives exactly the earlier result on 50,000 invented signs', () => {
    for (let i = 0; i < 50000; i++) {
      const sign = Array.from({ length: 1 + next(14) }, () => PIECES[next(PIECES.length)]).join(next(2) ? ' ' : '');
      const now = stripNYCODNoise(sign); const then = before(sign);
      if (JSON.stringify(now) !== JSON.stringify(then)) expect({ sign, result: now }).toEqual({ sign, result: then });
    }
  });

  it.each([['dashes', '-'], ['open brackets', '('], ['open notes', '(SUPERSEDES'], ['arrow starts', '<'], ['closed brackets', '()']])('neither slows down nor fails on a long run of %s', (_name, piece) => {
    const sign = `NO PARKING MONDAY 8AM-9AM ${piece.repeat(200000)}`;
    const started = performance.now();
    parseNYCOpenDataSign(sign, {});
    // The earlier patterns needed over 20 seconds for the first two.
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
