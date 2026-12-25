import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAP_PALETTES, STREET_CASING_LAYER, applyMapPalette, followAppTheme, mapStyleUrl, paintForLayer } from './mapPalette';

const fakeMap = () => {
  const layers: any[] = [{ id: 'land', type: 'background' }, { id: 'road-simple', type: 'line', source: 'composite' }];
  const handlers = new Map<string, () => void>();
  return {
    layers,
    handlers,
    getStyle: () => ({ layers }),
    getLayer: (id: string) => layers.find(layer => layer.id === id),
    getPaintProperty: () => 2,
    setPaintProperty: vi.fn(),
    addLayer: vi.fn((layer: any) => { layers.push(layer); }),
    removeLayer: vi.fn((id: string) => { layers.splice(layers.findIndex(layer => layer.id === id), 1); }),
    setStyle: vi.fn(),
    on: (name: string, fn: () => void) => { handlers.set(name, fn); },
    off: (name: string) => { handlers.delete(name); },
  };
};

afterEach(() => vi.unstubAllGlobals());

describe('map palette', () => {
  it('paints land, water and road labels and leaves unknown layers alone', () => {
    const dark = MAP_PALETTES.dark;
    expect(paintForLayer({ id: 'land', type: 'background' }, dark)).toEqual([['background-color', '#121b29']]);
    expect(paintForLayer({ id: 'water', type: 'fill' }, dark)).toEqual([['fill-color', '#0b2a47']]);
    expect(paintForLayer({ id: 'road-label-simple', type: 'symbol' }, MAP_PALETTES.light)[0]).toEqual(['text-color', '#263140']);
    expect(paintForLayer({ id: 'something-new', type: 'fill' }, dark)).toEqual([]);
  });

  it('adds the street edge once in light mode and removes it in dark', () => {
    const map = fakeMap();
    applyMapPalette(map as any, 'light');
    applyMapPalette(map as any, 'light');
    expect(map.addLayer).toHaveBeenCalledTimes(1);
    applyMapPalette(map as any, 'dark');
    expect(map.getLayer(STREET_CASING_LAYER)).toBeUndefined();
  });

  it('swaps the style when the app theme changes and repaints the new one', () => {
    let dark = true;
    let changed = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('document', { documentElement: { classList: { contains: () => dark } } });
    vi.stubGlobal('MutationObserver', class { constructor(fn: () => void) { changed = fn; } observe() {} disconnect = disconnect; });
    const map = fakeMap();
    const ready = vi.fn();
    const stop = followAppTheme(map as any, 'dark', ready);
    changed();
    expect(map.setStyle).not.toHaveBeenCalled();
    dark = false;
    changed();
    expect(map.setStyle).toHaveBeenCalledWith(mapStyleUrl('light'), { diff: false });
    map.handlers.get('style.load')!();
    expect(map.setPaintProperty).toHaveBeenCalledWith('land', 'background-color', MAP_PALETTES.light.land);
    expect(ready).toHaveBeenCalledTimes(1);
    stop();
    expect(disconnect).toHaveBeenCalled();
    expect(map.handlers.has('style.load')).toBe(false);
  });
});
