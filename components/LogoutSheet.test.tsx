import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const map = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)); },
      removeItem: (k: string) => { map.delete(k); },
    },
  });
});
vi.mock('./AccessibleModal', () => ({ AccessibleModal: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({
  collection: vi.fn(), limit: vi.fn(), orderBy: vi.fn(), query: vi.fn(), where: vi.fn(), getDocs: vi.fn(),
}));
vi.mock('../utils/scannerReminders', () => ({ listScannerReminders: vi.fn(() => []) }));

import { getDocs } from 'firebase/firestore';
import { listScannerReminders } from '../utils/scannerReminders';
import { LogoutSheet } from './LogoutSheet';
import { setLang } from '../i18n';

const textOf = (n: any): string => typeof n === 'string' ? n : (Array.isArray(n) ? n : n?.children ?? []).map(textOf).join('');
const spots = (...list: Array<Record<string, unknown>>) => ({ docs: list.map((data, i) => ({ id: `s${i}`, data: () => data })) });
const button = (r: TestRenderer.ReactTestRenderer, label: string) =>
  r.root.findAllByType('button').find(b => textOf(b.children.map(c => (typeof c === 'string' ? c : ''))).includes(label))!;

async function render(props: Partial<React.ComponentProps<typeof LogoutSheet>> = {}) {
  const all = { userId: 'me', claim: null, onCancel: vi.fn(), onReturnToHandoff: vi.fn(), onConfirm: vi.fn(async () => {}), ...props };
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => { r = TestRenderer.create(<LogoutSheet {...all} />); });
  return { r, ...all };
}

beforeEach(() => {
  setLang('en');
  vi.mocked(getDocs).mockReset().mockResolvedValue(spots() as never);
  vi.mocked(listScannerReminders).mockReset().mockReturnValue([]);
});
afterEach(() => setLang('en'));

describe('LogoutSheet', () => {
  it('asks first: nothing is logged out until the driver confirms', async () => {
    const { r, onConfirm, onCancel } = await render();
    expect(textOf(r.toJSON())).toContain('Log out of ParQueen?');
    expect(textOf(r.toJSON())).not.toContain('Sign Scanner');
    await act(async () => { button(r, 'Stay logged in').props.onClick(); });
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    await act(async () => { button(r, 'Log out').props.onClick(); });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('lists the Sign Scanner reminders that will not alert', async () => {
    vi.mocked(listScannerReminders).mockReturnValue([{ at: Date.UTC(2027, 0, 4, 13, 0) } as never]);
    const { r } = await render();
    expect(textOf(r.toJSON())).toContain('will be removed from this phone and won’t alert');
    expect(textOf(r.toJSON())).toContain('8:00');
  });

  it('warns about a live claim and offers the way back to it', async () => {
    const { r, onReturnToHandoff } = await render({ claim: { spotId: 'spot-9', finderName: 'Dana' } as never });
    expect(textOf(r.toJSON())).toContain('You’re on your way to Dana’s spot');
    await act(async () => { button(r, 'Return to my handoff').props.onClick(); });
    expect(onReturnToHandoff).toHaveBeenCalledWith('spot-9');
    expect(textOf(r.toJSON())).toContain('Log out anyway');
  });

  it('warns a sharer whose spot someone is heading to', async () => {
    vi.mocked(getDocs).mockResolvedValue(spots({ status: 'interested', interestedUserId: 'u2', interestedUserName: 'Sam' }) as never);
    const { r } = await render();
    expect(textOf(r.toJSON())).toContain('Sam is on the way to your spot');
  });

  it('stays open and says so when logging out fails, in Spanish too', async () => {
    setLang('es');
    const { r } = await render({ onConfirm: vi.fn(async () => { throw new Error('offline'); }) });
    await act(async () => { button(r, 'Cerrar sesión').props.onClick(); });
    expect(textOf(r.toJSON())).toContain('Sigues con la sesión iniciada');
    expect(button(r, 'Reintentar')).toBeTruthy();
  });
});
