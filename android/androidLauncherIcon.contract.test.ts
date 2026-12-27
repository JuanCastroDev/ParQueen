import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

/** SHA-256 of every icon in Capacitor's stock template. None of them may ship. */
const PLACEHOLDER_SHA256 = new Set([
  '0166fc333074c373fbd0ce6b5defd71552166165ac778121ca9c9dff6b83f0fc',
  '1ee4cd9ff371dcb2e3938097e434f6fb8731688ed7165e61fc63693ad5b2f455',
  '27ed3603010ebc278f64f8645741ab132ff517abb5308eb9df6c8e42a48956b2',
  '32baa10d2632a4417454a579f992bd640e0a3cec79321423559b2c9940de58a9',
  '40911a00922868686854a4804b93fd6e56b503664696de03f450bff690affb6d',
  '4a82bc1e9923576275869998925ce0ae021a79aa18b24a0dd87ad6b61ca85053',
  '58e78a618778926b1f6d9472a6468de878de8530970934e94aab5ba4ba08cc00',
  '6f88083b8166cc559102f7044688de7525287632ebe09ac45d001ac8bf4b3eae',
  '72b71c3581ca3b5a23b1c168d69b9d855b3f184fa079902a01f088eb4f0607d5',
  '87cb2f2ffe992652bb4fa768c73719a37b5852ab17fbf8e170e888f7a42b0761',
  'ab93096331e7cd8ec379f73f1e9adcaaa9ee1115c9f4ff10411a811fb9700174',
  'bd24fd383253bf8d43f0a81f11c071d76d1d555114376dd647cd9fb38fa0a9da',
  'bfcc1b0fa931b14bb241372c76ab4f04374b67d02363c98d9cb12edfdacdf5f3',
  'd35dbfff175b83c13ef59cf924abfc810f7b6a158595d7417c5498ea8c7c7ed1',
  'ed346eb1e3f0280f15709393705899b3ff55c20b88f4e0308006b3c33cf5fe14',
]);
const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 } as const;
const RES = new URL('./app/src/main/res/', import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, RES));

/** Minimal decoder for the 8-bit RGBA PNGs the generator writes. */
function decodeRgba(png: Buffer) {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  expect([png[24], png[25], png[28]]).toEqual([8, 6, 0]); // 8-bit, RGBA, not interlaced
  const idat: Buffer[] = [];
  for (let o = 8; o < png.length;) {
    const len = png.readUInt32BE(o);
    if (png.toString('ascii', o + 4, o + 8) === 'IDAT') idat.push(png.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? px[y * stride + x - 4] : 0;
      const b = y ? px[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y ? px[(y - 1) * stride + x - 4] : 0;
      const p = a + b - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const pred = [0, a, b, (a + b) >> 1, paeth][filter];
      px[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + pred) & 255;
    }
  }
  return { width, height, px };
}

describe('Android launcher icon', () => {
  it('never ships the stock Capacitor placeholder', () => {
    for (const dir of readdirSync(RES).filter(d => d.startsWith('mipmap-') && d !== 'mipmap-anydpi-v26')) {
      for (const file of readdirSync(new URL(`${dir}/`, RES))) {
        const sha = createHash('sha256').update(read(`${dir}/${file}`)).digest('hex');
        expect(PLACEHOLDER_SHA256.has(sha), `${dir}/${file}`).toBe(false);
      }
    }
    expect(existsSync(new URL('drawable-v24/ic_launcher_foreground.xml', RES))).toBe(false);
    expect(existsSync(new URL('drawable/ic_launcher_background.xml', RES))).toBe(false);
  });

  it('uses the iOS icon background with foreground and monochrome layers', () => {
    expect(read('values/ic_launcher_background.xml').toString()).toContain('<color name="ic_launcher_background">#071426</color>');
    for (const name of ['ic_launcher', 'ic_launcher_round']) {
      const xml = read(`mipmap-anydpi-v26/${name}.xml`).toString();
      expect(xml).toContain('<background android:drawable="@color/ic_launcher_background"/>');
      expect(xml).toContain('<foreground android:drawable="@mipmap/ic_launcher_foreground"/>');
      expect(xml).toContain('<monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>');
    }
  });

  it.each(Object.entries(DENSITIES))('has every size at %s, with the mark inside the 66dp safe zone', (name, density) => {
    for (const file of ['ic_launcher.png', 'ic_launcher_round.png']) {
      const icon = decodeRgba(read(`mipmap-${name}/${file}`));
      expect([icon.width, icon.height]).toEqual([48 * density, 48 * density]);
      const centre = (24 * density * icon.width + 2 * density) * 4;
      expect(icon.px[centre + 3]).toBe(255);
    }
    for (const file of ['ic_launcher_foreground.png', 'ic_launcher_monochrome.png']) {
      const layer = decodeRgba(read(`mipmap-${name}/${file}`));
      expect([layer.width, layer.height]).toEqual([108 * density, 108 * density]);
      const c = layer.width / 2;
      let farthest = 0;
      for (let y = 0; y < layer.height; y++) for (let x = 0; x < layer.width; x++) {
        if (layer.px[(y * layer.width + x) * 4 + 3] > 8) farthest = Math.max(farthest, Math.hypot(x + 0.5 - c, y + 0.5 - c));
      }
      expect(farthest).toBeGreaterThan(20 * density);
      expect(farthest).toBeLessThanOrEqual(33 * density);
    }
    const status = decodeRgba(read(`drawable-${name}/ic_stat_notify.png`));
    expect([status.width, status.height]).toEqual([24 * density, 24 * density]);
  });
});
