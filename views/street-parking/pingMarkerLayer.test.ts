import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Node environment: a minimal element and marker stand in for the DOM and Mapbox.
const markers: any[] = [];
vi.mock('mapbox-gl', () => ({
  default: {
    Marker: class {
      element: any; removed = false;
      constructor({ element }: any) { this.element = element; markers.push(this); }
      setLngLat() { return this; }
      addTo() { return this; }
      remove() { this.removed = true; }
    },
  },
}));

import { createPingMarkerLayer } from './pingMarkerLayer';
import type { MarkerSpec } from './pingMarkerPlan';

const element = () => {
  const attributes: Record<string, string> = {};
  const listeners: Record<string, (event: any) => void> = {};
  const classes = new Set<string>();
  return {
    style: {} as Record<string, string>, dataset: {} as Record<string, string>, innerHTML: '', tabIndex: -1,
    attributes, listeners, classes,
    classList: { add: (c: string) => classes.add(c), toggle: (c: string, on: boolean) => { if (on) classes.add(c); else classes.delete(c); } },
    setAttribute: (name: string, value: string) => { attributes[name] = value; },
    addEventListener: (name: string, fn: (event: any) => void) => { listeners[name] = fn; },
  };
};
const map = { on: vi.fn(), off: vi.fn() };
const spec = (over: Partial<MarkerSpec> = {}): MarkerSpec => ({
  key: 'a', members: [{ id: 'a', reportedAt: 0 } as any], lngLat: [0, 0], scheduled: false, reserved: false,
  selected: false, aging: false, label: null, ariaLabel: 'A, available now', ...over,
});

beforeEach(() => {
  markers.length = 0;
  vi.stubGlobal('document', { createElement: element });
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => vi.unstubAllGlobals());

describe('ping marker layer', () => {
  it('keeps the same marker node while its look is unchanged, so focus and the ring survive a tick', () => {
    const layer = createPingMarkerLayer(map as any, () => {});
    layer.sync([spec()]);
    layer.sync([spec({ selected: true, ariaLabel: 'changed' })]);
    expect(markers).toHaveLength(1);
    expect(markers[0].element.attributes['aria-label']).toBe('changed');
    expect(markers[0].element.classes.has('is-selected')).toBe(true);
    layer.sync([spec({ aging: true })]);
    expect(markers).toHaveLength(2);
    expect(markers[0].removed).toBe(true);
    layer.sync([]);
    expect(markers[1].removed).toBe(true);
  });

  it('is a keyboard button that opens the latest spec with Enter or Space', () => {
    const onOpen = vi.fn();
    const layer = createPingMarkerLayer(map as any, onOpen);
    layer.sync([spec()]);
    layer.sync([spec({ ariaLabel: 'latest' })]);
    const el = markers[0].element;
    expect(el.tabIndex).toBe(0);
    expect(el.attributes.role).toBe('button');
    for (const key of ['Enter', ' ', 'Tab']) el.listeners.keydown({ key, preventDefault() {}, stopPropagation() {} });
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onOpen.mock.calls[0][0].ariaLabel).toBe('latest');
  });
});
