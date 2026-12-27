import { afterEach, describe, expect, it, vi } from 'vitest';
import { canPhotographSigns, MAX_IMAGE_BASE64_CHARS, prepareSignPhoto } from './signScanner';

function stubDom(width: number, height: number, encode: (w: number, q: number) => string, decode = async () => {}) {
  const drawn: Array<[number, number]> = [];
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: vi.fn() });
  vi.stubGlobal('Image', class { src = ''; naturalWidth = width; naturalHeight = height; decode = decode; });
  vi.stubGlobal('document', {
    createElement: () => {
      const canvas = {
        width: 0, height: 0,
        getContext: () => ({ drawImage: () => drawn.push([canvas.width, canvas.height]) }),
        toDataURL: (_type: string, q: number) => encode(canvas.width, q),
      };
      return canvas;
    },
  });
  return drawn;
}
const photo = new Blob([Uint8Array.from([1, 2, 3])], { type: 'image/jpeg' });
afterEach(() => vi.unstubAllGlobals());

describe('camera photo preparation', () => {
  it('redraws the photo as a JPEG no longer than 2048px on a side', async () => {
    const drawn = stubDom(4000, 3000, () => 'data:image/jpeg;base64,abc');
    expect(await prepareSignPhoto(photo)).toEqual({ ok: true, imageData: 'abc' });
    expect(drawn).toEqual([[2048, 1536]]);
  });
  it('tries a smaller size when the first is over the service limit, then gives up', async () => {
    const big = 'a'.repeat(MAX_IMAGE_BASE64_CHARS + 1);
    stubDom(4000, 3000, w => `data:image/jpeg;base64,${w > 1600 ? big : 'small'}`);
    expect(await prepareSignPhoto(photo)).toEqual({ ok: true, imageData: 'small' });
    stubDom(4000, 3000, () => `data:image/jpeg;base64,${big}`);
    expect(await prepareSignPhoto(photo)).toEqual({ ok: false, reason: 'too-large' });
  });
  it('reports an image the phone cannot decode or draw', async () => {
    stubDom(10, 10, () => '', async () => { throw new Error('bad'); });
    expect(await prepareSignPhoto(photo)).toEqual({ ok: false, reason: 'unsupported-image' });
    stubDom(10, 10, () => 'data:,');
    expect(await prepareSignPhoto(photo)).toEqual({ ok: false, reason: 'prep-failed' });
  });
  it('is offered only where a camera is in hand', () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    expect(canPhotographSigns()).toBe(false);
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    expect(canPhotographSigns()).toBe(true);
  });
});
