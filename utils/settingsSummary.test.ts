import { describe, it, expect } from 'vitest';
import { getNotificationsSummaryState, getLocationSummaryState } from './settingsSummary';

describe('getNotificationsSummaryState', () => {
  it('enabled + radius returns on key and shows radius', () => {
    const s = getNotificationsSummaryState(true, 1);
    expect(s.statusKey).toBe('settings.notif_on');
    expect(s.showRadius).toBe(true);
    expect(s.radius).toBe(1);
  });

  it('disabled returns off key and hides radius', () => {
    const s = getNotificationsSummaryState(false, 2);
    expect(s.statusKey).toBe('settings.notif_off');
    expect(s.showRadius).toBe(false);
  });

  it('passes through any valid radius', () => {
    expect(getNotificationsSummaryState(true, 5).radius).toBe(5);
  });

  it('does not report On when the product preference is true but delivery is not registered', () => {
    const s = getNotificationsSummaryState(true, 1, {
      capability: 'supported', permission: 'default', registration: 'not_registered',
    });
    expect(s.statusKey).toBe('settings.notif_not_ready');
    expect(s.showRadius).toBe(false);
  });

  it('reports On only for granted registered delivery', () => {
    const s = getNotificationsSummaryState(true, 2, {
      capability: 'supported', permission: 'granted', registration: 'registered',
    });
    expect(s.statusKey).toBe('settings.notif_on');
    expect(s.showRadius).toBe(true);
  });

  it('reports the iOS native shell as unavailable rather than On or Off', () => {
    const s = getNotificationsSummaryState(true, 1, {
      capability: 'ios_native_unavailable', permission: 'unavailable', registration: 'not_registered',
    });
    expect(s.statusKey).toBe('settings.notif_unavailable');
    expect(s.showRadius).toBe(false);
  });

  it('reports unavailable separately from Off', () => {
    const s = getNotificationsSummaryState(true, 1, {
      capability: 'unsupported', permission: 'unavailable', registration: 'not_registered',
    });
    expect(s.statusKey).toBe('settings.notif_unavailable');
  });
});

describe('getLocationSummaryState', () => {
  // The "Precise location" switch did nothing and was removed (Profile & Settings PR-01), so no summary mentions it.
  it('granted: only the permission is summarised', () => {
    expect(getLocationSummaryState('granted')).toEqual({ permissionKey: 'settings.location_allowed' });
  });

  it('not_determined: correct key, permission only', () => {
    const s = getLocationSummaryState('not_determined');
    expect(s.permissionKey).toBe('settings.location_not_enabled');
    expect(Object.keys(s)).toEqual(['permissionKey']);
  });

  it('permanently_blocked: correct key, permission only', () => {
    const s = getLocationSummaryState('permanently_blocked');
    expect(s.permissionKey).toBe('settings.location_blocked');
    expect(Object.keys(s)).toEqual(['permissionKey']);
  });

  it('denied_requestable: correct key, permission only', () => {
    const s = getLocationSummaryState('denied_requestable');
    expect(s.permissionKey).toBe('settings.location_not_allowed');
    expect(Object.keys(s)).toEqual(['permissionKey']);
  });

  it('services_disabled: correct key, permission only', () => {
    const s = getLocationSummaryState('services_disabled');
    expect(s.permissionKey).toBe('settings.location_services_off');
    expect(Object.keys(s)).toEqual(['permissionKey']);
  });
});
