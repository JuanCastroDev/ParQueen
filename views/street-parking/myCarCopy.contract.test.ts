import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const view = readFileSync('views/StreetParkingView.tsx', 'utf8');

describe('My Car visible copy is translated', () => {
  it('has no hard-coded English on the Navigate button or the reminder On badge', () => {
    expect(view).not.toContain('<span>Navigate</span>');
    expect(view).not.toMatch(/pq-mycar-remind-on" aria-hidden="true">On</);
  });

  it('has no hard-coded English on the reminder tiles', () => {
    expect(view).not.toMatch(/>\s*Cleaning alert\s*</);
    expect(view).not.toMatch(/>\s*Move reminder\s*</);
    expect(view).not.toContain('m left</>');
  });

  it('translates the cleaning note and keeps the custom time readable in light theme', () => {
    expect(view).not.toContain('We\'ll remind you');
    expect(view).not.toContain('font-semibold text-white text-center focus:outline-none');
  });
});

describe('My Car Spanish times', () => {
  it('does not add a full stop after a time that already ends in "a.m."', () => {
    expect(readFileSync('i18n/es.ts', 'utf8')).not.toMatch(/'my_car\.drivers_see_\w+': '[^']*\{time\}\.'/);
  });
});
