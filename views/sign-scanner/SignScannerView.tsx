import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell, Camera, CheckCircle2, ChevronLeft, Clock, CloudOff, Info, Lock, Map as MapIcon,
  RefreshCw, RotateCcw, ScanLine, X, XOctagon,
} from 'lucide-react';
import { analyzeParkingSign, type SignReadingFailure } from '../../services/geminiService';
import { grantAiPhotoConsent, hasAiPhotoConsent, signedInAccountId } from '../../utils/aiPhotoConsent';
import { AccessibleModal } from '../../components/AccessibleModal';
import { findCleaningSuspension } from '../../services/cleaningSuspensions';
import { resolveSignScannerAndroidBack } from '../../utils/androidBackNavigation';
import { t, useLang } from '../../i18n';
import { clearRecentScans, loadRecentScans, recordScan, restoreRecentScans, type RecentScan } from '../../utils/recentScans';
import { canPhotographSigns, prepareSignPhoto } from '../../utils/signScanner';
import { isNativeApp, openAppSettings } from '../../utils/nativeBridge';
import { toNYCDateKey } from '../../utils/streetIntelligence';
import { SignScannerArt, StackedSignsGlyph, UnreadableGlyph } from './SignScannerArt';
import { SignReminder, SignReminderList } from './SignReminders';
import { SignAtCar, type AtCarAnswer } from './SignAtCar';
import type { SavedSpot } from '../../utils/savedSpot';
import { useSavedSpotSession } from '../../hooks/useSavedSpotSession';
import { compareSignWithParking, currentFixIfAllowed, metersElsewhere, readSessionCleaning, type PhoneFix } from '../../utils/parkingSignLink';
import {
  describeSign, formatClock, formatDate, formatRange, formatScanTime, isNextNewYorkDay, isSameNewYorkDay,
  majorLegalHoliday, readFacts, reminderOffered, type SignFacts, type SignReadingResult, type Tone,
} from './signScannerPresentation';
import './signScanner.css';

type Phase = 'home' | 'preview' | 'reading' | 'result' | 'error';

export type SignScannerAndroidBackHandle = {
  handleAndroidBack: () => 'handled' | 'leave';
};

interface SignScannerViewProps {
  /** Leaves the scanner for the map. The home screen's back control calls this. */
  onBack?: () => void;
  /** Lets App mirror the visible Back for Android system Back. */
  androidBackRef?: React.MutableRefObject<SignScannerAndroidBackHandle | null>;
}

/**
 * When focus returns from the system camera without a photo, wait this long for a late
 * `change` event before deciding nothing came back.
 */
const CAMERA_RETURN_GRACE_MS = 1200;
const UNDO_MS = 5000;
/** How often an open result is re-checked against the clock. */
const RESULT_REFRESH_MS = 30_000;

type FailureReason = Exclude<SignReadingFailure, 'consent'> | 'offline' | 'prep-failed';
interface Reading { result: SignReadingResult; facts: SignFacts; analyzedAt: number }

/** What to offer first: the same photo again, a new photo, or nothing useful but leaving. */
const RECOVERY: Record<FailureReason, { retry: boolean; lead: 'retry' | 'retake' | 'leave' }> = {
  offline: { retry: true, lead: 'retry' },
  network: { retry: true, lead: 'retry' },
  timeout: { retry: true, lead: 'retry' },
  unavailable: { retry: true, lead: 'retry' },
  rate: { retry: true, lead: 'leave' },
  account: { retry: false, lead: 'leave' },
  invalid: { retry: true, lead: 'retake' },
  'too-large': { retry: false, lead: 'retake' },
  'unsupported-image': { retry: false, lead: 'retake' },
  'prep-failed': { retry: false, lead: 'retake' },
};
const PHOTO_FAILURES: FailureReason[] = ['invalid', 'too-large', 'unsupported-image', 'prep-failed'];

type IconProps = { size: number; strokeWidth: number; 'aria-hidden': true };
const ICON: IconProps = { size: 20, strokeWidth: 2, 'aria-hidden': true };
const SMALL: IconProps = { size: 16, strokeWidth: 2, 'aria-hidden': true };

const toneIcon = (tone: Tone, props = SMALL) =>
  tone === 'red' ? <XOctagon {...props} />
    : tone === 'amber' ? <Clock {...props} />
    : tone === 'blue' ? <CheckCircle2 {...props} />
    : <Info {...props} />;

/** A saved scan keeps only the verdict, so its colour cannot know the time. Never green. */
const recentTone = (status: RecentScan['status']): Tone =>
  status === 'NO' ? 'red' : status === 'YES' ? 'neutral' : 'amber';
const recentKey = (status: RecentScan['status']) =>
  status === 'YES' ? 'scanner.recent_yes' : status === 'NO' ? 'scanner.recent_no' : 'scanner.recent_conditional';

export const SignScannerView = ({ onBack, androidBackRef }: SignScannerViewProps = {}) => {
  const lang = useLang();
  const [phase, setPhase] = useState<Phase>('home');
  /** Raw base64 JPEG, held in memory only. */
  const [photo, setPhoto] = useState<string | null>(null);
  const [reading, setReading] = useState<Reading | null>(null);
  const [failure, setFailure] = useState<FailureReason | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** true only when ParQueen's own list shows cleaning suspended. No match proves nothing. */
  const [suspended, setSuspended] = useState(false);
  const [recent, setRecent] = useState<RecentScan[]>(() => loadRecentScans());
  const [newScanId, setNewScanId] = useState<string | null>(null);
  const [cameraMissed, setCameraMissed] = useState(false);
  const [undoScans, setUndoScans] = useState<RecentScan[] | null>(null);
  /** The first-use question about Google's AI service is open. */
  const [askingConsent, setAskingConsent] = useState(false);
  /** The parked car this photo might belong to, and where the phone was. Kept in memory only. */
  const [parking, setParking] = useState<{ spot: SavedSpot; fix?: PhoneFix | null } | null>(null);
  const [atCar, setAtCar] = useState<AtCarAnswer>('ask');
  /** Read only: the scanner never changes the parking session. */
  const parkingSession = useSavedSpotSession(signedInAccountId());
  const askingConsentRef = useRef(askingConsent);
  askingConsentRef.current = askingConsent;
  const declineRef = useRef<HTMLButtonElement>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const ctaRef = useRef<HTMLButtonElement>(null);
  const clearRef = useRef<HTMLButtonElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  /** Where focus goes after the undo toast closes: back to Clear (undone) or to the CTA (expired). */
  const focusAfterToastRef = useRef<'clear' | 'cta' | null>(null);
  const focusRef = useRef<HTMLHeadingElement>(null);
  const bodyRef = useRef<HTMLElement>(null);
  /** Blocks a second camera launch while the first is still open. */
  const captureInFlightRef = useRef(false);
  const fileArrivedRef = useRef(false);
  const missTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Blocks a second analyze while one is in flight (fast double tap). */
  const inFlightRef = useRef(false);
  /** Bumped on cancel / leave so a late response is dropped instead of replacing the screen. */
  const requestIdRef = useRef(0);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  /* Focus the new screen's heading on every phase change (and on mount), and start at the top. */
  useEffect(() => {
    focusRef.current?.focus?.({ preventScroll: true });
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [phase]);

  useEffect(() => {
    if (phase !== 'result') return;
    const id = setInterval(() => setNow(Date.now()), RESULT_REFRESH_MS);
    return () => clearInterval(id);
  }, [phase]);

  useEffect(() => {
    setSuspended(false);
    if (!reading || reading.facts.rule !== 'street-cleaning') return;
    let current = true;
    const dateKey = toNYCDateKey(new Date(reading.facts.startsAt ?? reading.analyzedAt));
    findCleaningSuspension(dateKey)
      .then(match => { if (current) setSuspended(!!match); })
      .catch(() => { /* stays "not checked" */ });
    return () => { current = false; };
  }, [reading]);

  /* Undo window for "Clear recent scans". The button that had focus is gone, so focus moves to
     Undo while the toast is up, then somewhere sensible when it closes. */
  useEffect(() => {
    if (!undoScans) {
      const target = focusAfterToastRef.current === 'clear' ? clearRef.current : focusAfterToastRef.current === 'cta' ? ctaRef.current : null;
      focusAfterToastRef.current = null;
      target?.focus?.();
      return;
    }
    undoRef.current?.focus?.();
    const id = setTimeout(() => {
      if (typeof document !== 'undefined' && document.activeElement === undoRef.current) focusAfterToastRef.current = 'cta';
      setUndoScans(null);
    }, UNDO_MS);
    return () => clearTimeout(id);
  }, [undoScans]);

  /* Camera return: the WebView regains focus when the system camera closes. If no file follows,
     the user cancelled (or the camera could not open), so say so calmly on the home screen. */
  const noteCameraReturnedEmpty = useCallback(() => {
    if (!fileArrivedRef.current && phaseRef.current === 'home') setCameraMissed(true);
  }, []);

  useEffect(() => {
    const onFocus = () => {
      if (!captureInFlightRef.current) return;
      captureInFlightRef.current = false;
      if (missTimerRef.current) clearTimeout(missTimerRef.current);
      missTimerRef.current = setTimeout(noteCameraReturnedEmpty, CAMERA_RETURN_GRACE_MS);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      if (missTimerRef.current) clearTimeout(missTimerRef.current);
    };
  }, [noteCameraReturnedEmpty]);

  /* Chromium (Android WebView 113+) also fires `cancel` on the input when the picker is dismissed. */
  useEffect(() => {
    const node = fileInputRef.current;
    if (!node || typeof node.addEventListener !== 'function') return;
    const onCancel = () => {
      captureInFlightRef.current = false;
      noteCameraReturnedEmpty();
    };
    node.addEventListener('cancel', onCancel);
    return () => node.removeEventListener('cancel', onCancel);
  }, [noteCameraReturnedEmpty]);

  /* A returning driver's Scan tap goes on to the camera. Only while the phone still counts that tap:
     otherwise the picker is refused and this screen, with its own button, is what they see. No
     in-flight flag, so a refused launch never disables that button. */
  const autoOpenedRef = useRef(false);
  useEffect(() => {
    if (autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    if (typeof navigator === 'undefined' || !navigator.userActivation?.isActive) return;
    if (!canPhotographSigns() || !hasAiPhotoConsent()) return;
    fileInputRef.current?.click?.();
  }, []);

  const openCamera = () => {
    if (captureInFlightRef.current) return;
    const node = fileInputRef.current;
    if (!node || typeof node.click !== 'function') return;
    captureInFlightRef.current = true;
    fileArrivedRef.current = false;
    setCameraMissed(false);
    node.click();
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    captureInFlightRef.current = false;
    // Allow re-picking the same file twice in a row.
    event.target.value = '';
    if (!file) {
      noteCameraReturnedEmpty();
      return;
    }
    fileArrivedRef.current = true;
    setCameraMissed(false);
    const requestId = ++requestIdRef.current;
    inFlightRef.current = false;
    const spot = parkingSession.restore();
    setParking(spot ? { spot } : null);
    setAtCar('ask');
    if (spot) {
      void currentFixIfAllowed().then(fix => {
        setParking(current => (current?.spot === spot ? { spot, fix } : current));
      });
    }
    void prepareSignPhoto(file).then((prepared) => {
      if (requestId !== requestIdRef.current) return;
      setReading(null);
      if (prepared.ok === false) {
        setPhoto(null);
        setFailure(prepared.reason);
        setPhase('error');
        return;
      }
      setPhoto(prepared.imageData);
      setFailure(null);
      setPhase('preview');
    });
  };

  const analyze = useCallback(async () => {
    if (!photo || inFlightRef.current) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setFailure('offline');
      setPhase('error');
      return;
    }
    // Signed out has nothing to agree to: the send path answers "account".
    if (signedInAccountId() && !hasAiPhotoConsent()) {
      setAskingConsent(true);
      return;
    }
    inFlightRef.current = true;
    const requestId = ++requestIdRef.current;
    setFailure(null);
    setPhase('reading');
    const answer = await analyzeParkingSign(photo).catch(() => ({ ok: false as const, reason: 'unavailable' as const }));
    if (requestId !== requestIdRef.current) return; // cancelled, or a newer photo replaced this one
    inFlightRef.current = false;
    if (answer.ok === false) {
      const { reason } = answer;
      // The send path refused: nothing left the phone, so ask.
      if (reason === 'consent') {
        setPhase('preview');
        setAskingConsent(true);
        return;
      }
      // A failed read is not a scan the user made; it is never recorded.
      setFailure(reason);
      setPhase('error');
      return;
    }
    const at = Date.now();
    setNow(at);
    setReading({ result: answer.result, facts: readFacts(answer.result, at), analyzedAt: at });
    const before = new Set(recent.map(s => s.id));
    const next = recordScan(answer.result);
    setRecent(next);
    setNewScanId(next[0] && !before.has(next[0].id) ? next[0].id : null);
    setPhase('result');
  }, [photo, recent]);

  const goHome = useCallback(() => {
    requestIdRef.current += 1;
    inFlightRef.current = false;
    setAskingConsent(false);
    setPhoto(null);
    setReading(null);
    setFailure(null);
    setRecent(loadRecentScans());
    setPhase('home');
  }, []);

  const leave = () => onBack?.();

  /* Android system Back mirrors the visible back control. */
  const goHomeRef = useRef(goHome);
  goHomeRef.current = goHome;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    if (!androidBackRef) return;
    androidBackRef.current = {
      handleAndroidBack: () => {
        if (askingConsentRef.current) {
          setAskingConsent(false);
          return 'handled';
        }
        if (resolveSignScannerAndroidBack(phaseRef.current === 'home') === 'backToScannerHome') {
          goHomeRef.current();
          return 'handled';
        }
        onBackRef.current?.();
        return 'leave';
      },
    };
    return () => { androidBackRef.current = null; };
  }, [androidBackRef]);

  const clearRecent = () => {
    setUndoScans(recent);
    clearRecentScans();
    setRecent([]);
    setNewScanId(null);
  };
  const undoClear = () => {
    if (!undoScans) return;
    setRecent(restoreRecentScans(undoScans));
    focusAfterToastRef.current = 'clear';
    setUndoScans(null);
  };

  /* ── header ─────────────────────────────────────────────────────────────── */
  const backLabel = phase === 'home' ? t('scanner.back_map_aria')
    : phase === 'preview' ? t('scanner.discard_aria')
    : phase === 'reading' ? t('scanner.stop_aria')
    : t('scanner.back_home_aria');

  const header = (
    <header className="pq-scan-head">
      <button
        type="button"
        className="pq-scan-back"
        onClick={phase === 'home' ? leave : goHome}
        aria-label={backLabel}
      >
        <ChevronLeft {...ICON} />
      </button>
      <h1
        ref={phase === 'home' ? focusRef : undefined}
        tabIndex={-1}
        className="pq-scan-title"
      >
        {t('scanner.title')}
      </h1>
    </header>
  );

  const previewUrl = photo ? `data:image/jpeg;base64,${photo}` : null;
  const photoFrame = (busy: boolean) => previewUrl && (
    <div className={`pq-scan-photo${busy ? ' pq-scan-photo--reading' : ''}`}>
      <img src={previewUrl} alt={t('scanner.photo_alt')} />
      <span className="pq-scan-corner pq-scan-corner--tl" aria-hidden="true" />
      <span className="pq-scan-corner pq-scan-corner--tr" aria-hidden="true" />
      <span className="pq-scan-corner pq-scan-corner--bl" aria-hidden="true" />
      <span className="pq-scan-corner pq-scan-corner--br" aria-hidden="true" />
      {busy && <span className="pq-scan-photo-sweep" aria-hidden="true" />}
    </div>
  );

  const when = (at: number) => isSameNewYorkDay(at, now) ? t('scanner.today')
    : isNextNewYorkDay(at, now) ? t('scanner.tomorrow')
    : formatDate(at, lang);

  /* ── screens ────────────────────────────────────────────────────────────── */
  let body: React.ReactNode;
  let foot: React.ReactNode = null;
  let footClass = 'pq-scan-foot--stack';

  if (phase === 'home') {
    const hasHistory = recent.length > 0;
    body = (
      <>
        <SignScannerArt compact={hasHistory} />
        <section className="pq-scan-intro">
          <h2 className="pq-scan-headline">{t('scanner.headline')}</h2>
          <p className="pq-scan-lede">{t('scanner.lede')}</p>
        </section>
        <div className="pq-scan-cta-block">
          {canPhotographSigns() ? (
            <>
              <button ref={ctaRef} type="button" className="pq-scan-cta" onClick={openCamera}>
                <Camera {...ICON} />
                {t('scanner.cta')}
              </button>
              <p className="pq-scan-micro">
                <Lock size={14} strokeWidth={2} aria-hidden />
                {t('scanner.camera_note')}
              </p>
              <p className="pq-scan-micro">{t('scanner.safety_line')}</p>
            </>
          ) : (
            <p className="pq-scan-hint pq-scan-hint--plain" role="status">
              <Info {...SMALL} />
              <span>{t('scanner.unsupported_device')}</span>
            </p>
          )}
          {cameraMissed && (
            <div className="pq-scan-hint" role="status">
              <Info {...SMALL} />
              <span>
                <strong>{t('scanner.miss_title')}</strong> {t('scanner.miss_body')}
                {isNativeApp() && (
                  <button type="button" className="pq-scan-link" onClick={() => { void openAppSettings(); }}>
                    {t('scanner.open_settings')}
                  </button>
                )}
              </span>
              <button
                type="button"
                className="pq-scan-hint-x"
                onClick={() => setCameraMissed(false)}
                aria-label={t('scanner.dismiss')}
              >
                <X {...SMALL} />
              </button>
            </div>
          )}
        </div>
        {!hasHistory && (
          <aside className="pq-scan-tip">
            <StackedSignsGlyph />
            <p><strong>{t('scanner.tip_title')}</strong> {t('scanner.tip_body')}</p>
          </aside>
        )}
        <SignReminderList lang={lang} />
        {hasHistory && (
          <section className="pq-scan-recent" aria-labelledby="pq-scan-recent-h">
            <div className="pq-scan-recent-head">
              <h2 id="pq-scan-recent-h">{t('scanner.recent_title')}</h2>
              <span className="pq-scan-recent-note">{t('scanner.recent_note')}</span>
              <button
                ref={clearRef}
                type="button"
                className="pq-scan-recent-clear"
                onClick={clearRecent}
                aria-label={t('scanner.recent_clear_aria')}
              >
                {t('scanner.recent_clear')}
              </button>
            </div>
            <ul className="pq-scan-recent-list">
              {recent.map(scan => {
                const tone = recentTone(scan.status);
                return (
                  <li key={scan.id} className={`pq-scan-row${scan.id === newScanId ? ' pq-scan-row--new' : ''}`}>
                    <span className={`pq-scan-glyph pq-scan-tone-${tone}`}>{toneIcon(tone)}</span>
                    <span>
                      <span className="pq-scan-row-title">{scan.title}</span>
                      <span className="pq-scan-row-meta">
                        {t(recentKey(scan.status))} · {formatScanTime(scan.ts, now, lang)}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </>
    );
  } else if (phase === 'preview') {
    body = (
      <>
        <p className="pq-scan-eyebrow">{t('scanner.preview_eyebrow')}</p>
        <h2 ref={focusRef} tabIndex={-1} className="pq-scan-h2">{t('scanner.preview_title')}</h2>
        {photoFrame(false)}
        <ul className="pq-scan-checks">
          <li>{t('scanner.preview_check_text')}</li>
          <li>{t('scanner.preview_check_stack')}</li>
        </ul>
        <p className="pq-scan-boundary">
          <Lock {...SMALL} />
          <span>{t('scanner.upload_note')}</span>
        </p>
      </>
    );
    footClass = 'pq-scan-foot--row';
    foot = (
      <>
        <button type="button" className="pq-scan-btn2" onClick={openCamera}>
          <RotateCcw {...SMALL} />{t('scanner.retake')}
        </button>
        <button type="button" className="pq-scan-cta" onClick={() => { void analyze(); }}>
          <ScanLine {...ICON} />{t('scanner.read_cta')}
        </button>
      </>
    );
  } else if (phase === 'reading') {
    body = (
      <>
        <p className="pq-scan-eyebrow">{t('scanner.reading_eyebrow')}</p>
        <div role="status" aria-live="polite">
          <h2 ref={focusRef} tabIndex={-1} className="pq-scan-h2">{t('scanner.reading_title')}</h2>
        </div>
        {photoFrame(true)}
        <div className="pq-scan-progress">
          <div className="pq-scan-bar" aria-hidden="true" />
        </div>
      </>
    );
    foot = (
      <button type="button" className="pq-scan-btn3" onClick={goHome}>{t('scanner.cancel')}</button>
    );
  } else if (phase === 'result' && reading) {
    const { result, facts } = reading;
    const status = describeSign(facts, now, suspended);
    // Once the posted window is over, or cleaning is suspended, the model's verdict is out of date.
    const stale = status.case === 'ended' || status.case === 'cleaning-suspended';
    const verdict = stale ? t(`scanner.case.${status.case}`)
      : t(result.status === 'YES' ? 'scanner.verdict_yes' : result.status === 'NO' ? 'scanner.verdict_no' : 'scanner.verdict_conditional');
    // Street cleaning can be suspended, and no list proves it is not.
    const unchecked = facts.rule === 'street-cleaning' && !suspended && !stale;
    const holiday = majorLegalHoliday(toNYCDateKey(new Date(facts.startsAt ?? now)));
    // Nothing is compared, or asked, until the phone's position has answered or said it cannot.
    const car = parking && parking.fix !== undefined && status.case !== 'ended' ? parking : null;
    const elsewhere = car ? metersElsewhere(car.spot, car.fix ?? null) : null;
    const cleaning = car ? readSessionCleaning(car.spot.sessionId) : null;
    const comparison = compareSignWithParking(facts, cleaning, reading.analyzedAt);
    const linked = car && elsewhere === null && comparison !== 'unavailable' && atCar === 'yes' ? car.spot.sessionId : undefined;
    const time = status.time;
    const timeValue = !time ? '' : time.label === 'until' ? formatClock(time.to!, lang)
      : time.from !== null && time.to !== null ? formatRange(time.from, time.to, lang)
      : formatClock(time.from!, lang);

    body = (
      <>
        <div role="status" aria-live="polite">
          <div className={`pq-scan-card pq-scan-card--${status.tone}`}>
            <p className="pq-scan-eyebrow">{t(unchecked ? 'scanner.eyebrow_unchecked' : 'scanner.result_eyebrow')}</p>
            <h2 ref={focusRef} tabIndex={-1} className="pq-scan-card-h">{toneIcon(status.tone, { ...SMALL, size: 18 })}{verdict}</h2>
            {time && (
              <p className="pq-scan-card-time">
                <span>{t(`scanner.time_${time.label}`)} · {when((time.label === 'until' ? time.to : time.from)!)}</span>
                <strong>{timeValue}</strong>
              </p>
            )}
            {!stale && <p className="pq-scan-card-note">{t(`scanner.case.${status.case}`)}</p>}
            {status.case === 'cleaning-suspended' && <p className="pq-scan-card-note">{t('scanner.suspended_scope')}</p>}
          </div>
          <p className="pq-scan-res-h">{result.explanation}</p>
          {result.actionableAdvice && <p className="pq-scan-res-body">{result.actionableAdvice}</p>}
        </div>

        {facts.rule === 'street-cleaning' && !suspended && <p className="pq-scan-cond">{t('scanner.suspension_unchecked')}</p>}
        {holiday && <p className="pq-scan-cond">{t(facts.startsAt === null ? 'scanner.holiday_today' : 'scanner.holiday_note')}</p>}

        {car && (
          <SignAtCar
            place={car.spot.segmentStreetName || car.spot.address}
            answer={atCar}
            onAnswer={setAtCar}
            comparison={comparison}
            cleaning={cleaning}
            signStartsAt={facts.startsAt}
            elsewhereMeters={elsewhere}
            nearCar={!!car.fix && Number.isFinite(car.fix.accuracy) && car.fix.accuracy <= 100}
            lang={lang}
          />
        )}

        {result.status === 'CONDITIONAL' && (
          <>
            <p className="pq-scan-cond">{t('scanner.conditional_note')}</p>
            <button type="button" className="pq-scan-link" onClick={openCamera}>
              <RotateCcw {...SMALL} />{t('scanner.retake_clearer')}
            </button>
          </>
        )}

        {reminderOffered(status) && facts.startsAt !== null && (
          <SignReminder
            key={reading.analyzedAt}
            rule={facts.rule}
            startsAt={facts.startsAt}
            endsAt={facts.endsAt}
            now={now}
            lang={lang}
            sessionId={linked}
            parkingAlert={!!linked && comparison === 'same' && !!cleaning?.alertSet}
          />
        )}

        <p className="pq-scan-boundary">
          <Info {...SMALL} />
          <span><strong>{t('scanner.boundary_strong')}</strong> {t('scanner.boundary_body')}</span>
        </p>
      </>
    );
    foot = (
      <>
        <button type="button" className="pq-scan-cta" onClick={leave}>
          <MapIcon {...ICON} />{t('scanner.back_to_map')}
        </button>
        <button type="button" className="pq-scan-btn2" onClick={openCamera}>
          <Camera {...SMALL} />{t('scanner.scan_another')}
        </button>
      </>
    );
  } else if (phase === 'error' && failure) {
    const { retry, lead } = RECOVERY[failure];
    body = (
      <>
        {PHOTO_FAILURES.includes(failure)
          ? <UnreadableGlyph />
          : <span className="pq-scan-err-icon" aria-hidden="true"><CloudOff size={34} strokeWidth={1.6} /></span>}
        <div role="alert">
          <h2 ref={focusRef} tabIndex={-1} className="pq-scan-h2">{t(`scanner.error.${failure}.title`)}</h2>
        </div>
        <p className="pq-scan-err-body">{t(`scanner.error.${failure}.body`)}</p>
        {previewUrl && (
          <p className="pq-scan-err-photo">
            <img className="pq-scan-thumb" src={previewUrl} alt={t('scanner.thumb_alt')} />
            {t('scanner.error_not_saved')}
          </p>
        )}
      </>
    );
    const retake = (primary: boolean) => (
      <button key="retake" type="button" className={primary ? 'pq-scan-cta' : 'pq-scan-btn2'} onClick={openCamera}>
        {primary ? <Camera {...ICON} /> : <RotateCcw {...SMALL} />}{t('scanner.retake_photo')}
      </button>
    );
    const again = (primary: boolean) => retry && (
      <button key="retry" type="button" className={primary ? 'pq-scan-cta' : 'pq-scan-btn2'} onClick={() => { void analyze(); }}>
        <RefreshCw {...(primary ? ICON : SMALL)} />{t(primary ? 'scanner.try_again' : 'scanner.try_photo_again')}
      </button>
    );
    const toMap = (
      <button type="button" className="pq-scan-cta" onClick={leave}>
        <MapIcon {...ICON} />{t('scanner.back_to_map')}
      </button>
    );
    foot = lead === 'retry' ? <>{again(true)}{retake(false)}</>
      : lead === 'retake' ? <>{retake(true)}{again(false)}</>
      : <>{toMap}{again(false)}</>;
  }

  return (
    <div className="pq-scan">
      {/* Camera-only capture: the phone's own camera via a file input. No gallery, no plugin. */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleFileChange}
      />
      {header}
      <main
        ref={bodyRef}
        key={phase}
        className={`pq-scan-body pq-scan-screen${foot ? ' pq-scan-body--footed' : ''}`}
      >
        {body}
      </main>
      {foot && <footer className={`pq-scan-foot ${footClass}`}>{foot}</footer>}
      {askingConsent && (
        <AccessibleModal
          ariaLabel={t('scanner.consent_title')}
          initialFocusRef={declineRef}
          onDismiss={() => setAskingConsent(false)}
          overlayClassName="fixed inset-0 z-50 bg-black/50 flex items-end justify-center"
          panelClassName="bg-[var(--color-surface)] rounded-t-3xl p-5 w-full max-w-md max-h-[90%] overflow-y-auto border border-[var(--color-border)] shadow-2xl flex flex-col gap-3"
        >
          <h2 className="pq-scan-h2">{t('scanner.consent_title')}</h2>
          <p className="pq-scan-err-body">{t('scanner.consent_body')}</p>
          <button
            type="button"
            className="pq-scan-cta"
            onClick={() => {
              grantAiPhotoConsent();
              setAskingConsent(false);
              void analyze();
            }}
          >
            {t('scanner.consent_agree')}
          </button>
          <button ref={declineRef} type="button" className="pq-scan-btn2" onClick={() => setAskingConsent(false)}>
            {t('scanner.consent_decline')}
          </button>
        </AccessibleModal>
      )}
      {undoScans && (
        <div className="pq-scan-toast" role="status">
          <span>{t('scanner.recent_cleared')}</span>
          <button ref={undoRef} type="button" onClick={undoClear}>{t('scanner.undo')}</button>
        </div>
      )}
    </div>
  );
};
