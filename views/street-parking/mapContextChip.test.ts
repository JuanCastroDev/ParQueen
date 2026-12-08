import { describe, expect, it } from 'vitest';
import { getMapContextChip } from './mapContextChip';

const labels = { parkedCar: 'My Parked Car', arrived: "You've arrived", myPing: 'My Ping', savedParking: 'Saved parking' };
const base = { signedIn: true, sessionRole: null as 'leaving_later' | 'legacy' | null, distanceLabel: null, hasActivePing: false, labels };

describe('getMapContextChip', () => {
  it('shows nothing when there is no parking session and no active Ping', () => {
    expect(getMapContextChip(base)).toBeNull();
  });
  it('shows nothing when signed out', () => {
    expect(getMapContextChip({ ...base, signedIn: false, sessionRole: 'leaving_later', hasActivePing: true })).toBeNull();
  });
  it('shows the active Ping', () => {
    expect(getMapContextChip({ ...base, hasActivePing: true })).toEqual({ kind: 'ping', text: 'My Ping', arrived: false });
  });
  it('shows a Leaving later session as the Ping, ahead of any other state', () => {
    expect(getMapContextChip({ ...base, sessionRole: 'leaving_later', hasActivePing: true, distanceLabel: '0.3 mi away' }))
      .toEqual({ kind: 'ping', text: 'My Ping', arrived: false });
  });
  it('shows an unrelated active Ping ahead of a legacy saved location', () => {
    expect(getMapContextChip({ ...base, sessionRole: 'legacy', hasActivePing: true, distanceLabel: '420 ft away' }))
      .toEqual({ kind: 'ping', text: 'My Ping', arrived: false });
  });
  it('shows a legacy saved location as private recovery, without calling it the primary Ping', () => {
    expect(getMapContextChip({ ...base, sessionRole: 'legacy' })).toEqual({ kind: 'saved', text: 'Saved parking', arrived: false });
    expect(getMapContextChip({ ...base, sessionRole: 'legacy', distanceLabel: '420 ft away' })!.text).toBe('Saved parking · 420 ft away');
  });
  it('shows arrival when a legacy saved location is within the "You\'re here" radius', () => {
    expect(getMapContextChip({ ...base, sessionRole: 'legacy', distanceLabel: "You're here" })).toEqual({ kind: 'saved', text: "You've arrived", arrived: true });
  });
});
