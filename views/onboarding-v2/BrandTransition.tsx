// Onboarding 2.0 (Guided Final): the branded hand-off from the neighborhood story to Create account.
// App renders it ABOVE the view switch (an overlay owned by the navigation, not by a screen), so the screen underneath
// can change while it is fully covered, and returning to Create account from a later step can never replay it:
//
//   the final Ping sends one pulse -> the street dissolves into the welcome's midnight -> the ParQueen logo emerges in
//   a soft light and settles -> [Create account is mounted underneath] -> logo and midnight lift together
//
// Only opacity and transform animate, on a handful of layers: the pulse ring, the midnight veil, one light, the logo.
// Timing: brandTransitionTimeline.ts (BRAND, or FADE for reduced motion and the existing-account route).
import React from 'react';
import './brandTransition.css';
import Logo from '../../assets/Parqueen_Logo.png';
import { BRAND, FADE, txVars } from './brandTransitionTimeline';

/** A point on screen (viewport px): where the final Ping is when Get Started is tapped. */
export type ScreenPoint = { x: number; y: number };

export type TransitionMode = 'brand' | 'fade';

type Props = { mode: TransitionMode; from: ScreenPoint | null; run: number };

const PULSE_SIZE = 520; // px; drawn once at full size, scaled from ~0.08 (a Ping-sized ring) outwards

export const BrandTransition = ({ mode, from, run }: Props) => {
  const vars = txVars(mode === 'brand' ? BRAND : FADE) as React.CSSProperties;
  return (
    <div key={run} className={`bt bt-${mode}`} style={vars} aria-hidden="true" data-testid="brand-transition">
      {mode === 'brand' && from && (
        <div className="bt-pulse" style={{ left: from.x - PULSE_SIZE / 2, top: from.y - PULSE_SIZE / 2, width: PULSE_SIZE, height: PULSE_SIZE }} />
      )}
      <div className="bt-veil pq-hero-midnight">
        {/* the welcome's own midnight atmosphere, so the logo returns to where the story began */}
        <div className="bt-atmos" />
        {mode === 'brand' && (
          <div className="bt-mark">
            <div className="bt-glow" />
            <img className="bt-logo" src={Logo} alt="" draggable={false} />
          </div>
        )}
      </div>
    </div>
  );
};
