import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const view = readFileSync('views/StreetParkingView.tsx', 'utf8');

describe('My Car visible copy is translated', () => {
  it('has no hard-coded English on the Navigate button or the reminder On badge', () => {
    expect(view).not.toContain('<span>Navigate</span>');
    expect(view).not.toMatch(/pq-mycar-remind-on" aria-hidden="true">On</);
  });
});
