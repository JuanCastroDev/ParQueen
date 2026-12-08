// Onboarding 2.0 (Guided Final): the signature hand-off from the neighborhood story to Create account.
// App renders it ABOVE the view switch (an overlay owned by the navigation, not by a screen), so the screen underneath
// can change while it is fully covered, and returning to Create account from a later step can never replay it:
//
//   the final Ping flares and sends one wave -> the street dissolves into ParQueen midnight -> the real emblem rises in
//   a soft light, the wordmark follows, one light sweep -> a still, breathing moment [Create account is mounted
//   underneath] -> the brand lifts and the midnight dissolves into the phone-number screen
//
// Every animated property is opacity or transform; motions that need different curves sit on their own nested layer
// (no keyframe segment ever restarts an easing mid-motion). Timing: brandTransitionTimeline.ts (BRAND, or FADE for
// reduced motion and the existing-account route: the midnight crossfade alone).
import React from 'react';
import './brandTransition.css';
import Logo from '../../assets/Parqueen_Logo.png';
import { BRAND, FADE, txVars } from './brandTransitionTimeline';

/** A point on screen (viewport px): where the final Ping is when Get Started is tapped. */
export type ScreenPoint = { x: number; y: number };

export type TransitionMode = 'brand' | 'fade';

type Props = {
  mode: TransitionMode;
  from: ScreenPoint | null;
  run: number;
  /** Back before the swap: the overlay fades away (CANCEL_FADE_MS) instead of vanishing. */
  cancelling?: boolean;
  /** The midnight has fully lifted, on the overlay's own animation clock. */
  onDone?: () => void;
};

const PULSE_SIZE = 640; // px: the wave is drawn once at full size and scaled out from a Ping-sized ring
const BLOOM_SIZE = 200; // px: the soft flare around the Ping
const BRAND_VARS = txVars(BRAND) as React.CSSProperties;
const FADE_VARS = txVars(FADE) as React.CSSProperties;

export const BrandTransition = ({ mode, from, run, cancelling = false, onDone }: Props) => (
  <div key={run} className={`bt bt-${mode}${cancelling ? ' bt-cancel' : ''}`} style={mode === 'brand' ? BRAND_VARS : FADE_VARS}
    aria-hidden="true" data-testid="brand-transition">
    {mode === 'brand' && from && (
      <>
        <div className="bt-bloom" style={{ left: from.x - BLOOM_SIZE / 2, top: from.y - BLOOM_SIZE / 2, width: BLOOM_SIZE, height: BLOOM_SIZE }} />
        <div className="bt-pulse" style={{ left: from.x - PULSE_SIZE / 2, top: from.y - PULSE_SIZE / 2, width: PULSE_SIZE, height: PULSE_SIZE }}>
          <div className="bt-pulse-ring" />
        </div>
      </>
    )}
    <div className="bt-veil pq-hero-midnight"
      onAnimationEnd={e => { if (e.target === e.currentTarget && e.animationName === 'bt-out') onDone?.(); }}>
      {/* the welcome's own midnight atmosphere, so the brand returns to where the story began */}
      <div className="bt-atmos" />
      {mode === 'brand' && (
        <div className="bt-lockup">
          <div className="bt-mark">
            <div className="bt-glow"><div className="bt-glow-breathe" /></div>
            <div className="bt-emblem">
              <div className="bt-emblem-fade">
                <img src={Logo} alt="" draggable={false} />
                <div className="bt-sheen" style={{ WebkitMaskImage: `url(${Logo})`, maskImage: `url(${Logo})` }}>
                  <div className="bt-sheen-band" />
                </div>
              </div>
            </div>
          </div>
          <div className="bt-word"><div className="bt-wordmark">ParQueen</div></div>
        </div>
      )}
    </div>
  </div>
);
