// Onboarding 2.0 (Guided Final): the one timeline for the branded hand-off from the story to Create account.
// Ported unchanged from the approved prototype.
//
//   0      Get Started: the final Ping (on the searching driver's map) sends out one blue pulse
//   100    the street dissolves into the ParQueen midnight (the welcome's own background)
//   300    a soft light gathers; 340 the ParQueen logo emerges inside it and settles (by 760)
//   600    the street is fully covered (since 550): the app switches to Create account underneath (one navigation,
//          once). The switch is the one heavy frame of the hand-off (scene out, form in), so it happens under full
//          cover while the logo is all but still, with >= 200 ms of slack before anything lifts
//   820    the logo and the midnight lift together; the phone-number screen's own entrance plays as they go
//   1140   done
//
// The same numbers reach the CSS (--tx-<cue>-at/-dur) and the hand-off's timers (useOnboardingHandoff). Reduced motion uses FADE: a short
// midnight crossfade, no pulse and no logo.
type Cue = { at: number; dur: number };
type TransitionSpec = { cues: Record<string, Cue>; swap: number; total: number };

export const BRAND: TransitionSpec = {
  cues: {
    press: { at: 0, dur: 160 },     // the panel's words step back under the tap
    pulse: { at: 0, dur: 650 },     // one expanding ring from the final Ping
    veil: { at: 100, dur: 450 },    // the street dissolves into midnight
    glow: { at: 300, dur: 520 },    // the light the logo appears in
    logo: { at: 340, dur: 420 },    // the logo emerges and settles
    reveal: { at: 820, dur: 320 },  // logo and midnight lift; the account screen shows
  },
  swap: 600,
  total: 1140,
};

export const FADE: TransitionSpec = {
  cues: { press: { at: 0, dur: 0 }, pulse: { at: 0, dur: 0 }, veil: { at: 0, dur: 160 }, glow: { at: 0, dur: 0 }, logo: { at: 0, dur: 0 }, reveal: { at: 180, dur: 160 } },
  swap: 170,
  total: 340,
};

// the hand-off happens only under full cover, and the logo has settled before anything lifts
for (const [name, t] of [['BRAND', BRAND], ['FADE', FADE]] as const) {
  const { veil, logo, reveal } = t.cues;
  if (veil.at + veil.dur > t.swap) throw new Error(`${name}: swap at ${t.swap} before the veil is opaque`);
  if (t.swap > reveal.at) throw new Error(`${name}: reveal at ${reveal.at} before the swap`);
  if (name === 'BRAND' && reveal.at - t.swap < 200) throw new Error(`${name}: < 200 ms between the swap and the reveal`);
  if (logo.at + logo.dur > reveal.at) throw new Error(`${name}: the logo is still moving when the reveal starts`);
  if (reveal.at + reveal.dur !== t.total) throw new Error(`${name}: total ${t.total} != reveal end`);
}

export const txVars = (t: TransitionSpec): Record<string, string> =>
  Object.fromEntries(Object.entries(t.cues).flatMap(([k, c]) => [[`--tx-${k}-at`, `${c.at}ms`], [`--tx-${k}-dur`, `${c.dur}ms`]]));
