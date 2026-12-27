import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ updateDoc: vi.fn(), getDoc: vi.fn(), doc: vi.fn(() => ({ path: 'preferences' })) }));

vi.hoisted(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
});

vi.mock('../services/cleaningSuspensions', () => ({ findCleaningSuspension: vi.fn() }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('../firebaseConfig', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({ doc: mocks.doc, updateDoc: mocks.updateDoc, getDoc: mocks.getDoc, serverTimestamp: () => 'now' }));

import { NotificationsSettingsView } from './NotificationsSettingsView';

const render = (runtime: React.ComponentProps<typeof NotificationsSettingsView>['notificationRuntime']) =>
  TestRenderer.create(
    <NotificationsSettingsView
      user={{ id: 'me', notificationsEnabled: true, notificationRadius: 2 }}
      onBack={vi.fn()}
      notificationRuntime={runtime}
      onEnableNotifications={vi.fn()}
      onRecheckNotifications={vi.fn()}
    />,
  );

describe('NotificationsSettingsView runtime truthfulness', () => {
  beforeEach(() => {
    mocks.updateDoc.mockReset().mockResolvedValue(undefined);
    mocks.doc.mockClear();
  });

  it('does not show a preference-only default state as enabled', () => {
    const renderer = render({ capability: 'supported', permission: 'default', registration: 'not_registered' });
    const toggle = renderer.root.findByProps({ 'aria-label': 'Notifications' });
    expect(toggle.props['aria-checked']).toBe(false);
    expect(renderer.root.findAllByProps({ 'data-notification-action': 'enable' })).toHaveLength(1);
  });

  it('shows enabled only after granted registration succeeds', () => {
    const renderer = render({ capability: 'supported', permission: 'granted', registration: 'registered' });
    const toggle = renderer.root.findByProps({ 'aria-label': 'Notifications' });
    expect(toggle.props['aria-checked']).toBe(true);
  });

  it('provides denied recovery through Recheck rather than another Enable prompt', () => {
    const renderer = render({ capability: 'supported', permission: 'denied', registration: 'not_registered' });
    expect(renderer.root.findAllByProps({ 'data-notification-action': 'recheck' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-notification-action': 'enable' })).toHaveLength(0);
  });

  it('turning a working registration off preserves the existing preference write', async () => {
    const renderer = render({ capability: 'supported', permission: 'granted', registration: 'registered' });
    const toggle = renderer.root.findByProps({ 'aria-label': 'Notifications' });
    await act(async () => { await toggle.props.onClick(); });
    expect(mocks.updateDoc).toHaveBeenCalledWith({ path: 'preferences' }, { notificationsEnabled: false });
  });

  it('saves the handoff and cleaning switches as their own account categories', async () => {
    const renderer = render({ capability: 'supported', permission: 'granted', registration: 'registered' });
    const toggle = (label: string) => renderer.root.findByProps({ 'aria-label': label });
    expect(toggle('Handoff updates').props['aria-checked']).toBe(true);
    await act(async () => { toggle('Handoff updates').props.onClick(); });
    expect(mocks.updateDoc).toHaveBeenLastCalledWith({ path: 'preferences' }, { 'pushCategories.handoffs': false });
    expect(toggle('Handoff updates').props['aria-checked']).toBe(false);
    mocks.updateDoc.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { toggle('Street cleaning reminders').props.onClick(); });
    expect(mocks.updateDoc).toHaveBeenLastCalledWith({ path: 'preferences' }, { 'pushCategories.cleaning': false });
    expect(toggle('Street cleaning reminders').props['aria-checked']).toBe(true);
  });

  it('reflects a successful re-enable when the authoritative preference updates', () => {
    const props = {
      onBack: vi.fn(),
      notificationRuntime: { capability: 'supported', permission: 'granted', registration: 'registered' } as const,
      onEnableNotifications: vi.fn(),
      onRecheckNotifications: vi.fn(),
    };
    const renderer = TestRenderer.create(
      <NotificationsSettingsView user={{ id: 'me', notificationsEnabled: false }} {...props} />,
    );
    expect(renderer.root.findByProps({ 'aria-label': 'Notifications' }).props['aria-checked']).toBe(false);

    act(() => renderer.update(
      <NotificationsSettingsView user={{ id: 'me', notificationsEnabled: true }} {...props} />,
    ));

    expect(renderer.root.findByProps({ 'aria-label': 'Notifications' }).props['aria-checked']).toBe(true);
  });
});

describe('NotificationsSettingsView account and phone state', () => {
  const view = (radius: number) => (
    <NotificationsSettingsView user={{ id: 'me', notificationsEnabled: true, notificationRadius: radius }} onBack={vi.fn()} />
  );

  beforeEach(() => {
    localStorage.clear();
    mocks.updateDoc.mockReset().mockResolvedValue(undefined);
    mocks.getDoc.mockReset();
  });

  it('follows a radius changed on another phone', () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => { renderer = TestRenderer.create(view(1)); });
    act(() => { renderer.update(view(5)); });
    const chosen = renderer.root.findAll(n => n.type === 'button' && n.props['aria-pressed'] === true);
    expect(chosen.map(n => n.children.join(''))).toEqual(['5 mi']);
  });

  it('shows no phone switch until this phone is registered', async () => {
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(view(1)); });
    expect(renderer.root.findAllByProps({ 'aria-label': 'Push on this phone' })).toHaveLength(0);
  });

  it('pauses push on this phone only', async () => {
    const { PUSH_DEVICE_ID_KEY } = await import('../utils/deviceStatePolicy');
    localStorage.setItem(PUSH_DEVICE_ID_KEY, 'dev1');
    mocks.getDoc.mockResolvedValue({ exists: () => true, data: () => ({ paused: false }) });
    let renderer!: TestRenderer.ReactTestRenderer;
    await act(async () => { renderer = TestRenderer.create(view(1)); });
    const toggle = () => renderer.root.findByProps({ 'aria-label': 'Push on this phone' });
    expect(toggle().props['aria-checked']).toBe(true);
    await act(async () => { toggle().props.onClick(); });
    expect(mocks.updateDoc).toHaveBeenCalledWith(expect.anything(), { paused: true, updatedAt: 'now' });
    expect(toggle().props['aria-checked']).toBe(false);
  });
});
