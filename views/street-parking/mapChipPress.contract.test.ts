import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Press feedback on the map status chips must never change their geometry: Chromium hit-tests the
// transformed box, so a scale on :active shrinks the target and edge releases miss (UI Interaction P1).
const map = readFileSync('views/StreetParkingView.tsx', 'utf8');
const activity = readFileSync('views/street-parking/MapActivityStatus.tsx', 'utf8');
const css = readFileSync('index.css', 'utf8') + readFileSync('views/street-parking/mapActivityStatus.css', 'utf8');
const nearby = activity.match(/onClick=\{onOpenList\}[\s\S]*?className="([^"]+)"/)?.[1] ?? '';
const contextChip = map.match(/data-map-context-chip=\{mapContextChip\.kind\}[\s\S]*?className=\{`([^`]+)`\}/)?.[1] ?? '';
const tokens = (cls: string) => cls.replace(/\$\{[^}]*\}/g, ' ').split(/\s+/).filter(Boolean);
const GEOMETRIC = /(^|:)-?(scale|translate|rotate|skew)(-|$)|(^|:)transform(-gpu|-none)?$|(^|:)transition-(transform|all)$|^transition$/;

describe('map status chip press feedback', () => {
  it('finds both chip class lists', () => {
    expect(nearby).toContain('map-status-chip is-available');
    expect(contextChip).toContain('map-context-chip');
  });

  it.each([['Nearby', () => nearby], ['contextual', () => contextChip]])('%s chip has no geometric press effect', (_, get) => {
    const cls = tokens(get());
    expect(cls.filter(c => GEOMETRIC.test(c))).toEqual([]);
  });

  it.each([['Nearby', () => nearby], ['contextual', () => contextChip]])('%s chip keeps non-geometric feedback and respects reduced motion', (_, get) => {
    const cls = tokens(get());
    expect(cls).toContain('active:opacity-80');
    expect(cls).toContain('transition-opacity');
    expect(cls).toContain('motion-reduce:transition-none');
  });

  it('keeps handlers, labels and suppression wiring unchanged', () => {
    expect(map).toContain('onOpenList={handleNearbyPillClick}');
    expect(activity).toContain('onClick={onOpenList}');
    expect(map).toMatch(/data-map-context-chip=\{mapContextChip\.kind\}\s*onClick=\{handlePrimaryMapAction\}/);
    expect(contextChip).toContain("${handoffRecoveryCardRendered || timerChipRendered ? ' map-context-chip--suppressed' : ''}");
    expect(contextChip).toContain("${mapContextChip.arrived ? ' is-arrived' : ''}");
  });
});
describe('Nearby chip touch and keyboard target', () => {
  it('uses a native button with an accessible name and the existing action', () => {
    expect(activity).toMatch(/<button\s+type="button"\s+onClick=\{onOpenList\}\s+aria-label=\{`\$\{parts\.join\(', '\)\}\. \$\{t\('map\.show_list'\)\}`\}/);
  });

  it('keeps the interactive box at least 44px tall at every breakpoint', () => {
    expect(css).toMatch(/\.map-status-chip\.is-available\s*\{[^}]*min-height:\s*48px/s);
    expect(css).not.toMatch(/@media[^{]*\{[\s\S]*?\.map-status-chip\.is-available\s*\{[^}]*min-height:\s*(?:0|[1-3]\d)px/s);
  });

  it('uses the product focus token for an explicit visible keyboard indicator', () => {
    expect(css).toMatch(/\.map-status-chip\.is-available:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--map-chrome-focus\)[^}]*outline-offset:\s*2px/s);
  });

  it('does not rely on an invisible pseudo-element hit area', () => {
    expect(tokens(nearby).filter(c => /before:|after:/.test(c))).toEqual([]);
    expect(tokens(nearby).filter(c => /pointer-events/.test(c))).toEqual([]);
    expect(tokens(contextChip).filter(c => /before:|after:/.test(c))).toEqual([]);
  });

  it('keeps the empty status noninteractive', () => {
    expect(activity).toMatch(/<div role="status" className="map-status-chip map-empty-card">[\s\S]*?map\.no_spots_nearby/);
    expect(activity).not.toMatch(/<button[^>]*map-empty-card/);
    const card = activity.slice(activity.indexOf('map-empty-card'));
    expect(card).not.toMatch(/<button|onClick|tabIndex/);
  });
});
