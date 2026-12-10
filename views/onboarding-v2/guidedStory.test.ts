// Onboarding 2.0 (Guided Final): the approved timelines, camera and size classes, pinned.
import { describe, expect, it } from 'vitest';
import { ART_BOTTOM, baseLayout } from './onboardingV2Layout';
import { CAPTION_EXIT, END_SHOT, OPENING_SHOT, STORY_BEATS, STORY_MESSAGE, captionAt, lastMotion, storyCssVars } from './guidedStoryTimeline';
import { SHOTS, fitShot, project, type Region } from './guidedCamera';
import { BRAND, FADE, txVars } from './brandTransitionTimeline';
import { SCENE_ANCHORS, SCENE_WIDTH, signalDots, signalPath } from './sceneGeometry';

describe('guided story timeline (Guided Final)', () => {
  it('three moments, in order, each waiting for the tap', () => {
    expect(STORY_BEATS.map(b => b.id)).toEqual(['leave', 'ping', 'found']);
    expect(STORY_BEATS.map(b => b.settle)).toEqual([2400, 3050, 4750]);
    expect(CAPTION_EXIT).toBe(260);
    expect(STORY_MESSAGE).toMatchObject({ cta: 650, ctaIn: 420 });
    expect(OPENING_SHOT).toBe('r-opportunity');
    expect(END_SHOT).toBe('r-connect');
  });

  it('a message never appears while anything still moves; reduced motion shows it at once', () => {
    for (const b of STORY_BEATS) {
      expect(lastMotion(b)).toBeLessThanOrEqual(b.settle);
      expect(captionAt(b, false)).toBe(b.settle + 120);
      expect(captionAt(b, true)).toBe(250);
    }
  });

  it('lighting changes only while the camera is still', () => {
    for (const b of STORY_BEATS) {
      for (const l of b.light.slice(1)) {
        for (const c of b.camera) expect(l.at >= c.at + c.dur || l.at < c.at).toBe(true);
      }
    }
  });

  it('every cue reaches the CSS', () => {
    const vars = storyCssVars();
    for (const b of STORY_BEATS) {
      for (const [k, c] of Object.entries(b.cues)) {
        expect(vars[`--rf-${b.id}-${k}-at`]).toBe(`${c.at}ms`);
        expect(vars[`--rf-${b.id}-${k}-dur`]).toBe(`${c.dur}ms`);
      }
    }
  });
});

describe('branded hand-off timeline', () => {
  it('keeps the approved 2400 ms signature hand-off, switching screens at 1460 ms under full, still cover', () => {
    const c = BRAND.cues;
    const end = (k: string) => c[k].at + c[k].dur;
    expect(BRAND.total).toBe(2400);
    expect(BRAND.total).toBeLessThanOrEqual(2500);
    expect(BRAND.swap).toBe(1460);
    expect(end('veil')).toBeLessThanOrEqual(BRAND.swap);
    expect(Math.max(end('emblem'), end('wordmark'), end('sheen'))).toBeLessThanOrEqual(BRAND.swap);
    expect(c.lift.at - BRAND.swap).toBeGreaterThanOrEqual(180);
    expect(end('unveil')).toBe(BRAND.total);
    expect(end('content')).toBe(BRAND.total);
    expect(c.content.at).toBeGreaterThanOrEqual(BRAND.swap);
  });

  it('reduced motion: a 340 ms crossfade with no pulse and no brand', () => {
    expect(FADE.total).toBe(340);
    expect(FADE.swap).toBe(170);
    expect(Object.keys(FADE.cues).sort()).toEqual(['unveil', 'veil']);
  });

  it('every cue reaches the CSS', () => {
    expect(txVars(BRAND)).toMatchObject({ '--tx-pulse-at': '70ms', '--tx-pulse-dur': '1050ms', '--tx-unveil-at': '1760ms', '--tx-unveil-dur': '640ms' });
    for (const k of Object.keys(BRAND.cues)) expect(txVars(BRAND)).toHaveProperty(`--tx-${k}-dur`);
  });
});

describe('guided camera', () => {
  const SIZES = [[320, 568], [360, 640], [360, 712], [390, 844], [412, 915]] as const;
  const portrait = (w: number, h: number, panel: number): Region => ({ top: 24 + 44 + 6, bottom: h - panel, left: 0, right: w });

  it('every shot covers the full width and never shows past the art', () => {
    for (const [w, h] of SIZES) {
      for (const id of Object.keys(SHOTS) as (keyof typeof SHOTS)[]) {
        const c = fitShot(SHOTS[id], h, portrait(w, h, 260));
        expect(c.k).toBeGreaterThanOrEqual(w / SCENE_WIDTH - 1e-9);
        expect(c.tx).toBeLessThanOrEqual(0);
        expect(c.tx + SCENE_WIDTH * c.k).toBeGreaterThanOrEqual(w - 0.01);
        expect(c.ty).toBeLessThanOrEqual(0);
        expect(c.ty + ART_BOTTOM * c.k).toBeGreaterThanOrEqual(h - 0.01);
      }
    }
  });

  it('no shot zooms in past the opening shot the scene is mounted at (the street layer is only ever scaled down)', () => {
    for (const [w, h] of SIZES) {
      for (const panel of [200, 260, 320, 380]) {
        const k = (['r-opportunity', 'r-signal', 'r-follow', 'r-connect'] as const).map(id => fitShot(SHOTS[id], h, portrait(w, h, panel)).k);
        for (let i = 1; i < k.length; i++) expect(k[i]).toBeLessThanOrEqual(k[0] + 1e-9);
        expect(k[3]).toBeLessThanOrEqual(Math.min(...k) + 1e-9);   // the connection frame is the widest
      }
    }
  });

  it('project maps scene points through the camera', () => {
    expect(project({ k: 2, tx: -10, ty: -20 }, 5, 15)).toEqual([0, 10]);
  });
});

describe('stage size classes', () => {
  it('classifies sizes', () => {
    expect(baseLayout(390, 844)).toMatchObject({ land: false, short: false, tiny: false });
    expect(baseLayout(360, 712)).toMatchObject({ land: false, short: true, tiny: false });
    expect(baseLayout(320, 568)).toMatchObject({ land: false, short: true, tiny: true });
    expect(baseLayout(800, 360)).toMatchObject({ land: true, short: false, tiny: false });
  });
});

describe('scene geometry', () => {
  it('the cyan signal runs from the Ping toward the discovery phone', () => {
    expect(signalPath().d.startsWith('M')).toBe(true);
    const dots = signalDots();
    expect(dots).toHaveLength(8);
    const last = dots[dots.length - 1];
    const ph = SCENE_ANCHORS.phone;
    expect(last.x).toBeGreaterThan(SCENE_ANCHORS.pingTip[0]);
    expect(last.y).toBeLessThanOrEqual(ph.y + ph.h + 20);
  });
});
