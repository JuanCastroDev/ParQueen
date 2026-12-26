import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import en from '../../i18n/en';
import es from '../../i18n/es';

const source = readFileSync('views/StreetParkingView.tsx', 'utf8');
const flow = source.slice(source.indexOf('const handleDeletePing ='), source.indexOf('const handlePrimaryMapAction ='));
// Approved B4: the question is asked inline in the Ping sheet, not in a second dialog.
const dialog = readFileSync('views/street-parking/ping/StopSharingConfirm.tsx', 'utf8')
  + readFileSync('views/street-parking/ping/PingParts.tsx', 'utf8');
const wiring = source.slice(source.indexOf('ownStop={{'), source.indexOf('onArrival={'));

describe('Ping deletion confirmation UX contract', () => {
  it('freezes the confirmed Ping target instead of resolving a later selection', () => {
    expect(flow).toContain('deletePingTargetRef.current = spotToDelete');
    expect(flow).toContain('const spotToDelete = deletePingTargetRef.current');
  });

  it('guards duplicate submissions synchronously', () => {
    expect(flow).toContain('if (deletePingInFlightRef.current) return');
    expect(flow).toContain('deletePingInFlightRef.current = true');
    expect(flow).toContain('deletePingInFlightRef.current = false');
    expect(wiring).toContain('busy: isDeletingPing');
    expect(dialog.match(/disabled=\{busy\}/g)).toHaveLength(2);
    expect(source).toContain('locked={isDeletingPing}');
  });

  it('does not close until a successful outcome and leaves failures visible', () => {
    const request = flow.indexOf('await cancelConfirmedPing');
    const close = flow.indexOf('setShowDeleteConfirm(false)');
    expect(request).toBeGreaterThan(-1);
    expect(close).toBeGreaterThan(request);
    expect(wiring).toContain('error: deletePingError');
    expect(dialog).toContain('{error && <InlineError inline>{error}</InlineError>}');
    expect(dialog).toContain('role="alert"');
    expect(dialog).toContain("pt('stopping')");
  });

  it('has matching English and Spanish loading and error copy', () => {
    const keys = [
      'ping_flow.stop_q',
      'ping_flow.stopping',
      'map.delete_error_stale',
      'map.delete_error_not_owner',
      'map.delete_error_unavailable',
      'map.delete_error_service',
      'map.delete_error_permission',
      'map.delete_error_verification',
      'map.delete_error_network',
      'map.delete_error_failed',
    ];
    for (const key of keys) {
      expect(en[key]).toBeTruthy();
      expect(es[key]).toBeTruthy();
    }
  });

  it('keeps the live subscription responsible for clearing a deleted map selection', () => {
    expect(source).toContain('// Sync selectedItem from live Firestore updates');
    expect(source).toContain('// Spot no longer in any data source (occupied/expired/deleted) — clear selection');
    expect(flow).toContain('setSelectedItem(null)');
  });
});
