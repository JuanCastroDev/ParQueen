// Onboarding 2.0 (Guided Final): a camera over the unchanged 390 x 600 neighborhood art.
// A shot is a rectangle of the scene that must be in view, plus how far the camera may push in. The camera fits the
// rectangle into the free screen region (above the story panel, below the header) and never shows past the art's edges.
// No shot zooms in past the opening shot (opportunity), where the scene is mounted. The street is a bitmap sized for that
// shot (scripts/render-onboarding-street.mjs), so every later shot only resamples it down. Chrome still re-rasterised the
// street as an SVG when the scale changed, which cost 60-120 ms of GPU work per change on a Galaxy S20.
import { SCENE_WIDTH } from './sceneGeometry';
import { ART_BOTTOM } from './onboardingV2Layout';
import type { ShotId } from './guidedStoryTimeline';

type Rect = readonly [x0: number, y0: number, x1: number, y1: number];
/** bias: where the rectangle's centre sits in the free region, 0 = top, 0.5 = centre, 1 = bottom. Subjects sit low,
 *  close to the message under them, so the eye travels as little as possible. */
type Shot = { rect: Rect; maxZoom: number; bias?: number };
export type Region = { top: number; bottom: number; left: number; right: number };
export type Camera = { k: number; tx: number; ty: number };

export const SHOTS: Record<ShotId, Shot> = {
  /** Cold open on the departing driver: the driver, the open door, the car's lamps and its parking spot. */
  'r-opportunity': { rect: [40, 350, 214, 496], maxZoom: 1.75, bias: 0.64 },
  /** The light rises from the phone to the roof: Ping, car and the asphalt around it (for the ripple). */
  'r-signal': { rect: [22, 300, 222, 500], maxZoom: 1.55, bias: 0.6 },
  /** Following the signal up the street: where it came from (the Ping) and where it lands (the searching driver). */
  'r-follow': { rect: [78, 188, 330, 362], maxZoom: 1.45, bias: 0.52 },
  /** The connection: both drivers in one frame. */
  'r-connect': { rect: [0, 192, 390, 505], maxZoom: 1 },
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function fitShot(shot: Shot, H: number, region: Region): Camera {
  const rw = Math.max(1, region.right - region.left);
  const rh = Math.max(1, region.bottom - region.top);
  const base = rw / SCENE_WIDTH;                          // the art always spans the region's full width
  const [x0, y0, x1, y1] = shot.rect;
  const k = clamp(Math.min(rw / (x1 - x0), rh / (y1 - y0)), base, base * shot.maxZoom);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const tx = clamp((region.left + region.right) / 2 - cx * k, Math.min(0, region.right - SCENE_WIDTH * k), region.left);
  // when the rectangle is taller than the region, keep its top (the phone / Ping) in view rather than its centre
  const biased = region.top + (region.bottom - region.top) * (shot.bias ?? 0.5) - cy * k;
  const centred = Math.max(region.top - y0 * k, Math.min(biased, region.bottom - y1 * k));   // rectangle stays inside
  const topKept = region.top - y0 * k;
  const want = (y1 - y0) * k > rh ? topKept : centred;
  const ty = clamp(want, H - ART_BOTTOM * k, 0);
  return { k, tx, ty };
}

export const cameraTransform = (c: Camera) => `translate(${c.tx.toFixed(2)}px, ${c.ty.toFixed(2)}px) scale(${c.k.toFixed(4)})`;

/** Scene point -> screen point for a camera. */
export const project = (c: Camera, x: number, y: number): [number, number] => [x * c.k + c.tx, y * c.k + c.ty];
