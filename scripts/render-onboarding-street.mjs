// Renders the onboarding street (assets/onboarding-v2/env.svg, env-fore.svg) to the WebP bitmaps the guided scene shows.
// The SVGs stay the source art: run this again after any change to them (node scripts/render-onboarding-street.mjs).
//
// Why bitmaps: the street is ~2,000 polygons and 23 gradients. Chrome re-rasterises an SVG image whenever the camera's
// scale changes enough, and on a Galaxy S20 (DPR 4) each re-raster of the street costs 60-120 ms of GPU work, which
// showed as dropped frames on the Moment 3 pull-back and the story reveal. A bitmap is decoded once and only resampled.
//
// Size: wide enough for the closest shot (opportunity, 1.75x over a ~360 CSS px wide phone at DPR 4):
// 390 * 1.615 * 4 ~ 2520 device px. Wider DPR-4 screens (tablets) would upscale it slightly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/onboarding-v2');
const STREET_BITMAP_WIDTH = 2520;
const QUALITY = 0.92;
const LAYERS = [
  { svg: 'env.svg', out: 'env.webp', height: 600 },        // the 390 x 600 frame
  { svg: 'env-fore.svg', out: 'env-fore.webp', height: 300 }, // the 390 x 300 extension below it
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const { svg, out, height } of LAYERS) {
    const source = fs.readFileSync(path.join(dir, svg), 'utf8');
    const h = Math.round((STREET_BITMAP_WIDTH * height) / 390);
    const bytes = await page.evaluate(async ([source, w, h, q]) => {
      const img = new Image();
      img.src = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml' }));
      await img.decode();
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      const blob = await canvas.convertToBlob({ type: 'image/webp', quality: q });
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    }, [source, STREET_BITMAP_WIDTH, h, QUALITY]);
    fs.writeFileSync(path.join(dir, out), Buffer.from(bytes));
    console.log(`${out}: ${STREET_BITMAP_WIDTH} x ${h}, ${bytes.length} bytes`);
  }
} finally {
  await browser.close();
}
