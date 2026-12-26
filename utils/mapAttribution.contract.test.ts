import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Mapbox's terms require its logo and attribution to stay visible on every map.
const read = (file: string) => readFileSync(path.resolve(__dirname, '..', file), 'utf8');

describe('Mapbox credit stays visible', () => {
  it('no stylesheet hides the control corners', () => {
    for (const file of ['index.html', 'index.css']) {
      expect(read(file)).not.toMatch(/mapboxgl-ctrl[^{}]*\{[^}]*(display:\s*none|visibility:\s*hidden|opacity:\s*0)/);
    }
  });

  it('the maps do not switch attribution off', () => {
    for (const file of ['views/StreetParkingView.tsx', 'views/street-parking/VisualCurbSelector.tsx']) {
      expect(read(file)).not.toContain('attributionControl: false');
    }
  });
});
