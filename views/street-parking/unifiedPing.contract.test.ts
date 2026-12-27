import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../StreetParkingView.tsx', import.meta.url), 'utf8');

const between = (start: string, end: string) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
};

describe('unified Ping and Street Intelligence wiring', () => {
  it('removes the standalone My Car map button', () => {
    expect(source).not.toContain('data-tour="my-car"');
    expect(source).not.toContain("title={t('common.my_car')}");
  });

  it('attaches a parking session only after a Leaving later Ping commits', () => {
    const save = between('const handleSaveSpot = async', 'const handleDeletePing =');
    expect(save).toContain('relinkAfterPingReplace');
    expect(save).toContain('attachLeavingLaterParkingSession(departureTime,');
    expect(occurrences(save, 'noteCommittedPing(')).toBe(3);
    const attach = between('const attachLeavingLaterParkingSession =', 'const handleMyCarPing = async');
    expect(attach.indexOf('if (!isLeavingLaterDeparture(departureTime) || !user) return;')).toBeLessThan(attach.indexOf('lookupQualifiedParkedCurb'));
    expect(attach).toContain('resolvingSpotForLeavingLater(user.id,');
    expect(attach).not.toContain('publishMyCarPing');
  });

  it('checks again with the parked coordinates and ignores a stale response', () => {
    const retry = between('const handleRetryStreetIntel = useCallback', 'const writeCleaningReminder');
    expect(retry).toContain('acquireParkedBurst(parked)');
    expect(retry).toContain('invokeParkedSessionCurb(sessionId)');
    expect(retry.indexOf('setParkedRefreshNotice(true)')).toBeLessThan(retry.indexOf('commitSpotIfCurrent(epoch, sessionId,'));
    expect(retry).toContain('setParkedRefreshNotice(true)');
    expect(retry).not.toContain('collectLocationBurst');
    expect(retry).not.toContain('userLocation');
    expect(retry).toContain('if (requestId !== streetIntelRequestRef.current) return;');
    const end = between('const endSession = () =>', 'const isNearSavedSpot');
    expect(end.indexOf('streetIntelRequestRef.current += 1')).toBeGreaterThan(end.indexOf('spotEpochRef.current += 1'));
    expect(end.indexOf('streetIntelRequestRef.current += 1')).toBeLessThan(end.indexOf('savedSpotSession.end()'));
  });

  it('does not end the parking session when a Ping is cancelled or switched to Leaving now', () => {
    const cancel = between('const cancelLinkedPing = async', 'const handleRemoveCar = async');
    expect(cancel).toContain('savedSpotSession.unlinkPing(sessionId, linkedPingId);');
    expect(cancel).not.toContain('endSession(');
    const leavingNow = between('const transitionLinkedPingToLeavingNow = async', 'const handlePrimaryMapAction =');
    expect(leavingNow).toContain('savedSpot.lat');
    expect(leavingNow).toContain("pingMode: 'now'");
    expect(leavingNow).not.toContain('endSession(');
    expect(leavingNow).not.toContain('userLocation');
    const myCar = between('const handleMyCarPing = async', 'const handleSaveSpot = async');
    expect(myCar).not.toContain('endSession(');
  });

  it('opens a legacy saved spot privately and does not publish it from the map chip', () => {
    const action = between('const handlePrimaryMapAction = () =>', 'const mapContextChip = getMapContextChip');
    expect(action).toContain('Legacy saved parking opens privately');
    expect(action).not.toContain('handleMyCarPing');
    expect(action).not.toContain('attachLeavingLaterParkingSession');
    expect(source).toContain("sessionRole: linkedLeavingLater ? 'leaving_later' : savedSpot ? 'legacy' : null");
  });

  it('keeps Locate Me available before a GPS fix arrives', () => {
    const controls = between('{streetIntelQaProbe && userLocation && (', 'handoffRecoveryCardRendered &&');
    expect(controls).toContain("title={t('map.locate_me')}");
    expect(controls).toContain("aria-label={t('map.locate_me')}");
    expect(controls).not.toContain('data-tour="my-car"');
    const locateButton = controls.slice(controls.indexOf("title={t('map.locate_me')}") - 180, controls.indexOf("title={t('map.locate_me')}"));
    expect(locateButton).not.toContain('{userLocation && (');
  });
});

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}
