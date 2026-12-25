import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ClaimBar } from './ClaimBar';
import { myClaimFrom, withoutUnverifiedClaim, type MyClaimState } from './useMyClaim';

const at = (ms: number) => ({ toMillis: () => ms });
const now = Date.now();
const entry = (data: Record<string, unknown>) => ({ id: 'spot-1', data: () => data });
const held = { status: 'interested', interestedUserId: 'me', finderId: 'them', claimState: 'heading', address: '1 Example St',
  claimStartedAt: at(now - 60_000), interestExpiresAt: at(now + 9 * 60_000), lat: 1, lng: 2 };

const state = (over: Partial<MyClaimState> = {}): MyClaimState => ({
  claim: myClaimFrom([entry(held)], 'me'), checking: false, failed: false, returned: null,
  markOpened: vi.fn(), markMaps: vi.fn(), ...over,
});
const html = (s: MyClaimState) => renderToStaticMarkup(<ClaimBar state={s} onOpen={vi.fn()} />);

describe('persistent claim bar', () => {
  it('counts only a claim this driver holds and has not yet arrived at', () => {
    expect(myClaimFrom([entry(held)], 'me')?.spotId).toBe('spot-1');
    expect(myClaimFrom([entry(held)], 'someone-else')).toBeNull();
    expect(myClaimFrom([entry({ ...held, finderId: 'me' })], 'me')).toBeNull();
    expect(myClaimFrom([entry({ ...held, claimState: 'arrived_pending_outcome' })], 'me')).toBeNull();
    expect(myClaimFrom([entry({ ...held, status: 'occupied' })], 'me')).toBeNull();
  });

  it('says nothing without a claim', () => {
    expect(html(state({ claim: null }))).toBe('');
  });

  it('shows no timer and no Open while a restored claim is still being checked', () => {
    const markup = html(state({ checking: true }));
    expect(markup).toContain('Checking your claim…');
    expect(markup).not.toContain('<button');
    expect(markup).not.toContain('left');
  });

  it('gives a restored claim no pin until the server answers', () => {
    const pins = [{ id: 'spot-1' }, { id: 'spot-2' }];
    expect(withoutUnverifiedClaim(pins, state({ checking: true }))).toEqual([{ id: 'spot-2' }]);
    expect(withoutUnverifiedClaim(pins, state())).toBe(pins);
    expect(withoutUnverifiedClaim(pins, undefined)).toBe(pins);
  });

  it('says how the driver got back to it', () => {
    expect(html(state())).toContain('On your way · ');
    expect(html(state({ returned: 'restored' }))).toContain('Still held · ');
    expect(html(state({ returned: 'restored' }))).toContain('Resume');
    expect(html(state({ returned: 'maps' }))).toContain('Back from Maps · ');
  });

  it('never shows time remaining after the claim has run out', () => {
    const claim = { ...myClaimFrom([entry(held)], 'me')!, endsMs: now - 1 };
    expect(html(state({ claim }))).toContain('Time is up. Checking…');
  });
});
