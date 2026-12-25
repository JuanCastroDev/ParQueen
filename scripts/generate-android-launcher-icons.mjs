// Renders every Android launcher icon from the approved ParQueen artwork. Nothing is redrawn:
//   - legacy square/round icons are the approved iOS icon, resized and masked;
//   - the adaptive foreground and monochrome layers are the transparent logo, resized;
//   - the status-bar icon is the brand's simplified pin (the crown is illegible at 24dp).
// Run: node scripts/generate-android-launcher-icons.mjs   (uses sharp from functions/node_modules)
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sharp = createRequire(join(ROOT, 'functions', 'package.json'))('sharp');
const RES = join(ROOT, 'android', 'app', 'src', 'main', 'res');
const IOS_ICON = join(ROOT, 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png');
const LOGO = join(ROOT, 'assets/Parqueen_Logo.png');
const PIN = join(ROOT, 'assets/Parqueen_Pin.png');

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
/** Radius, in dp, of the circle around the mark: the iOS icon's proportions, well inside the 33dp safe zone. */
const MARK_RADIUS_DP = 28;

const mask = (px, radius) => Buffer.from(
  `<svg width="${px}" height="${px}"><rect width="${px}" height="${px}" rx="${radius}" ry="${radius}"/></svg>`,
);

/** Artwork cropped to its visible pixels, plus the radius (in source px) of the circle that encloses it. */
async function loadMark(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let [x0, y0, x1, y1] = [info.width, info.height, 0, 0];
  const visible = [];
  for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
    if (data[(y * info.width + x) * 4 + 3] < 8) continue;
    visible.push([x, y]);
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const width = x1 - x0 + 1;
  const height = y1 - y0 + 1;
  const [cx, cy] = [x0 + width / 2, y0 + height / 2];
  const radius = visible.reduce((max, [x, y]) => Math.max(max, Math.hypot(x + 0.5 - cx, y + 0.5 - cy)), 0);
  const png = await sharp(file).ensureAlpha().extract({ left: x0, top: y0, width, height }).png().toBuffer();
  return { png, width, height, radius };
}

/** The mark centred on a transparent square, optionally flattened to a white silhouette. */
async function centred(mark, size, scale, white) {
  const height = Math.round(mark.height * scale);
  const width = Math.round(mark.width * scale);
  let img = await sharp(mark.png).resize(width, height, { fit: 'fill' }).png().toBuffer();
  if (white) {
    const alpha = await sharp(img).ensureAlpha().extractChannel('alpha').raw().toBuffer();
    img = await sharp({ create: { width, height, channels: 3, background: '#ffffff' } })
      .joinChannel(alpha, { raw: { width, height, channels: 1 } }).png().toBuffer();
  }
  return sharp({ create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: img, left: Math.round((size - width) / 2), top: Math.round((size - height) / 2) }])
    .png({ compressionLevel: 9 });
}

const mark = await loadMark(LOGO);
const pin = await loadMark(PIN);
for (const [name, density] of Object.entries(DENSITIES)) {
  const mipmap = join(RES, `mipmap-${name}`);
  const drawable = join(RES, `drawable-${name}`);
  mkdirSync(drawable, { recursive: true });

  const legacy = Math.round(48 * density);
  for (const [file, radius] of [['ic_launcher.png', legacy * 0.18], ['ic_launcher_round.png', legacy / 2]]) {
    await sharp(await sharp(IOS_ICON).resize(legacy, legacy).ensureAlpha().png().toBuffer())
      .composite([{ input: mask(legacy, radius), blend: 'dest-in' }])
      .png({ compressionLevel: 9 }).toFile(join(mipmap, file));
  }

  const layer = Math.round(108 * density);
  const scale = (MARK_RADIUS_DP * density) / mark.radius;
  await (await centred(mark, layer, scale, false)).toFile(join(mipmap, 'ic_launcher_foreground.png'));
  await (await centred(mark, layer, scale, true)).toFile(join(mipmap, 'ic_launcher_monochrome.png'));

  // Status bar icon: 24dp canvas, 20dp tall silhouette (Android tints it; only alpha counts).
  const status = Math.round(24 * density);
  await (await centred(pin, status, (20 * density) / pin.height, true)).toFile(join(drawable, 'ic_stat_notify.png'));
}
const [r, g, b] = await sharp(IOS_ICON).extract({ left: 4, top: 4, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
console.log(`iOS icon background: #${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}; mark ${mark.width}x${mark.height}, enclosing radius ${mark.radius.toFixed(1)}`);
