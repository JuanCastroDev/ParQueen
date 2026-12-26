// Onboarding 2.0 (Guided Final): the original ParQueen welcome -> Get Started dissolves into the street -> a guided,
// user-paced story in three moments, ending on Get Started:
//
//   welcome -> 1 · opportunity -> 2 · signal -> 3 · connection ("Less circling. More helping." + disclosure + Get Started)
//
// Faithful port of the approved prototype (docs/previews/onboarding-concepts, "Guided Final").
// - Skip example lands on the story-complete frame (the disclosure and Get Started).
// - Replay example replaces Skip once the story is complete.
// - Back returns to the welcome; on the welcome, the app minimizes.
// - Get Started reports where the final Ping is on screen; App plays the branded transition (BrandTransition) and opens
//   Create account.
// No intention is chosen, stored or implied anywhere in this flow.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import './onboardingV2.css';
import './onboardingGuided.css';
import Logo from '../../assets/Parqueen_Logo.png';
import { translateIn, useLang, type Lang } from '../../i18n';
import { languageSync } from '../../utils/languageSync';
import { WelcomeScreen } from './WelcomeScreen';
import { baseLayout } from './onboardingV2Layout';
import { STORY_BEATS, STORY_MESSAGE, storyCssVars, type BeatId, type ShotId } from './guidedStoryTimeline';
import { SHOTS, cameraTransform, fitShot, project, type Region } from './guidedCamera';
import { useGuidedStory, STORY_FOCUS, type StoryStart } from './useGuidedStory';
import { GuidedScene, LeaveIntentIcon, RF_POINTS } from './GuidedScene';
import type { ScreenPoint } from './BrandTransition';
import { prefersReducedMotion } from './useOnboardingHandoff';
import { STORY_TX_VARS } from './brandTransitionTimeline';

export type OnboardingV2AndroidBackHandle = { handleAndroidBack: () => 'handled' | 'minimize' };

type Props = {
  /** Get Started on the completed story. `from` = the final Ping on screen (viewport px), where the pulse starts. */
  onGetStarted: (from: ScreenPoint) => void;
  /** The welcome's existing-account route. */
  onAccount: () => void;
  androidBackRef?: React.MutableRefObject<OnboardingV2AndroidBackHandle | null>;
  /** 'end' = back from Create account: the story shown complete, nothing replays. */
  initialState?: StoryStart;
  /** The hand-off to Create account is running: the view is inert and its words have stepped back. */
  leaving?: boolean;
};

const STAGE_VARS = storyCssVars();
const LIGHTS: Record<string, { shot: ShotId; at: readonly [number, number]; rx: number; ry: number }> = {
  driver: { shot: 'r-opportunity', at: [126, 428], rx: 118, ry: 92 },
  ping: { shot: 'r-signal', at: [110, 404], rx: 124, ry: 112 },
  phone: { shot: 'r-follow', at: [254, 264], rx: 70, ry: 92 },
};
const TAGS = { leaving: { at: [194, 436] as const, align: 'left' as const }, looking: { at: [229, 318] as const, align: 'right' as const } };

/** The final Ping: the mini Ping on the searching driver's map, where it sits once their car has eased forward
 *  (the .rf-drive end transform: translate(1.5px, 7px) scale(1.025) around RF_POINTS.redCar). */
const FINAL_PING = (() => {
  const [cx, cy] = RF_POINTS.redCar;
  const [x, y] = [RF_POINTS.phoneMap[0], RF_POINTS.phoneMap[1] - 10];
  return [cx + (x - cx) * 1.025 + 1.5, cy + (y - cy) * 1.025 + 7] as const;
})();

const inert = (on: boolean) => (on ? ({ inert: '', 'aria-hidden': true, 'data-inactive': '' } as Record<string, unknown>) : {});
const IDS: BeatId[] = STORY_BEATS.map(b => b.id);

const InfoIcon = () => (
  <svg width={15} height={15} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="#38bdf8" strokeWidth={2.2} strokeLinecap="round">
    <circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 7.5v.5" />
  </svg>
);

type Moment = { h: string; sub: string; cta: string; note: string };
const momentCopy = (lang: Lang, beat: BeatId): Moment => {
  const tr = (k: string) => translateIn(lang, k);
  const n = IDS.indexOf(beat) + 1;
  if (beat === 'found') return { h: tr('onboarding_v2.m3_title'), sub: tr('onboarding_v2.m3_body'), cta: tr('onboarding.get_started'), note: '' };
  return { h: tr(`onboarding_v2.m${n}_title`), sub: tr(`onboarding_v2.m${n}_body`), cta: tr(`onboarding_v2.m${n}_action`), note: tr(`onboarding_v2.m${n}_note`) };
};
/** {braces} mark the word drawn as the Ping. */
const plain = (s: string) => s.replace(/[{}]/g, '');
const Rich = ({ text }: { text: string }) => (
  <>{text.split(/(\{[^}]+\})/).map((p, i) => (p.startsWith('{')
    ? <em key={i} className="rf-pw"><span className="rf-pw-pin" aria-hidden="true"><LeaveIntentIcon /></span>{p.slice(1, -1)}</em>
    : <React.Fragment key={i}>{p}</React.Fragment>))}</>
);

type PanelProps = {
  beat: BeatId | null; lang: Lang; complete: boolean;
  onAdvance?: () => void; onSkip?: () => void; onReplay?: () => void;
  measureRef?: React.Ref<HTMLDivElement>; measuring?: boolean;
};
const Panel = ({ beat, lang, complete, onAdvance, onSkip, onReplay, measureRef, measuring }: PanelProps) => {
  const tr = (k: string) => translateIn(lang, k);
  const idx = beat ? IDS.indexOf(beat) : 0;
  const m = momentCopy(lang, beat ?? 'leave');
  const last = beat === 'found';
  return (
    <div className="rf-panel" ref={measureRef}>
      <div className="rf-eyebrow">
        <span className="rf-ex">{tr('onboarding_v2.story_eyebrow')}</span>
        <span className="rf-ticks" role="img" aria-label={tr('onboarding_v2.story_step').replace('{n}', String(idx + 1))}>
          {[0, 1, 2].map(i => <span key={i} className={i <= idx ? 'on' : ''} />)}
        </span>
        {complete
          ? (
            <button type="button" className="text-btn rf-skip gf-replay" onClick={onReplay} data-testid="obv2-replay">
              <svg width={14} height={14} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7" /><polyline points="3 3 3 9 9 9" /></svg>
              {tr('onboarding_v2.replay')}
            </button>
          )
          : <button type="button" className="text-btn rf-skip" onClick={onSkip} data-testid="obv2-skip">{tr('onboarding_v2.skip')}</button>}
      </div>
      <div className="rf-msg" id={measuring ? undefined : STORY_FOCUS.message} tabIndex={-1}>
        <h2 className="rf-h">{beat && <Rich text={m.h} />}</h2>
        <p className="rf-sub">{beat && m.sub}</p>
      </div>
      <div className="rf-actions">
        <button type="button" className="btn btn-primary rf-cta" onClick={onAdvance} data-testid="obv2-story-action">
          {(beat ?? 'leave') === 'leave' && <span className="rf-cta-pin" aria-hidden="true"><LeaveIntentIcon /></span>}
          <span>{m.cta}</span>
        </button>
        {last
          ? <p className="trust-line gf-disclosure"><InfoIcon /><span>{tr('onboarding_v2.disclosure')}</span></p>
          : <p className="rf-note">{m.note}</p>}
      </div>
    </div>
  );
};

/** Hidden copies of every moment's panel in both languages: the camera is fitted above the tallest, so it never moves
 *  when the moment or the language changes. */
const MeasureCopies = React.memo(({ refs }: { refs: React.MutableRefObject<Array<HTMLDivElement | null>> }) => (
  <>{(['en', 'es'] as const).flatMap((l, li) => IDS.map((b, bi) => (
    <Panel key={`${l}-${b}`} measuring beat={b} lang={l} complete={b === 'found'} measureRef={el => { refs.current[li * 3 + bi] = el; }} />
  )))}</>
));

export const OnboardingV2View = ({ onGetStarted, onAccount, androidBackRef, initialState = 'welcome', leaving = false }: Props) => {
  const lang = useLang();
  const tr = (k: string) => translateIn(lang, k);
  const reduce = prefersReducedMotion();
  const { s, getStarted, advance, toEnd, replay, androidBack, later } = useGuidedStory({ reduce, initial: initialState });

  const inStory = s.phase === 'story';
  const complete = inStory && s.beat === IDS.length - 1 && s.stage === 'message';

  // ---- the action accepts a tap only once it is fully in, and only once per moment
  const [ready, setReady] = useState<string | null>(null);
  const momentKey = `${s.run}:${s.beat}`;
  useEffect(() => {
    if (s.phase !== 'story' || s.stage !== 'message') { setReady(null); return; }
    // the story-complete frame shown directly (Skip, Back from Create account) has nothing to wait for
    const direct = s.settledBefore >= IDS.length;
    later(reduce || direct ? 0 : STORY_MESSAGE.cta + STORY_MESSAGE.ctaIn, () => setReady(momentKey));
  }, [s.phase, s.stage, momentKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const canAct = ready === momentKey && s.stage === 'message' && !leaving;

  // mounted directly on the completed story (Back from Create account): focus its message, as Skip does
  useEffect(() => {
    if (initialState !== 'end') return undefined;
    const t = setTimeout(() => document.getElementById(STORY_FOCUS.message)?.focus({ preventScroll: true }), 0);
    return () => clearTimeout(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- size + measurements
  const stageRef = useRef<HTMLDivElement>(null);
  // where the street drifts towards when Get Started hands off: the final Ping, in the stage's own px
  const [drift, setDrift] = useState<{ x: number; y: number } | null>(null);
  const hdrRef = useRef<HTMLDivElement>(null);
  const measureRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [size, setSize] = useState({ w: 390, h: 844 });
  const [m, setM] = useState({ hdrBottom: 56, capH: 0 });
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    let on = true;
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    fonts?.ready?.then(() => { if (on) setFontsReady(true); }).catch(() => {});
    return () => { on = false; };
  }, []);
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return undefined;
    const read = () => setSize(p => (p.w === el.clientWidth && p.h === el.clientHeight ? p : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const RO = (window as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    const ro = RO ? new RO(read) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);
  useLayoutEffect(() => {
    const hdr = hdrRef.current;
    const caps = measureRefs.current.filter(Boolean).map(e => (e as HTMLDivElement).offsetHeight);
    const next = { hdrBottom: hdr ? hdr.offsetTop + hdr.offsetHeight : 56, capH: caps.length ? Math.max(...caps) : 0 };
    setM(p => (p.hdrBottom === next.hdrBottom && p.capH === next.capH ? p : next));
  }, [size.w, size.h, lang, fontsReady]);

  const W = size.w, H = size.h;
  const base = baseLayout(W, H);
  const land = base.land;
  const colW = land ? Math.min(380, W * 0.48) : 0;
  // every shot, the last one included, frames above the story panel
  const region: Region = land
    ? { top: m.hdrBottom - 4, bottom: H, left: 0, right: W - colW + 28 }
    : { top: m.hdrBottom + 6, bottom: H - m.capH, left: 0, right: W };
  const camFor = (shot: ShotId) => fitShot(SHOTS[shot], H, region);
  const cam = camFor(s.shot);
  const finalCam = camFor('r-connect');

  useLayoutEffect(() => {
    if (!androidBackRef) return undefined;
    androidBackRef.current = { handleAndroidBack: androidBack };
    return () => { androidBackRef.current = null; };
  });

  const act = () => {
    if (!canAct) return;
    // advancing consumes this moment's action; Get Started does not: while the hand-off runs `leaving` already blocks
    // the action (and the hand-off ignores a second call), and if Back cancels the hand-off the action is live again
    if (!complete) { setReady(null); advance(); return; }
    const [px, py] = project(finalCam, FINAL_PING[0], FINAL_PING[1]);
    const r = stageRef.current?.getBoundingClientRect?.();
    setDrift({ x: px, y: py });
    onGetStarted({ x: (r?.left ?? 0) + px, y: (r?.top ?? 0) + py });
  };

  const beatId: BeatId | null = s.beat >= 0 ? IDS[s.beat] : null;
  const underWelcome = s.phase === 'welcome' || s.phase === 'dissolve';
  const light = underWelcome ? 'driver' : s.light;

  const beatClasses: string[] = [];
  // a moment restarted after the app was backgrounded keeps the earlier moments complete during its first idle frame too
  const reached = inStory ? Math.max(s.beat + 1, s.settledBefore) : 0;
  for (let i = 0; i < reached; i++) beatClasses.push(`b${i + 1}`);
  for (let i = 0; i < Math.min(s.settledBefore, reached); i++) beatClasses.push(`done-${i + 1}`);

  const classes = [
    'pq-obv2', 'rf', 'gf', `ph-${s.phase}`, `st-${s.stage}`, ...beatClasses,
    canAct && 'cta-ready', complete && 'complete', leaving && 'gf-leaving',
    reduce && 'rm', land && 'land', base.short && 'short', base.tiny && 'tiny', underWelcome && 'from-welcome',
  ].filter(Boolean).join(' ');

  const stageStyle = { ...STAGE_VARS, ...STORY_TX_VARS, ...(drift ? { '--gf-drift-x': `${Math.round(drift.x)}px`, '--gf-drift-y': `${Math.round(drift.y)}px` } : {}), '--cam-dur': `${reduce ? 0 : s.camDur}ms`, '--cap-h': `${m.capH}px` } as React.CSSProperties;
  const scrimTop = land ? H : H - m.capH - 92;

  const liveText = s.announce ? plain(`${momentCopy(lang, s.announce.beat).h} ${momentCopy(lang, s.announce.beat).sub}`) : '';

  const [hx, hy] = project(cam, ...RF_POINTS.hand);
  const hotspot = inStory && beatId === 'leave' && canAct;

  const vignette = (id: string) => {
    const L = LIGHTS[id];
    const c = camFor(L.shot);
    const [x, y] = project(c, ...L.at);
    const rx = L.rx * c.k, ry = L.ry * c.k;
    return `radial-gradient(${rx.toFixed(0)}px ${ry.toFixed(0)}px at ${x.toFixed(0)}px ${y.toFixed(0)}px, rgba(5,13,28,0) 0%, rgba(5,13,28,0) 42%, rgba(5,13,28,0.5) 100%, rgba(5,13,28,0.7) 165%, rgba(5,13,28,0.78) 260%)`;
  };

  const switchLang = (l: Lang) => { if (l !== lang) void languageSync.choose(l).catch(() => {}); };
  const returning = initialState === 'end' && !reduce;

  return (
    <div className={`pq-obv2-host${returning ? ' gf-returning' : ''}`}>
      <div className={classes} ref={stageRef} lang={lang} style={stageStyle} data-testid="obv2-stage" data-phase={s.phase} data-beat={beatId ?? ''} data-stage={s.stage}
        {...(underWelcome || leaving ? inert(true) : {})}>
        <GuidedScene
          key={s.run}
          altText={tr(complete ? 'onboarding_v2.alt_choose' : inStory ? 'onboarding_v2.alt_demo' : 'onboarding_v2.alt_arrive')}
          transform={cameraTransform(cam)}
        />
        {Object.keys(LIGHTS).map(id => (
          <div key={id} className={`rf-light${light === id ? ' on' : ''}`} aria-hidden="true" style={{ background: vignette(id) }} data-light={id} />
        ))}
        <div className="scrim-top" aria-hidden="true" />
        <div className="rf-scrim" aria-hidden="true" style={{ transform: `translateY(${Math.round(scrimTop)}px)` }} />
        <div className="rf-scrim-deep" aria-hidden="true" style={{ transform: `translateY(${Math.round(scrimTop)}px)` }} />

        <div className="rf-tags" aria-hidden="true">
          {(['leaving', 'looking'] as const).map(k => {
            const [x, y] = project(finalCam, TAGS[k].at[0], TAGS[k].at[1]);
            return (
              <span key={k} className={`rf-tag rf-tag-${TAGS[k].align}`}
                style={TAGS[k].align === 'left' ? { left: x, top: y } : { right: W - x, top: y }}>{tr(`onboarding_v2.tag_${k}`)}</span>
            );
          })}
        </div>

        {hotspot && (
          <button type="button" className="rf-hot" aria-hidden="true" tabIndex={-1} title={tr('onboarding_v2.hotspot')}
            style={{ left: hx, top: hy }} onClick={act} data-testid="obv2-hotspot" />
        )}

        <div className="hdr" ref={hdrRef}>
          <div className="hdr-left">
            <button type="button" className="icon-btn" aria-label={tr('onboarding_v2.back')} onClick={() => androidBack()}>
              <svg width={22} height={22} viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="#fff" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round"><polyline points="15 6 9 12 15 18" /></svg>
            </button>
            <div className="brand-mini" aria-hidden="true"><img src={Logo} alt="" draggable={false} /><span className="wm">ParQueen</span></div>
          </div>
          <div className="lang" role="group" aria-label={tr('onboarding_v2.lang_label')}>
            <button type="button" aria-pressed={lang === 'en'} lang="en" aria-label="English" onClick={() => switchLang('en')}>EN</button>
            <button type="button" aria-pressed={lang === 'es'} lang="es" aria-label="Español" onClick={() => switchLang('es')}>ES</button>
          </div>
        </div>

        <section className="rf-story" aria-label={tr('onboarding_v2.story_label')} id={STORY_FOCUS.story} tabIndex={-1} {...inert(!inStory)}>
          <Panel beat={beatId} lang={lang} complete={complete} onAdvance={act} onSkip={toEnd} onReplay={replay} />
        </section>

        <div className="obv2-measure rf-measure" aria-hidden="true" {...({ inert: '' } as Record<string, string>)}>
          <MeasureCopies refs={measureRefs} />
        </div>

        <div className="sr-only" aria-live="polite" data-testid="obv2-live">{liveText}</div>
      </div>
      {underWelcome && (
        <WelcomeScreen
          tr={tr}
          reduce={reduce}
          leaving={s.phase === 'dissolve'}
          onGetStarted={getStarted}
          onAccount={onAccount}
          extra={{ lang, ...(s.phase === 'dissolve' ? { 'aria-hidden': true } : {}) }}
        />
      )}
    </div>
  );
};
