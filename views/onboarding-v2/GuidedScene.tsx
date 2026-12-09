// Onboarding 2.0 (Guided Final): the frozen street art and the production Ping, with the story's light layers drawn
// around it (ported unchanged from the approved prototype):
//   ground (under the cars):  the parking spot, headlight wash, the Ping's ripple and pool of light on the asphalt
//   cars:                      departing car, driver, door; the searching car in a group that can ease forward with
//                              its phone, windshield glint and headlights
//   top:                       lamps, the phone in the departing driver's hand, the trail, the two Pings' sync rings
//   movers:                    small lights that travel along paths (CSS offset-path in scene px)
// Every animation is a class on the stage (b1..b3, done-N) reading its timing from guidedStoryTimeline.ts.
import React, { type CSSProperties } from 'react';
// The street is shown as bitmaps rendered from env.svg / env-fore.svg (scripts/render-onboarding-street.mjs): as SVG,
// every camera zoom re-rasterised ~2,000 polygons, which dropped frames on the S20.
import envArt from '../../assets/onboarding-v2/env.webp';
import envForeArt from '../../assets/onboarding-v2/env-fore.webp';
import departCarSvg from '../../assets/onboarding-v2/depart-car.svg';
import driverSvg from '../../assets/onboarding-v2/driver.svg';
import departDoorSvg from '../../assets/onboarding-v2/depart-door.svg';
import searchCarSvg from '../../assets/onboarding-v2/search-car.svg';
import { PARQUEEN_MARK_PATH, PARQUEEN_MARK_TRANSFORM, PIN_PATH } from '../street-parking/parqueenMark';
import { PING_HEIGHT, PING_WIDTH, SCENE_ANCHORS } from './sceneGeometry';
import { SIGNAL_D, SIGNAL_RETURN_D, TRAIL } from './guidedStoryTimeline';

const A = SCENE_ANCHORS;

/** Scene points the refined light is drawn around (scene px; measured on the frozen art). */
export const RF_POINTS = {
  /** The phone in the departing driver's hand. */
  hand: [164, 382] as const,
  /** The white car's headlights. */
  headlights: [[49, 460], [112, 460]] as const,
  /** The Ping's head (the round part of the pin) when it has landed. */
  pingHead: [A.pingTip[0], A.pingTip[1] - PING_HEIGHT + 19 * (PING_WIDTH / 40)] as const,
  /** The red car's headlights, and the point it eases forward around. */
  redLights: [[243, 327], [275, 327]] as const,
  redCar: [259, 310] as const,
  /** Middle of the map on the searching driver's phone (where the mini Ping lands). */
  phoneMap: [A.phone.x + A.phone.w / 2, A.phone.y + 36] as const,
};
const P = RF_POINTS;

/** The spark's arc: from the phone in the driver's hand up to just above the roof, where the Ping drops in. */
const SPARK_D = `M${P.hand[0]},${P.hand[1] - 2} C${P.hand[0] + 4},${P.hand[1] - 40} ${A.pingTip[0] + 30},${P.pingHead[1] - 44} ${A.pingTip[0]},${P.pingHead[1] - 26}`;

/** The Ping mark used inline in copy and on the first moment's action. */
export const LeaveIntentIcon = () => (
  <svg width={16} height={18} viewBox="0 0 40 46" aria-hidden="true" focusable="false">
    <path d={PIN_PATH} fill="#1e75ff" />
    <g transform={PARQUEEN_MARK_TRANSFORM}><path d={PARQUEEN_MARK_PATH} fill="#fff" fillRule="evenodd" /></g>
  </svg>
);

const ProductionPin = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 40 46" aria-hidden="true" focusable="false">
    <path d={PIN_PATH} fill="#1e75ff" stroke="rgba(255,255,255,0.25)" strokeWidth={0.5} />
    <g transform={PARQUEEN_MARK_TRANSFORM}><path d={PARQUEEN_MARK_PATH} fill="#ffffff" fillRule="evenodd" /></g>
  </svg>
);

const Ground = () => {
  const H = A.halo;
  return (
    <svg className="fx rf-ground" viewBox="0 0 390 600" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id="rf-beamG" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="rgba(255,246,222,0.34)" />
          <stop offset="1" stopColor="rgba(255,246,222,0)" />
        </radialGradient>
        <radialGradient id="rf-poolG" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="rgba(56,189,248,0.34)" />
          <stop offset="0.55" stopColor="rgba(30,117,255,0.14)" />
          <stop offset="1" stopColor="rgba(30,117,255,0)" />
        </radialGradient>
        <radialGradient id="rf-spotG" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0.6" stopColor="rgba(56,189,248,0)" />
          <stop offset="1" stopColor="rgba(56,189,248,0.16)" />
        </radialGradient>
      </defs>
      {/* the white car's headlights on the asphalt in front of it */}
      <ellipse className="rf-beam" cx={80} cy={506} rx={66} ry={14} fill="url(#rf-beamG)" />
      {/* their parking spot: a quiet outline on the ground, drawn once */}
      <ellipse className="rf-spotfill" cx={H.cx} cy={H.cy + 4} rx={H.rx * 1.08} ry={H.ry * 1.08} fill="url(#rf-spotG)" />
      <ellipse className="rf-spotline" cx={H.cx} cy={H.cy + 4} rx={H.rx * 1.08} ry={H.ry * 1.08} fill="none" stroke="rgba(125,211,252,0.7)" strokeWidth={1.4} pathLength={1} />
      {/* the Ping's light on the street */}
      <ellipse className="rf-pool" cx={H.cx} cy={H.cy} rx={H.rx * 1.9} ry={H.ry * 1.9} fill="url(#rf-poolG)" />
      <ellipse className="rf-ripple" cx={H.cx} cy={H.cy + 4} rx={H.rx} ry={H.ry} fill="none" stroke="rgba(125,211,252,0.9)" strokeWidth={1.6} />
      <ellipse className="rf-ripple2" cx={H.cx} cy={H.cy + 4} rx={H.rx} ry={H.ry} fill="none" stroke="rgba(96,165,250,0.7)" strokeWidth={1.2} />
    </svg>
  );
};

/** The searching driver: car, phone and lights move together when the car eases forward. */
const Searcher = () => {
  const { x: X, y: Y, w: PWd, h: PHt } = A.phone;
  const [mx, my] = P.phoneMap;
  const [gx, gy] = A.redGlass;
  return (
    <div className="rf-drive" style={{ transformOrigin: `${P.redCar[0]}px ${P.redCar[1]}px` }}>
      <svg className="fx" viewBox="0 0 390 600" aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id="rf-redBeamG" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="rgba(255,246,222,0.32)" />
            <stop offset="1" stopColor="rgba(255,246,222,0)" />
          </radialGradient>
        </defs>
        <ellipse className="rf-redbeam" cx={259} cy={356} rx={40} ry={10} fill="url(#rf-redBeamG)" />
      </svg>
      <img className="rf-search" src={searchCarSvg} alt="" aria-hidden="true" data-layer="searching-car" draggable={false} />
      <svg className="fx" viewBox="0 0 390 600" aria-hidden="true" focusable="false">
        <defs>
          <radialGradient id="rf-rxG" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="rgba(56,189,248,0.75)" />
            <stop offset="1" stopColor="rgba(56,189,248,0)" />
          </radialGradient>
          <radialGradient id="rf-hlG" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="rgba(255,250,235,0.95)" />
            <stop offset="0.35" stopColor="rgba(255,240,205,0.45)" />
            <stop offset="1" stopColor="rgba(255,240,205,0)" />
          </radialGradient>
        </defs>
        <ellipse className="rf-rx" cx={gx} cy={gy} rx={16} ry={6} fill="url(#rf-rxG)" />
        {P.redLights.map(([x, y]) => <circle key={x} className="rf-redlight" cx={x} cy={y} r={11} fill="url(#rf-hlG)" />)}
        {/* their phone: the same Ping on the map (in-app, not a push notification) */}
        <g className="rf-disc">
          <path d={`M${X + PWd / 2 - 6},${Y + PHt - 1} L${X + PWd / 2 + 6},${Y + PHt - 1} L${A.cueBase[0]},${A.cueBase[1] + 1} Z`} fill="rgba(56,189,248,0.75)" />
          <rect className="rf-found" x={X - 4} y={Y - 4} width={PWd + 8} height={PHt + 8} rx={11} fill="none" stroke="#38bdf8" strokeWidth={2} />
          <rect x={X - 2} y={Y - 2} width={PWd + 4} height={PHt + 4} rx={10} fill="rgba(56,189,248,0.22)" />
          <rect x={X} y={Y} width={PWd} height={PHt} rx={8} fill="#091728" stroke="rgba(186,230,253,0.85)" strokeWidth={1.5} />
          <rect x={X + 3} y={Y + 7} width={PWd - 6} height={PHt - 14} rx={4} fill="#12305a" />
          <path d={`M${X + 3},${Y + 22} H${X + PWd - 3} M${X + 3},${Y + 54} H${X + PWd - 3} M${X + 14},${Y + 7} V${Y + PHt - 7} M${X + 30},${Y + 7} V${Y + PHt - 7}`} stroke="rgba(147,197,253,0.35)" strokeWidth={2.2} />
          <rect x={X + PWd / 2 - 6} y={Y + 2.6} width={12} height={1.8} rx={0.9} fill="rgba(255,255,255,0.35)" />
          <circle className="rf-sync rf-sync-b" cx={mx} cy={my - 8} r={9} fill="none" stroke="#7dd3fc" strokeWidth={1.6} />
          <g className="rf-minipin">
            <g transform={`translate(${mx - 8.4} ${my - 19.3}) scale(0.42)`}>
              <path d={PIN_PATH} fill="#1e75ff" stroke="rgba(255,255,255,0.5)" strokeWidth={1} />
              <g transform={PARQUEEN_MARK_TRANSFORM}><path d={PARQUEEN_MARK_PATH} fill="#fff" fillRule="evenodd" /></g>
            </g>
          </g>
        </g>
      </svg>
    </div>
  );
};

const Top = () => {
  const [hx, hy] = P.hand;
  const [px, py] = P.pingHead;
  return (
    <svg className="fx rf-top" viewBox="0 0 390 600" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id="rf-whiteG" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="rgba(255,252,240,0.95)" />
          <stop offset="0.4" stopColor="rgba(255,244,214,0.4)" />
          <stop offset="1" stopColor="rgba(255,244,214,0)" />
        </radialGradient>
        <radialGradient id="rf-ambG" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="rgba(255,179,71,0.9)" />
          <stop offset="1" stopColor="rgba(255,179,71,0)" />
        </radialGradient>
        <radialGradient id="rf-handG" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="rgba(186,230,253,0.95)" />
          <stop offset="0.45" stopColor="rgba(56,189,248,0.45)" />
          <stop offset="1" stopColor="rgba(56,189,248,0)" />
        </radialGradient>
      </defs>
      {P.headlights.map(([x, y]) => <circle key={x} className="rf-wake" cx={x} cy={y} r={13} fill="url(#rf-whiteG)" />)}
      {A.amber.map(([x, y]) => <circle key={x} className="rf-blink" cx={x} cy={y} r={15} fill="url(#rf-ambG)" />)}
      {/* the phone in the departing driver's hand: where the action comes from */}
      <circle className="rf-hand" cx={hx} cy={hy} r={11} fill="url(#rf-handG)" />
      <circle className="rf-tap" cx={hx} cy={hy} r={10} fill="none" stroke="#e0f2fe" strokeWidth={2} />
      {/* the path the heads-up took: faint, and lit dot by dot as the comet passes */}
      <path className="rf-trail-line" d={SIGNAL_D} fill="none" stroke="rgba(56,189,248,0.5)" strokeWidth={1.4} strokeLinecap="round" strokeDasharray="2 5" />
      <path className="rf-link-line" d={SIGNAL_D} fill="none" stroke="rgba(125,211,252,0.85)" strokeWidth={2.2} strokeLinecap="round" />
      {TRAIL.map(dot => (
        <g key={dot.index} className="rf-trail-dot" style={{ '--t': `${dot.at}ms` } as CSSProperties}>
          <circle cx={dot.x} cy={dot.y} r={dot.glowR} fill={`rgba(56,189,248,${dot.glowAlpha})`} />
          <circle cx={dot.x} cy={dot.y} r={dot.r} fill="#bae6fd" />
        </g>
      ))}
      <circle className="rf-sync rf-sync-a" cx={px} cy={py} r={22} fill="none" stroke="#7dd3fc" strokeWidth={1.8} />
    </svg>
  );
};

type Props = { altText: string; transform: string };

export const GuidedScene = ({ altText, transform }: Props) => (
  <div className="scene" style={{ transform }} data-testid="rf-scene">
    <div className="art" role="img" aria-label={altText}>
      <img src={envArt} alt="" aria-hidden="true" data-layer="environment" draggable={false} decoding="async" />
      <img className="layer-fore" src={envForeArt} alt="" aria-hidden="true" data-layer="environment-foreground" draggable={false} decoding="async" />
      <Ground />
      <img src={departCarSvg} alt="" aria-hidden="true" data-layer="departing-car" draggable={false} />
      <img className="rf-driver" src={driverSvg} alt="" aria-hidden="true" data-layer="driver" draggable={false} />
      <img src={departDoorSvg} alt="" aria-hidden="true" data-layer="departing-door" draggable={false} />
      <Searcher />
      <Top />
      <div className="rf-movers" aria-hidden="true">
        <span className="rf-spark" style={{ offsetPath: `path('${SPARK_D}')` }} />
        <span className="rf-comet" style={{ offsetPath: `path('${SIGNAL_D}')` }} />
        <span className="rf-return" style={{ offsetPath: `path('${SIGNAL_RETURN_D}')` }} />
      </div>
      <div className="ping rf-ping" aria-hidden="true" style={{ left: A.pingTip[0] - PING_WIDTH / 2, top: A.pingTip[1] - PING_HEIGHT }} data-testid="rf-ping">
        <span className="tip" /><span className="pulse rf-r1" /><span className="pulse rf-r2" />
        <ProductionPin className="pin" />
      </div>
    </div>
  </div>
);
