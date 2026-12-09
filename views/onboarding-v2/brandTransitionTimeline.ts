// Onboarding 2.0 (Guided Final): the one timeline for the signature hand-off from the story's final Get Started to the
// phone-number screen (Create account). Ported from the founder-approved Guided Premium prototype. Every layer reads its
// numbers from here (CSS --tx-<cue>-at/-dur), and so do the hand-off's timers (useOnboardingHandoff). Only opacity and
// transform animate.
//
//   PHASE 1 · the response              0 –  350
//     press      0     the button gives under the finger; the story's words step back
//     bloom      0     the final Ping (on the searching driver's map) flares softly
//     pulse      70    one wave of blue energy leaves the Ping and travels out across the street
//   PHASE 2 · leaving the neighborhood  350 –  800
//     drift      200   the street eases a few percent towards the Ping as it goes (the camera follows the energy)
//     veil       340   the street dissolves into ParQueen midnight (fully covered at 980)
//     atmos      340   the midnight's own light settles in place as it arrives
//   PHASE 3 · the brand reveal          800 – 1250
//     glow       640   a soft blue light gathers where the emblem will appear
//     emblem     820   the real ParQueen emblem rises into the light (no overshoot)
//     wordmark   960   the ParQueen wordmark follows, as one lockup with the emblem
//     sheen      980   one controlled light sweep crosses the emblem (all still by 1440)
//   PHASE 4 · the signature moment      1250 – 1650
//     breathe    1300  the light breathes once, slowly; nothing else moves
//     SWAP       1460  the app switches to Create account underneath, under full cover, while the brand is still. The
//                      switch is the one heavy frame of the hand-off (scene out, form in); nothing but the light is
//                      moving then, and there are 200 ms of still cover before anything lifts
//   PHASE 5 · entering ParQueen         1650 – 2400
//     lift       1660  emblem and wordmark rise gently and fade
//     unveil     1760  the midnight dissolves into the screen's own (identical) background
//     content    1800  the screen's heading and form make their one entrance, timed with the unveil
//   END          2400  the overlay leaves when its own unveil ends (useOnboardingHandoff)
//
// Reduced motion and the existing-account route use FADE: a short midnight crossfade, no pulse and no brand.
type Cue = { at: number; dur: number };
export type TransitionSpec = { cues: Record<string, Cue>; swap: number; total: number };

export const BRAND: TransitionSpec = {
  cues: {
    press: { at: 0, dur: 240 },
    bloom: { at: 0, dur: 620 },
    pulse: { at: 70, dur: 1050 },
    drift: { at: 200, dur: 900 },
    veil: { at: 340, dur: 640 },
    atmos: { at: 340, dur: 1100 },
    glow: { at: 640, dur: 720 },
    emblem: { at: 820, dur: 560 },
    wordmark: { at: 960, dur: 480 },
    sheen: { at: 980, dur: 460 },
    breathe: { at: 1300, dur: 900 },
    lift: { at: 1660, dur: 640 },
    unveil: { at: 1760, dur: 640 },
    content: { at: 1800, dur: 600 },
  },
  swap: 1460,
  total: 2400,
};

export const FADE: TransitionSpec = {
  cues: { veil: { at: 0, dur: 160 }, unveil: { at: 180, dur: 160 } },
  swap: 170,
  total: 340,
};

/** Back before the swap: the overlay lets go of the story this softly, instead of vanishing. */
export const CANCEL_FADE_MS = 260;
/** The brand overlay leaves when its own unveil ends: its clock starts when it first paints, which a slow device can
 *  delay after the tap. This timer, counted from the tap, is only the fallback (e.g. no animation event arrives). */
export const DONE_FALLBACK_MS = 700;

// The rules the choreography depends on. Checked at module load, so a retimed cue can never break them silently.
{
  const c = BRAND.cues;
  const end = (k: string) => c[k].at + c[k].dur;
  if (end('veil') > BRAND.swap) throw new Error('BRAND: swap before the street is fully covered');
  if (Math.max(end('emblem'), end('wordmark'), end('sheen')) > BRAND.swap) throw new Error('BRAND: swap while the brand is still moving');
  if (c.lift.at - BRAND.swap < 180) throw new Error('BRAND: < 180 ms of still cover after the swap');
  if (c.unveil.at < c.lift.at) throw new Error('BRAND: the midnight lifts before the brand does');
  if (end('unveil') !== BRAND.total || end('content') !== BRAND.total) throw new Error('BRAND: unveil and content must end together, at total');
  if (c.content.at < BRAND.swap) throw new Error('BRAND: content entrance before the screen exists');
  if (BRAND.total > 2500) throw new Error('BRAND: longer than 2.5 s');
  const f = FADE.cues;
  if (f.veil.at + f.veil.dur > FADE.swap || FADE.swap > f.unveil.at) throw new Error('FADE: swap outside full cover');
  if (f.unveil.at + f.unveil.dur !== FADE.total) throw new Error('FADE: total != unveil end');
}

export const txVars = (t: TransitionSpec): Record<string, string> =>
  Object.fromEntries(Object.entries(t.cues).flatMap(([k, c]) => [[`--tx-${k}-at`, `${c.at}ms`], [`--tx-${k}-dur`, `${c.dur}ms`]]));

/** The story's own part of the hand-off (press, drift), for the story stage. */
export const STORY_TX_VARS: Record<string, string> = {
  '--tx-press-dur': `${BRAND.cues.press.dur}ms`,
  '--tx-drift-at': `${BRAND.cues.drift.at}ms`,
  '--tx-drift-dur': `${BRAND.cues.drift.dur}ms`,
};
