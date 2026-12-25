import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../../../i18n';
import { OwnPingSheet } from './OwnPingSheet';
import { ParkingSessionSheet, type ParkingSessionSheetProps } from './ParkingSessionSheet';

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });

const MIN = 60_000;
const at = (ms: number) => ({ toMillis: () => ms });
const now = Date.now();

const doc = (over: Record<string, unknown> = {}) => ({
  status: 'available', reportedAt: at(now - 5 * MIN), expiresAt: at(now + 25 * MIN), ...over,
});

const props = (over: Partial<ParkingSessionSheetProps> = {}): ParkingSessionSheetProps => ({
  address: '12 Example Street', street: null, curbSide: null, parkedFor: null, arrived: false,
  onNavigate: vi.fn(), linkedPingId: 'ping-1', ownPing: { kind: 'found', ping: { id: 'ping-1', ...doc() } },
  share: { leaving: false, error: null, onShareNow: vi.fn(), onChangeTime: vi.fn(), onShare: vi.fn(), onShareAgain: vi.fn(), onLeaveNow: vi.fn() },
  task: null, taskPrompt: null, rules: <p>RULES</p>, rulesBusy: false,
  reminders: { cleaningAvailable: false, nextCleaningAt: null, reminderEnabled: false, onToggleCleaning: vi.fn(), timer: null, onStartTimer: vi.fn(), onClearTimer: vi.fn() },
  onStopSharing: vi.fn(async () => {}), stopError: null,
  endOpen: false, removing: false, onEndOpen: vi.fn(), onEndClose: vi.fn(), onEnd: vi.fn(), onEndAndRemove: vi.fn(),
  ...over,
});

const html = (over: Partial<ParkingSessionSheetProps> = {}) => renderToStaticMarkup(<ParkingSessionSheet {...props(over)} />);

describe('approved parking session sheet', () => {
  it('says only what is known about the Ping', () => {
    setLang('en');
    expect(html()).toContain('Ping live');
    expect(html({ ownPing: { kind: 'found', ping: { id: 'ping-1', ...doc({ reportedAt: at(now + 20 * MIN) }) } } })).toContain('Ping scheduled');
    expect(html({ ownPing: { kind: 'found', ping: { id: 'ping-1', ...doc({ expiresAt: at(now - MIN) }) } } })).toContain('Your Ping has ended');
    const unread = html({ ownPing: { kind: 'unknown' } });
    expect(unread).not.toContain('Ping live');
    expect(unread).not.toContain('Ping scheduled');
  });

  it('offers no Stop sharing without a Ping, and keeps the location private', () => {
    setLang('en');
    const off = html({ linkedPingId: null, ownPing: { kind: 'idle' } as never });
    expect(off).not.toContain('Stop sharing');
    expect(off).toContain('End parking');
    expect(off).toContain('data-parking-session="saved"');
  });

  it('names a curb side only when it is verified', () => {
    setLang('en');
    expect(html({ street: 'Example Street', curbSide: null })).not.toContain('side of Example Street');
    expect(html({ street: 'Example Street', curbSide: 'North' })).toContain('side of Example Street');
  });

  it('stops sharing only after a second, separate choice', async () => {
    setLang('en');
    const onStopSharing = vi.fn(async () => {});
    let tree!: ReturnType<typeof create>;
    act(() => { tree = create(<ParkingSessionSheet {...props({ onStopSharing })} />); });
    const byClass = (name: string) => tree.root.findAll(node => node.type === 'button' && String(node.props.className).includes(name));
    act(() => { tree.root.findAll(node => node.type === 'button' && node.props['aria-expanded'] === false && node.props.className === 'p2-row')[0].props.onClick(); });
    expect(onStopSharing).not.toHaveBeenCalled();
    await act(async () => { byClass('p3-danger')[0].props.onClick(); });
    expect(onStopSharing).toHaveBeenCalledTimes(1);
    act(() => { tree.unmount(); });
  });
});

describe("approved owner sheet on the sharer's own Ping", () => {
  const render = (ping: Record<string, unknown>, stop: Partial<React.ComponentProps<typeof OwnPingSheet>['stop']> = {}) =>
    renderToStaticMarkup(
      <OwnPingSheet ping={{ id: 'ping-1', ...doc(), ...ping }} address="12 Example Street" nowMs={now} disabled={false}
        cancelingClaim={false} error={null} stop={{ open: false, busy: false, error: null, onRequest: vi.fn(), onKeep: vi.fn(), onConfirm: vi.fn(), ...stop }}
        onEdit={vi.fn()} onMessage={vi.fn()} onCancelHandoff={vi.fn()} />,
    );

  it('shows Stop sharing and Edit while unclaimed, and the failure where it happened', () => {
    setLang('en');
    expect(render({})).toContain('Stop sharing');
    expect(render({})).toContain('Edit Ping');
    const failed = render({}, { open: true, error: 'Could not remove it' });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('Keep sharing');
    expect(failed).toContain('Could not remove it');
  });

  it('protects a claimed Ping: message or cancel the handoff, never silent removal', () => {
    setLang('en');
    const claimed = render({ status: 'interested', interestedUserId: 'driver-1', interestedUserName: 'Sam', claimState: 'en_route', etaMinutes: 4 });
    expect(claimed).toContain('Sam');
    expect(claimed).toContain('Cancel handoff');
    expect(claimed).not.toContain('Stop sharing');
    expect(claimed).not.toContain('Edit Ping');
  });

  it('is translated', () => {
    setLang('es');
    expect(render({})).not.toContain('Stop sharing');
    setLang('en');
  });
});

describe('parking session and Sign Scanner reminders (approved B4, B5, addendum 3)', () => {
  const reminder = { id: 7, rule: 'street-cleaning', startsAt: now + 180 * MIN, endsAt: null, lead: 30, at: now + 150 * MIN, source: 'scan-at-parked-car', sessionId: 'session-a', suspensionChecked: false, createdAt: now };
  const stored = (list: unknown[]) => vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key === 'pq_scanner_reminders' ? JSON.stringify(list) : null), setItem: () => {}, removeItem: () => {},
  });
  const withSession = () => ({ ...props().reminders, sessionId: 'session-a' });

  it('offers to cancel this parking’s sign reminders, unticked, and reports only a ticked box', () => {
    setLang('en');
    stored([reminder, { ...reminder, id: 8, sessionId: undefined }]);
    const onSignReminderChoice = vi.fn();
    let tree!: ReturnType<typeof create>;
    act(() => { tree = create(<ParkingSessionSheet {...props({ endOpen: true, reminders: withSession(), onSignReminderChoice })} />, { createNodeMock: () => ({ focus: () => {} }) }); });
    const box = tree.root.findByProps({ type: 'checkbox' });
    expect(box.props.checked).toBe(false);
    expect(JSON.stringify(tree.toJSON())).toContain('sign reminders (1)');
    expect(onSignReminderChoice).not.toHaveBeenCalled();
    act(() => { box.props.onChange({ target: { checked: true } }); });
    expect(onSignReminderChoice).toHaveBeenCalledWith(true);
    act(() => tree.unmount());
    stored([]);
  });

  it('offers nothing when no sign reminder belongs to this parking', () => {
    stored([{ ...reminder, sessionId: undefined }]);
    expect(html({ endOpen: true, reminders: withSession() })).not.toContain('type="checkbox"');
    stored([]);
  });

  it('counts them under Reminders and offers to scan a sign', () => {
    setLang('en');
    stored([reminder]);
    const markup = html({ reminders: withSession(), onScanSign: vi.fn() });
    expect(markup).toContain('Sign Scanner reminders: 1');
    expect(markup).toContain('Scan a sign');
    stored([]);
  });
});
