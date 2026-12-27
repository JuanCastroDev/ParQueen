// F-07 / Messages §3: a block keeps the claim and takes away the other driver's details.
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { setLang, t } from '../../i18n';
import { withoutHiddenFinder } from './finder/useMyClaim';
import { OwnPingSheet } from './ping/OwnPingSheet';

vi.hoisted(() => {
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
});
vi.mock('../../firebase', () => ({ db: null }));

const textOf = (node: any): string => (typeof node === 'string' ? node : (node.children ?? []).map(textOf).join(' '));

describe('blocked pair with a live claim', () => {
  it('the claim bar drops the blocked sharer’s name and keeps the rest', () => {
    const claim = { spotId: 's', finderId: 'sharer', finderName: 'Alex', address: '1 Main St' } as any;
    expect(withoutHiddenFinder(claim, ['sharer'])).toMatchObject({ finderName: null, address: '1 Main St' });
    expect(withoutHiddenFinder(claim, ['someone'])).toBe(claim);
  });

  it('the sharer can still cancel, with no name, vehicle, ETA or Message', () => {
    setLang('en');
    const ping = {
      id: 'p', finderId: 'me', status: 'interested', interestedUserId: 'them', interestedUserName: 'Jordan',
      interestedUserVehicleColor: 'Red', etaMinutes: 4, reportedAt: 0, expiresAt: Date.now() + 60_000,
    };
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(<OwnPingSheet ping={ping} restricted address="1 Main St" nowMs={Date.now()} disabled={false}
        cancelingClaim={false} error={null} stop={{ open: false, busy: false, error: null, onKeep() {}, onConfirm() {}, onRequest() {} } as any}
        onEdit={() => {}} onMessage={() => {}} onCancelHandoff={() => {}} />);
    });
    const text = textOf(renderer.root);
    for (const hidden of ['Jordan', 'Red', `4 ${t('claim_flow.min_away')}`, t('claim_flow.message')]) expect(text).not.toContain(hidden);
    expect(text).toContain(t('scheduled_claim.owner_cancel'));
    expect(text).toContain(t('messages.restricted_claim'));
  });
});
