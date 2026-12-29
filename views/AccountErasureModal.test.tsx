import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockCallable = vi.fn();
vi.mock('firebase/functions', () => ({
  getFunctions: vi.fn(() => ({})),
  httpsCallable: vi.fn(() => mockCallable),
}));
vi.mock('firebase/app', () => ({ getApp: vi.fn(() => ({})) }));
const confirmWithKey = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({ startAuthentication: (options: unknown) => confirmWithKey(options), startRegistration: vi.fn() }));

import { AccountErasureModal } from './AccountErasureModal';

let view: TestRenderer.ReactTestRenderer;
const input = (id: string) => view.root.findByProps({ id });
const type = (id: string, value: string) => act(() => { input(id).props.onChange({ target: { value } }); });
const button = (label: string) => view.root.findAllByType('button')
  .find((b) => b.children.join('') === label)!;
const press = async (label: string) => { await act(async () => { await button(label).props.onClick(); }); };
const screen = () => JSON.stringify(view.toJSON());

const answer = (status: string, state = 'waiting', { suspended = true, holdIntact = true } = {}) => ({
  data: {
    request: { state, requestId: 'req-1', ticket: 'DEL-1', method: 'carrier_proof', requestedAt: 0, eligibleAt: 0, holdIntact },
    suspended,
    deletion: { status, stepsDone: [] },
  },
});

describe('AccountErasureModal', () => {
  beforeEach(() => {
    mockCallable.mockReset();
    confirmWithKey.mockReset();
    act(() => { view = TestRenderer.create(<AccountErasureModal isOpen onClose={() => {}} />); });
  });

  it('enables erasing only for a request on screen, confirmed with the same account', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    type('erasure-confirm', 'ERASE abc123');
    expect(button('Erase account').props.disabled).toBe(true);
    mockCallable.mockResolvedValue(answer('not_started'));
    await press('Check status');
    type('erasure-confirm', 'ERASE abc124');
    expect(button('Erase account').props.disabled).toBe(true);
    type('erasure-confirm', 'ERASE abc123');
    expect(button('Erase account').props.disabled).toBe(false);

    mockCallable.mockResolvedValue(answer('complete', 'completed'));
    await press('Erase account');
    expect(mockCallable).toHaveBeenCalledWith(
      { action: 'erase', userId: 'abc123', ticket: 'DEL-1', requestId: 'req-1', confirm: 'ERASE abc123' });
    expect(screen()).toContain('Erasure complete.');
    expect(button('Erase account').props.disabled).toBe(true);
  });

  it('does not call a partial or failed erasure complete', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    mockCallable.mockResolvedValue(answer('partial', 'erasing'));
    await press('Check status');
    expect(screen()).toContain('NOT complete');
    expect(screen()).not.toContain('Erasure complete.');

    mockCallable.mockRejectedValue(new Error('Erasure is NOT complete. Run it again to resume.'));
    type('erasure-confirm', 'ERASE abc123');
    await press('Erase account');
    expect(screen()).toContain('Erasure is NOT complete');
    expect(screen()).not.toContain('Erasure complete.');
  });

  const held = () => {
    let resolve!: (value: unknown) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  it.each([
    ['another account', 'erasure-user', 'other9'],
    ['another ticket', 'erasure-ticket', 'DEL-2'],
  ])('does not show an answer that arrives after the form moved to %s', async (_label, field, value) => {
    for (const settle of ['resolve', 'reject'] as const) {
      type('erasure-user', 'abc123');
      type('erasure-ticket', 'DEL-1');
      const pending = held();
      mockCallable.mockReturnValue(pending.promise);
      let pressed: unknown;
      act(() => { pressed = button('Check status').props.onClick(); });
      type(field, value);
      await act(async () => {
        if (settle === 'resolve') pending.resolve(answer('complete', 'completed'));
        else pending.reject(new Error('Erasure is NOT complete. Run it again to resume.'));
        await pressed;
      });
      expect(screen()).not.toContain('Erasure complete.');
      expect(screen()).not.toContain('NOT complete');
      expect(screen()).not.toContain('Request DEL-1');
    }
  });

  it('records nothing until the operator says how ownership was verified', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    expect(button('Record request').props.disabled).toBe(true);
    type('erasure-method', 'account_email');
    mockCallable.mockResolvedValue(answer('not_started'));
    await press('Record request');
    expect(mockCallable).toHaveBeenCalledWith({ action: 'request', userId: 'abc123', ticket: 'DEL-1', method: 'account_email' });
    expect(screen()).toContain('May be erased from');
  });

  it('after withdrawal, gives no erase date and says the account is still suspended', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    mockCallable.mockResolvedValue(answer('not_started', 'withdrawn'));
    await press('Withdraw request');
    expect(screen()).toContain('still suspended');
    expect(screen()).not.toContain('May be erased from');

    mockCallable.mockResolvedValue(answer('not_started', 'withdrawn', { suspended: false }));
    await press('Check status');
    expect(screen()).not.toContain('still suspended');
  });

  it('gives no erase date once the suspension was lifted', async () => {
    type('erasure-user', 'abc123');
    mockCallable.mockResolvedValue(answer('not_started', 'waiting', { suspended: false, holdIntact: false }));
    await press('Check status');
    expect(screen()).toContain('cannot be used');
    expect(screen()).not.toContain('May be erased from');
  });

  it('drops the previous account’s answer when the account changes', async () => {
    type('erasure-user', 'abc123');
    mockCallable.mockResolvedValue(answer('complete', 'completed'));
    await press('Check status');
    type('erasure-user', 'other9');
    expect(screen()).not.toContain('Erasure complete.');
  });

  const options = { challenge: 'c', rpId: 'localhost' };
  it('confirms the exact action with the security key, and sends nothing more if the key is declined', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    type('erasure-method', 'carrier_proof');
    const data = { action: 'request', userId: 'abc123', ticket: 'DEL-1', method: 'carrier_proof' };
    mockCallable.mockResolvedValueOnce({ data: { authorization: options } }).mockResolvedValueOnce(answer('not_started'));
    confirmWithKey.mockResolvedValueOnce({ id: 'key' });
    await press('Record request');
    expect(confirmWithKey).toHaveBeenCalledWith({ optionsJSON: options });
    expect(mockCallable.mock.calls.map(([sent]) => sent)).toEqual([data, { ...data, assertion: { id: 'key' } }]);
    expect(screen()).toContain('May be erased from');

    mockCallable.mockClear();
    mockCallable.mockResolvedValueOnce({ data: { authorization: options } });
    confirmWithKey.mockRejectedValueOnce(new Error('The operation was not allowed.'));
    await press('Record request');
    expect(mockCallable).toHaveBeenCalledTimes(1);
    expect(screen()).toContain('not allowed');
  });

  it('does not confirm for an account the form has moved away from', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    type('erasure-method', 'carrier_proof');
    const pending = held();
    mockCallable.mockReturnValueOnce(pending.promise);
    let pressed: unknown;
    act(() => { pressed = button('Record request').props.onClick(); });
    type('erasure-user', 'other9');
    await act(async () => { pending.resolve({ data: { authorization: options } }); await pressed; });
    expect(confirmWithKey).not.toHaveBeenCalled();
    expect(mockCallable).toHaveBeenCalledTimes(1);
  });

  it('halts with one press, without an account, and shows the control state', async () => {
    mockCallable.mockResolvedValue({ data: { control: { state: 'halted', until: null }, active: false } });
    await press('Halt now');
    expect(mockCallable).toHaveBeenCalledWith({ action: 'halt' });
    expect(screen()).toContain('HALTED');
    expect(screen()).toContain('Not activated.');
  });

  it('can halt while an erasure is still running', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    mockCallable.mockResolvedValueOnce(answer('not_started'));
    await press('Check status');
    type('erasure-confirm', 'ERASE abc123');
    const running = held();
    mockCallable.mockReturnValueOnce(running.promise);
    await press('Erase account');
    expect(button('Check status').props.disabled).toBe(true);
    expect(button('Halt now').props.disabled).toBeFalsy();

    mockCallable.mockResolvedValueOnce({ data: { control: { state: 'halted', until: null }, active: true } });
    await press('Halt now');
    expect(mockCallable).toHaveBeenLastCalledWith({ action: 'halt' });
    expect(screen()).toContain('HALTED');
    expect(button('Check status').props.disabled).toBe(true); // the erasure has not answered yet

    await act(async () => { running.reject(new Error('Erasure is NOT complete. Run it again to resume.')); await Promise.resolve(); });
    expect(screen()).toContain('NOT complete');
    expect(button('Check status').props.disabled).toBe(false);
  });

  // Three calls at once are possible only with a halt, the one button that is never disabled.
  const start = (label: string) => { act(() => { void button(label).props.onClick(); }); };
  const settle = async (change: () => void) => { await act(async () => { change(); await Promise.resolve(); }); };
  const controlled = (state: string) => ({ data: { control: { state, until: null }, active: true } });
  const NOT_CONFIRMED = 'The halt was not confirmed';

  it('shows a halt that failed, whatever the form shows by then, until one succeeds', async () => {
    type('erasure-user', 'abc123');
    const halt = held();
    mockCallable.mockReturnValueOnce(halt.promise);
    start('Halt now');
    type('erasure-user', 'other9');
    await settle(() => halt.reject(new Error('No connection.')));
    expect(screen()).toContain(NOT_CONFIRMED);
    expect(screen()).toContain('No connection.');

    mockCallable.mockResolvedValueOnce(answer('not_started'));
    await press('Check status');
    type('erasure-user', 'third7');
    expect(screen()).toContain(NOT_CONFIRMED);

    mockCallable.mockResolvedValueOnce(controlled('halted'));
    await press('Halt now');
    expect(screen()).toContain('HALTED');
    expect(screen()).not.toContain(NOT_CONFIRMED);
  });

  it('keeps a failed halt on screen when the running erasure fails too', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    const [running, halt] = [held(), held()];
    mockCallable.mockReturnValueOnce(running.promise).mockReturnValueOnce(halt.promise);
    start('Check status');
    start('Halt now');
    await settle(() => halt.reject(new Error('No connection.')));
    await settle(() => running.reject(new Error('Erasure is NOT complete.')));
    expect(screen()).toContain(NOT_CONFIRMED);
    expect(screen()).toContain('Erasure is NOT complete.');
  });

  it('does not replace HALTED with what an earlier call read, nor with an earlier halt that failed', async () => {
    type('erasure-user', 'abc123');
    const [earlier, first, second] = [held(), held(), held()];
    mockCallable.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    start('Check status');
    start('Halt now');
    start('Halt now');
    await settle(() => second.resolve(controlled('halted')));
    await settle(() => earlier.resolve({ data: { ...answer('not_started').data, ...controlled('open').data } }));
    await settle(() => first.reject(new Error('No connection.')));
    expect(screen()).toContain('HALTED');
    expect(screen()).not.toContain('Erasing is open');
    expect(screen()).not.toContain(NOT_CONFIRMED);
    expect(screen()).toContain('Nothing has been erased.'); // the account's own status is still shown
  });

  it('claims no control state while a halt is on its way or after it failed', async () => {
    mockCallable.mockResolvedValueOnce(controlled('halted'));
    await press('Show control');
    expect(screen()).toContain('HALTED');
    mockCallable.mockRejectedValueOnce(new Error('No connection.'));
    await press('Halt now');
    expect(screen()).not.toContain('HALTED');
    expect(screen()).toContain(NOT_CONFIRMED);
  });

  it('shows no date for a time that cannot be read', async () => {
    type('erasure-user', 'abc123');
    const damaged = answer('not_started');
    mockCallable.mockResolvedValue({ data: { ...damaged.data, request: { ...damaged.data.request, eligibleAt: null, notice: { kind: 'sent', code: 'account_phone', recordedAt: null } } } });
    await press('Check status');
    expect(screen()).toContain('Its time cannot be read');
    expect(screen()).toContain('Record it again');
    expect(screen()).not.toMatch(/May be erased from|19(69|70)/);
  });

  it('records a notice only for the request on screen', async () => {
    type('erasure-user', 'abc123');
    type('erasure-ticket', 'DEL-1');
    type('erasure-notice', 'notice_exception:no_contact_route');
    expect(button('Record notice').props.disabled).toBe(true);
    mockCallable.mockResolvedValue(answer('not_started'));
    await press('Check status');
    expect(screen()).toContain('No notice to the account holder is recorded yet.');
    await press('Record notice');
    expect(mockCallable).toHaveBeenLastCalledWith({ action: 'notice_exception', userId: 'abc123', ticket: 'DEL-1', requestId: 'req-1', exception: 'no_contact_route' });
  });
});
