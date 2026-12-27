import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { singleFlight } from './singleFlight';

describe('singleFlight', () => {
  it('drops a second call made before the first has finished', async () => {
    const guard = { current: false };
    let runs = 0;
    let finish = () => {};
    const task = () => { runs += 1; return new Promise<void>(resolve => { finish = resolve; }); };
    const first = singleFlight(guard, task);
    const second = singleFlight(guard, task);
    finish();
    await Promise.all([first, second]);
    expect(runs).toBe(1);
  });

  it('releases the guard when the task fails', async () => {
    const guard = { current: false };
    await expect(singleFlight(guard, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(guard.current).toBe(false);
  });

  it('guards the Ping button, so a double tap cannot create two Pings', () => {
    const view = readFileSync(path.resolve(__dirname, '../views/StreetParkingView.tsx'), 'utf8');
    expect(view).toContain('singleFlight(savingSpotRef, () => handleSaveSpot(departureTime))');
    expect(view).toContain('onSave={savePing}');
  });
});
