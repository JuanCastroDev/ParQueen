import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: {
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => values.set(key, value),
            removeItem: (key: string) => values.delete(key),
        },
    });
    const target = { addEventListener: () => {}, removeEventListener: () => {} };
    Object.defineProperty(globalThis, 'window', { configurable: true, value: target });
});

import { setLang, t } from '../../../i18n';
import { AvailableDetails, ClaimEnded, ReservedSpot } from './DriverSheets';

const NOW = Date.parse('2026-08-03T16:00:00.000Z');
const at = (ms: number) => ({ toMillis: () => ms });
const spot = {
    id: 's', lat: 40.82, lng: -73.91, title: 'Elm St', finderId: 'f', finderName: 'Priya',
    reportedAt: at(NOW + 30 * 60_000), expiresAt: at(NOW + 60 * 60_000),
    claimAutoReleaseAt: at(NOW + 40 * 60_000),
};

function render(node: React.ReactElement) {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(node); });
    return renderer;
}
const text = (renderer: TestRenderer.ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const button = (renderer: TestRenderer.ReactTestRenderer, label: string) => renderer.root.findAll(
    (node) => node.type === 'button' && node.props.children === label,
)[0];

describe('driver sheets', () => {
    beforeAll(() => setLang('en'));

    it('offers no claim button when the spot is too far to claim', () => {
        const renderer = render(
            <AvailableDetails
                spot={{ ...spot, reportedAt: at(NOW - 60_000) }} userLocation={null} nowMs={NOW}
                claiming={false} disabled={false} estDriveMinutes={20} maxEtaMinutes={7} error={null}
                onClaim={vi.fn()} onMessageUser={vi.fn()}
            />,
        );
        expect(text(renderer)).toContain(t('finder.too_far_title'));
        expect(button(renderer, t('finder.claim'))).toBeUndefined();
        act(() => renderer.unmount());
    });

    it('cancels a reservation only after confirmation, and keeping it cancels nothing', () => {
        const onCancel = vi.fn();
        const renderer = render(
            <ReservedSpot
                spot={spot} userLocation={null} disabled={false} canceling={false} claiming={false}
                error={null} onMessageUser={vi.fn()} onCancel={onCancel}
            />,
        );
        act(() => { button(renderer, t('finder.cancel_claim')).props.onClick(); });
        act(() => { button(renderer, t('finder.cancel_sched_keep')).props.onClick(); });
        expect(onCancel).not.toHaveBeenCalled();
        act(() => { button(renderer, t('finder.cancel_claim')).props.onClick(); });
        act(() => { button(renderer, t('finder.cancel_claim')).props.onClick(); });
        expect(onCancel).toHaveBeenCalledWith('Changed my mind');
        act(() => renderer.unmount());
    });

    it('says who ended the claim and dismisses on Done', () => {
        const onDone = vi.fn();
        const renderer = render(<ClaimEnded ended={{ kind: 'owner', address: 'Elm St', name: 'Priya' }} onDone={onDone} />);
        expect(text(renderer)).toContain('Priya cancelled this Ping');
        expect(text(renderer)).toContain('Elm St');
        act(() => { button(renderer, t('finder.done')).props.onClick(); });
        expect(onDone).toHaveBeenCalledTimes(1);
        act(() => renderer.unmount());
    });
});
