import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { matchMedia: () => ({ matches: true }) } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
});
vi.mock('../hooks/useFocusOnMount', () => ({ useFocusOnMount: vi.fn() }));
vi.mock('../components/AccessibleModal', () => ({ AccessibleModal: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../components/SignupProgress', () => ({ SignupProgress: () => null }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({
  doc: vi.fn(() => 'userRef'),
  updateDoc: vi.fn(),
  deleteField: vi.fn(() => 'DELETE'),
}));

import { updateDoc } from 'firebase/firestore';
import { EditVehicleView } from './EditVehicleView';

const textOf = (n: any): string => typeof n === 'string' ? n : (Array.isArray(n) ? n : n?.children ?? []).map(textOf).join('');
const label = (node: any): string => node.children.map((c: any) => (typeof c === 'string' ? c : label(c))).join('');
const buttons = (r: TestRenderer.ReactTestRenderer, text: string) => r.root.findAllByType('button').filter(b => label(b).includes(text));
/** The confirm dialog is rendered above the page, so its button comes first. */
const press = async (r: TestRenderer.ReactTestRenderer, text: string, pick: 'first' | 'last' = 'last') => {
  const found = buttons(r, text);
  expect(found.length, text).toBeGreaterThan(0);
  await act(async () => { found[pick === 'first' ? 0 : found.length - 1].props.onClick(); });
};
const user = { id: 'me', vehicleType: 'Sedan', vehicleBrand: 'Honda', vehicleColor: 'Blue' };

function render(props: Record<string, unknown> = {}) {
  const onBack = vi.fn();
  let r!: TestRenderer.ReactTestRenderer;
  act(() => { r = TestRenderer.create(<EditVehicleView user={user} onBack={onBack} {...props} />); });
  return { r, onBack };
}

beforeEach(() => { vi.mocked(updateDoc).mockReset().mockResolvedValue(undefined as never); });
afterEach(() => { vi.useRealTimers(); });

describe('EditVehicleView saving', () => {
  it('writes nothing until the driver saves, then writes once', async () => {
    const { r } = render();
    await press(r, 'Next');
    await press(r, 'Next');
    expect(updateDoc).not.toHaveBeenCalled();
    await act(async () => { r.root.findAllByProps({ 'aria-label': 'Red' })[0].props.onClick(); });
    await press(r, 'Save vehicle');
    expect(updateDoc).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateDoc).mock.calls[0][1]).toEqual({ vehicleColor: 'Red' });
    expect(textOf(r.toJSON())).toContain('Vehicle saved!');
  });

  it('says so when the write fails, and keeps the choices', async () => {
    vi.mocked(updateDoc).mockRejectedValue(new Error('unavailable'));
    const { r } = render();
    await press(r, 'Next');
    await press(r, 'Next');
    await act(async () => { r.root.findAllByProps({ 'aria-label': 'Red' })[0].props.onClick(); });
    await press(r, 'Save vehicle');
    expect(textOf(r.toJSON())).toContain('Your vehicle wasn’t saved');
    expect(textOf(r.toJSON())).not.toContain('Vehicle saved!');
  });

  it('does not wait forever when the phone is offline', async () => {
    vi.useFakeTimers();
    vi.mocked(updateDoc).mockReturnValue(new Promise(() => {}) as never);
    const { r } = render();
    await press(r, 'Remove vehicle');
    await press(r, 'Remove vehicle', 'first');
    await act(async () => { await vi.advanceTimersByTimeAsync(8_000); });
    expect(textOf(r.toJSON())).toContain('Your vehicle wasn’t saved');
  });

  it('asks before removing, and removes the fields', async () => {
    const { r } = render();
    await press(r, 'Remove vehicle');
    expect(updateDoc).not.toHaveBeenCalled();
    expect(textOf(r.toJSON())).toContain('Remove your vehicle?');
    await press(r, 'Remove vehicle', 'first');
    expect(vi.mocked(updateDoc).mock.calls[0][1]).toEqual({ vehicleType: 'DELETE', vehicleBrand: 'DELETE', vehicleColor: 'DELETE' });
  });

  it('offers "Skip for now" only during sign-up', () => {
    expect(buttons(render().r, 'Skip for now')).toHaveLength(0);
    expect(textOf(render({ isOnboarding: true, onSkip: vi.fn() }).r.toJSON())).toContain('Skip for now');
  });
});
