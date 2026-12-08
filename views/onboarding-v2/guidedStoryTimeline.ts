// Onboarding 2.0 (Guided Final): the one timeline for the guided street story.
// Ported unchanged from the approved prototype (docs/previews/onboarding-concepts, "Guided Final").
//
// Rule of every moment: something important moves -> the user watches; it settles -> the message appears;
// the user is ready -> they act. Camera moves and lighting changes are cues on this same timeline, and lighting only
// changes while the camera is still. All numbers are ms from the start of the moment. They reach the CSS as
// --rf-<moment>-<cue>-at / -dur (storyCssVars), and the story engine schedules the messages from `settle`.
import { signalDots, signalPath } from './sceneGeometry';

export type BeatId = 'leave' | 'ping' | 'found';
export type ShotId = 'r-opportunity' | 'r-signal' | 'r-follow' | 'r-connect';
type Cue = { at: number; dur: number };

export type BeatSpec = {
  id: BeatId;
  /** Motion cues: emitted as --rf-<beat>-<cue>-at / --rf-<beat>-<cue>-dur. */
  cues: Record<string, Cue>;
  /** Last motion of the beat has finished (ms from beat start). */
  settle: number;
  /** Camera moves within the beat (first entry at 0). */
  camera: { at: number; shot: ShotId; dur: number }[];
  /** Which pre-lit vignette is on (null = none), changed only while the camera is still. */
  light: { at: number; id: string | null }[];
};

/** A moment's message leaves this long before the next moment moves: text and motion never change together. */
export const CAPTION_EXIT = 260;
/** The message follows the settled picture by this much (a breath, so the eye lands first). */
const CAPTION_AFTER_SETTLE = 120;
/** Welcome -> story dissolve, and the delay before focus moves to newly shown content. */
export const STORY_PACING = { welcomeFade: 450, focusDelay: 40 } as const;

export const captionAt = (beat: BeatSpec, reduce: boolean): number => (reduce ? 250 : beat.settle + CAPTION_AFTER_SETTLE);

export const STORY_BEATS: readonly BeatSpec[] = [
  {
    // Moment 1 · The opportunity. Cold open on the driver (the welcome dissolves straight into this shot).
    id: 'leave',
    camera: [{ at: 0, shot: 'r-opportunity', dur: 0 }],
    light: [{ at: 0, id: 'driver' }],
    cues: {
      wake: { at: 250, dur: 700 },       // the white car wakes: headlights come up
      blink: { at: 300, dur: 760 },      // unlock chirp: amber corner lamps flash twice
      walk: { at: 520, dur: 1300 },      // the driver steps in to the open door
      spot: { at: 1500, dur: 900 },      // their parking spot is drawn on the asphalt
      phone: { at: 1950, dur: 450 },     // the phone in their hand lights up: where the action will come from
    },
    settle: 2400,
  },
  {
    // Moment 2 · The signal. Starts on the user's tap: instant feedback at the phone, then the light rises and the
    // camera follows it up to the roof, where the Ping lands and the street answers.
    id: 'ping',
    camera: [{ at: 0, shot: 'r-signal', dur: 950 }],
    light: [{ at: 0, id: null }, { at: 1000, id: 'ping' }],
    cues: {
      tap: { at: 0, dur: 420 },          // the phone flashes under the user's tap
      spark: { at: 240, dur: 720 },      // a light arcs up from the phone to the roof
      drop: { at: 880, dur: 620 },       // the Ping lands
      ripple: { at: 1360, dur: 1300 },   // a ring of light runs out across the asphalt...
      ripple2: { at: 1660, dur: 1300 },  // ...and a softer second one
      pool: { at: 1360, dur: 1600 },     // the street around the car takes on the Ping's light, then settles
      rings: { at: 1420, dur: 1200 },    // the Ping's own rings: two, then rest (no motion while reading)
      rings2: { at: 1820, dur: 1200 },
    },
    settle: 3050,
  },
  {
    // Moment 3 · The connection. The camera travels with the signal to the searching driver; their phone comes up and
    // the same Ping lands on their map; their lights answer; then the camera pulls back as the light returns along
    // the path and both Pings glow together.
    id: 'found',
    camera: [{ at: 0, shot: 'r-follow', dur: 1500 }, { at: 2700, shot: 'r-connect', dur: 1500 }],
    light: [{ at: 0, id: null }, { at: 1600, id: 'phone' }, { at: 2650, id: null }],
    cues: {
      comet: { at: 120, dur: 1450 },     // the heads-up travels up the street (trail dots light behind it)
      rx: { at: 1450, dur: 900 },        // their windshield catches the light
      phone: { at: 1550, dur: 600 },     // their phone comes up
      pin: { at: 2030, dur: 520 },       // the same Ping lands on their map
      found: { at: 2100, dur: 1100 },    // the phone's edge pulses: found
      lights: { at: 2300, dur: 800 },    // their headlights answer
      drive: { at: 2450, dur: 2000 },    // and the car eases forward
      link: { at: 3000, dur: 900 },      // light returns along the path: the two drivers are connected
      sync: { at: 3850, dur: 900 },      // both Pings glow together, once
      tags: { at: 3950, dur: 600 },      // LEAVING / LOOKING settle in beside the two drivers
    },
    settle: 4750,
  },
];

/** Opening shot (under the welcome and on Replay) and the story-complete frame (Skip, Back from Create account). */
export const OPENING_SHOT: ShotId = 'r-opportunity';
export const END_SHOT: ShotId = 'r-connect';

/** Last moment anything moves in a beat (cues and camera). Every cue is one animation run, so this is exact. */
export const lastMotion = (b: BeatSpec) =>
  Math.max(...Object.values(b.cues).map(c => c.at + c.dur), ...b.camera.map(c => c.at + c.dur));
// the rule the whole story depends on: the message never appears while something is still moving
for (const b of STORY_BEATS) {
  if (lastMotion(b) > b.settle) throw new Error(`guidedStoryTimeline: ${b.id} settles at ${b.settle} but moves until ${lastMotion(b)}`);
}

// ---------------------------------------------------------------- the path the signal travels
const SIGNAL = signalPath();
export const SIGNAL_D = SIGNAL.d;
export const SIGNAL_RETURN_D = `M${SIGNAL.p2} Q${SIGNAL.p1} ${SIGNAL.p0}`;

/** The comet's easing; the trail dots are timed against it, so each dot lights exactly as the comet passes. */
export const COMET_EASE = [0.42, 0, 0.3, 1] as const;

function bezier1D(t: number, p1: number, p2: number) {
  const u = 1 - t;
  return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t;
}
/** Time fraction at which cubic-bezier(x1,y1,x2,y2) reaches progress y (bisection). */
function timeForProgress(y: number, [x1, y1, x2, y2]: readonly number[]) {
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (bezier1D(mid, y1, y2) < y) lo = mid; else hi = mid;
  }
  return bezier1D((lo + hi) / 2, x1, x2);
}
/** Arc-length fraction of the signal path at curve parameter t (offset-distance is measured along the arc). */
function arcFraction(t: number) {
  const N = 200;
  let total = 0, upto = 0;
  let [px, py] = SIGNAL.at(0);
  for (let i = 1; i <= N; i++) {
    const [x, y] = SIGNAL.at(i / N);
    const d = Math.hypot(x - px, y - py);
    total += d;
    if (i / N <= t + 1e-9) upto += d;
    px = x; py = y;
  }
  return upto / total;
}

/** Trail dots with the moment (ms from the start of Moment 3) the comet reaches each one. */
export const TRAIL = (() => {
  const comet = STORY_BEATS[2].cues.comet;
  const ts = [0.12, 0.25, 0.38, 0.51, 0.64, 0.77, 0.89, 1];
  return signalDots().map((dot, i) => ({
    ...dot,
    at: Math.round(comet.at + timeForProgress(arcFraction(ts[i]), COMET_EASE) * comet.dur),
  }));
})();

/** The message, once its moment has settled: headline first, the supporting line a breath later, then the action.
 *  The action only accepts a tap once it is fully in (`cta + ctaIn`), so a fast double tap can't skip a moment. The
 *  invitation (the phone and the button breathe together, twice) waits until the words have had time to be read. */
export const STORY_MESSAGE = { sub: 300, cta: 650, ctaIn: 420, invite: 2200, inviteDur: 1600 } as const;

/** Every timing as a CSS custom property on the stage: the animations in onboardingGuided.css read these only. */
export const storyCssVars = (): Record<string, string> => {
  const vars: Record<string, string> = {};
  for (const b of STORY_BEATS) {
    for (const [name, cue] of Object.entries(b.cues)) {
      vars[`--rf-${b.id}-${name}-at`] = `${cue.at}ms`;
      vars[`--rf-${b.id}-${name}-dur`] = `${cue.dur}ms`;
    }
  }
  for (const [k, v] of Object.entries(STORY_MESSAGE)) vars[`--rf-msg-${k}`] = `${v}ms`;
  vars['--rf-comet-ease'] = `cubic-bezier(${COMET_EASE.join(',')})`;
  return vars;
};
