import { describe, expect, it } from 'vitest';
import { mapsChoices } from './maps';

describe('external directions', () => {
  it('never offers Apple Maps on Android, and gives Android a system chooser', () => {
    const choices = mapsChoices('android', 'Mozilla/5.0 (Linux; Android 14)', 40.7, -73.9);
    expect(choices.map(c => c.id)).toEqual(['google', 'other']);
    expect(choices.some(c => c.url.includes('apple'))).toBe(false);
    expect(choices[1].url).toBe('geo:40.7,-73.9?q=40.7,-73.9');
  });

  it('asks for driving directions to the claimed spot', () => {
    for (const platform of ['ios', 'android', 'web'] as const) {
      const [first] = mapsChoices(platform, 'iPhone', 40.7, -73.9);
      expect(first.url).toContain('40.7,-73.9');
      expect(first.url).toMatch(/dirflg=d|travelmode=driving/);
    }
  });

  it('offers only what an iPhone certainly has', () => {
    expect(mapsChoices('ios', 'iPhone', 1, 2).map(c => c.id)).toEqual(['apple']);
    expect(mapsChoices('web', 'Windows NT', 1, 2).map(c => c.id)).toEqual(['google']);
  });
});
