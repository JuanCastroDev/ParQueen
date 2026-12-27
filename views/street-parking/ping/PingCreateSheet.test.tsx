import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../BottomSheet', () => ({
  BottomSheet: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { PingCreateSheet, type PingCreateSheetProps } from './PingCreateSheet';

const mount = (props: Partial<PingCreateSheetProps> = {}) => {
  const onSubmit = vi.fn();
  let view!: TestRenderer.ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(
      <PingCreateSheet isOpen origin="session" address="Maran Place" saving={false} error={null}
        onSubmit={onSubmit} onClose={() => {}} {...props} />,
    );
  });
  const buttons = () => view.root.findAllByType('button');
  const cta = () => buttons().find(button => String(button.props.className).includes('p2-cta'))!;
  const radios = () => buttons().filter(button => button.props.role === 'radio');
  return { view, onSubmit, cta, radios };
};

describe('PingCreateSheet', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('shares now by default', () => {
    const { onSubmit, cta } = mount();
    act(() => { cta().props.onClick(); });
    expect(onSubmit.mock.calls).toEqual([[{ mode: 'now' }]]);
  });

  it('never submits Leaving later without a chosen time', () => {
    const { onSubmit, cta, radios } = mount();
    act(() => { radios()[1].props.onClick(); });
    expect(cta().props.disabled).toBe(true);
    act(() => { cta().props.onClick(); });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits the preset time, and refuses it once it has passed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T12:00:00'));
    const fresh = mount({ origin: 'change' });
    act(() => { fresh.radios()[0].props.onClick(); });
    act(() => { fresh.cta().props.onClick(); });
    expect(fresh.onSubmit.mock.calls).toEqual([[{ mode: 'later', at: new Date('2026-12-24T12:15:00') }]]);

    const stale = mount({ origin: 'change' });
    act(() => { stale.radios()[0].props.onClick(); });
    vi.setSystemTime(new Date('2026-12-24T12:16:00'));
    act(() => { stale.cta().props.onClick(); });
    expect(stale.onSubmit).not.toHaveBeenCalled();
    expect(stale.view.root.findByProps({ role: 'alert' })).toBeTruthy();
  });

  it('cannot be submitted twice while saving', () => {
    const { onSubmit, cta } = mount({ saving: true });
    expect(cta().props.disabled).toBe(true);
    act(() => { cta().props.onClick(); });
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
