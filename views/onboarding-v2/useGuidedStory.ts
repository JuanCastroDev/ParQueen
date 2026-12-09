// Onboarding 2.0 (Guided Final): the story engine.
//
//  welcome --Get Started--> dissolve --450 ms--> story: moment 0 -> 1 -> 2 (complete: Get Started)
//
// Each moment runs: camera + motion ('moving') -> message ('message') -> on the user's tap the message leaves ('exit')
// -> next moment. The last moment never leaves by itself: its action is Get Started, handled by the view.
//
// Timer safety (same rule as the shipping onboarding): every timer belongs to a generation; any restart, skip, back or
// background clears the timers and starts a new generation, so a callback that was already queued can never advance a
// story that has moved on. A restarted moment remounts the scene (run key) with earlier moments in their final state,
// so no animation is ever duplicated or left half-way.
import { useEffect, useRef, useState } from 'react';
import { CAPTION_EXIT, END_SHOT, OPENING_SHOT, STORY_BEATS, STORY_PACING, captionAt, type BeatSpec, type ShotId } from './guidedStoryTimeline';
import { diag } from '../../utils/obv2Diag';

type Phase = 'welcome' | 'dissolve' | 'story';
type BeatStage = 'idle' | 'moving' | 'message' | 'exit';

export type StoryEngineState = {
  phase: Phase;
  /** Current moment index (0..2); -1 before the story. */
  beat: number;
  stage: BeatStage;
  /** Moments with an index below this render in their final state, without animation. */
  settledBefore: number;
  /** Remount key for the scene: a restarted story or moment starts from clean animations. */
  run: number;
  shot: ShotId;
  /** Duration of the camera move to `shot` (ms); 0 = cut. */
  camDur: number;
  /** Id of the vignette that is lit (null = none). */
  light: string | null;
  /** Which moment the live region announces (resolved to text by the view, so a language switch re-renders it). */
  announce: { beat: BeatSpec['id']; n: number } | null;
};

/** 'end' = the story shown complete (Back from Create account): the last moment's message is up, nothing replays. */
export type StoryStart = 'welcome' | 'end';

const BEATS = STORY_BEATS;
const LAST = BEATS.length - 1;

/** The ids the engine moves focus to; the view renders them. */
export const STORY_FOCUS = { welcome: 'obv2-h-welcome', story: 'obc-story', message: 'obc-msg' } as const;

export function useGuidedStory({ reduce, initial }: { reduce: boolean; initial: StoryStart }) {
  const atEnd = initial === 'end';
  const [s, setS] = useState<StoryEngineState>(() => ({
    phase: atEnd ? 'story' : 'welcome',
    beat: atEnd ? LAST : -1,
    stage: atEnd ? 'message' : 'idle',
    settledBefore: atEnd ? BEATS.length : 0,
    run: 0,
    shot: atEnd ? END_SHOT : OPENING_SHOT,
    camDur: 0,
    light: null,
    announce: null,
  }));
  const live = useRef(s);
  const patch = (p: Partial<StoryEngineState> | ((prev: StoryEngineState) => Partial<StoryEngineState>)) => {
    const next = { ...live.current, ...(typeof p === 'function' ? p(live.current) : p) };
    live.current = next;
    setS(next);
  };

  // ---- generation-guarded timers
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const generation = useRef(0);
  const clearTimers = () => {
    generation.current += 1;
    timers.current.forEach(clearTimeout);
    timers.current = [];
  };
  const later = (ms: number, fn: () => void) => {
    const g = generation.current;
    timers.current.push(setTimeout(() => { if (g === generation.current) fn(); }, ms));
  };

  // ---- focus: one pending target, applied shortly after the commit that shows it
  const focusTimer = useRef<ReturnType<typeof setTimeout>>();
  const focusSoon = (id: string) => {
    clearTimeout(focusTimer.current);
    focusTimer.current = setTimeout(() => document.getElementById(id)?.focus({ preventScroll: true }), STORY_PACING.focusDelay);
  };

  const announce = (beat: BeatSpec['id']) => patch(prev => ({ announce: { beat, n: (prev.announce?.n ?? 0) + 1 } }));

  // Everything below runs from timers; it is re-created every render and reached through `api`, so a timer always
  // calls the current code (and the generation check stops it if the story moved on).
  const api = useRef<{ enterBeat: (i: number) => void; startStory: (from?: number) => void }>({ enterBeat: () => {}, startStory: () => {} });
  const enterBeat = (i: number) => {
    const beat = BEATS[i];
    const cam = beat.camera[0];
    patch({ phase: 'story', beat: i, stage: 'moving', shot: cam.shot, camDur: reduce ? 0 : cam.dur, light: beat.light[0]?.id ?? null });
    for (const c of beat.camera.slice(1)) later(reduce ? 0 : c.at, () => patch({ shot: c.shot, camDur: reduce ? 0 : c.dur }));
    for (const l of beat.light.slice(1)) later(reduce ? 0 : l.at, () => patch({ light: l.id }));
    later(captionAt(beat, reduce), () => {
      patch({ stage: 'message' });
      announce(beat.id);
      focusSoon(STORY_FOCUS.message);
    });
  };
  /** Start (or restart) the story at a moment; earlier moments are shown complete. The scene remounts at the moment's
   *  first shot (a cut), so a freshly created street layer is always rasterised at the closest zoom still to come. */
  const startStory = (from = 0) => {
    clearTimers();
    patch(prev => ({
      phase: 'story', beat: -1, stage: 'idle', settledBefore: from, run: prev.run + 1,
      shot: from === 0 ? OPENING_SHOT : BEATS[from].camera[0].shot, camDur: 0, light: null,
    }));
    if (from === 0) focusSoon(STORY_FOCUS.story);
    // one frame on the opening shot, so the first camera move is a real move (not a cut)
    later(reduce ? 0 : 80, () => api.current.enterBeat(from));
  };
  api.current = { enterBeat, startStory };

  const getStarted = () => {
    if (live.current.phase !== 'welcome') return;
    clearTimers();
    if (reduce) { startStory(0); return; }
    patch({ phase: 'dissolve' });
    later(STORY_PACING.welcomeFade, () => api.current.startStory(0));
  };
  /** The user moves the story on, but only once the moment's message is up (motion is never cut), and never past the
   *  last moment (its action is Get Started). */
  const advance = () => {
    const cur = live.current;
    if (cur.phase !== 'story' || cur.stage !== 'message' || cur.beat >= LAST) return false;
    clearTimers();
    patch({ stage: 'exit' });
    later(CAPTION_EXIT, () => api.current.enterBeat(cur.beat + 1));
    return true;
  };
  /** Skip: the story shown complete (every moment in its final frame, the last message up). A remount, so no
   *  animation replays; the camera cuts to the end frame. */
  const toEnd = () => {
    clearTimers();
    patch(prev => ({ phase: 'story', beat: LAST, stage: 'message', settledBefore: BEATS.length, run: prev.run + 1, shot: END_SHOT, camDur: 0, light: null }));
    announce(BEATS[LAST].id);
    focusSoon(STORY_FOCUS.message);
  };
  const replay = () => startStory(0);
  const toWelcome = () => {
    clearTimers();
    patch(prev => ({ phase: 'welcome', beat: -1, stage: 'idle', settledBefore: 0, run: prev.run + 1, shot: OPENING_SHOT, camDur: 0, light: null, announce: null }));
    focusSoon(STORY_FOCUS.welcome);
  };
  /** Android system Back: the welcome minimizes the app; anywhere else returns to the welcome. */
  const androidBack = (): 'handled' | 'minimize' => {
    if (live.current.phase === 'welcome') return 'minimize';
    toWelcome();
    return 'handled';
  };

  // ---- background / resume. The device pauses CSS animation in the background while timers keep (throttled)
  // running, so on hide the timers stop and on show the story picks up cleanly:
  //  dissolve          -> start the story from its first moment
  //  a moment in motion -> restart that moment from its start (earlier moments stay complete)
  //  a moment's message -> it is waiting for a tap: nothing
  //  welcome           -> nothing
  const resumePlan = useRef<null | number>(null);
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
    const onVis = () => {
      const cur = live.current;
      if (document.visibilityState === 'hidden') {
        resumePlan.current = null;
        if (cur.phase === 'dissolve') { clearTimers(); resumePlan.current = 0; }
        else if (cur.phase === 'story' && cur.stage !== 'message') {
          clearTimers();
          // the moment on its way in: a message leaving ('exit') was already tapped on; before a moment enters
          // ('idle', beat -1) the moment to come is the first one not shown complete
          resumePlan.current = cur.stage === 'exit' ? cur.beat + 1 : cur.beat >= 0 ? cur.beat : cur.settledBefore;
        }
        diag('story:hidden', { phase: cur.phase, beat: cur.beat, stage: cur.stage, plan: resumePlan.current });
      } else if (document.visibilityState === 'visible' && resumePlan.current != null) {
        const from = resumePlan.current;
        resumePlan.current = null;
        diag('story:visible', { plan: from });
        api.current.startStory(from);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => { clearTimers(); clearTimeout(focusTimer.current); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return { s, getStarted, advance, toEnd, replay, androidBack, later };
}
