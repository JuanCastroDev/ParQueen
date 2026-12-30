import React, { useState, useEffect, useRef, useMemo } from 'react';
import { db } from '../../firebase';
import { collection, getDocs, getDoc, doc, query, where, orderBy } from 'firebase/firestore';
import { Leaf, AlertTriangle, CheckCircle } from 'lucide-react';
import {
  computeSafeUntil, nextStreetGuidanceBoundary, toNYCDateKey, addNYCDateKeyDays, MAX_FORWARD_SEARCH_DAYS_AHEAD,
  StreetRuleDoc, SuspensionDoc, SafeUntilResult, CleaningSchedule,
} from '../../utils/streetIntelligence';
import {
  formatMeterWindowLabel, formatMeterStatus, formatMaxStay, formatRestrictionEnd, MeterWindow,
} from '../../utils/streetIntelMeter';
import { formatNYCDateTime } from '../../utils/streetIntelLocale';
import { ruleEvidenceLabelKey } from '../../utils/streetIntelEvidence';
import {
  classifyStreetIntelligence,
  StreetIntelligencePresentation,
} from '../../utils/streetIntelligencePresentation';
import { filterAuthoritativeRules } from '../../utils/canonicalCurbWriteAuthority';
import { t, useLang } from '../../i18n';
import { watchStreetGuidanceClock } from '../../utils/streetGuidanceClock';

interface Props {
  segmentId: string;
  parkingSide: string | null;
  streetName: string;
  sideConfidence: 'high' | 'low' | 'unknown';
  confirmedParkingSide: string | null;
  drivingSide?: 'left' | 'right' | null;
  resolvedPublicRules?: ReadonlyArray<Record<string, unknown>> | null;
  resolvedRegulationStatus?: 'verified' | 'partial' | 'unknown' | 'verified_empty' | null;
  meterAvailability?: 'shown' | 'unavailable' | 'none' | null;
  onConfirmSide: (side: string) => void;
  onResult?: (result: StreetIntelligenceCardResult) => void;
}

export interface StreetIntelligenceCardResult {
  movementResult: SafeUntilResult | null;
  cleaningAvailable: boolean;
  nextCleaningAt: Date | null;
}

export const StreetIntelligenceUnavailableCard = () => (
  <div className="pq-mycar-intel-unavailable">
    <div className="pq-mycar-intel-street">
      <AlertTriangle size={14} className="text-[var(--color-text-secondary)] shrink-0" />
      <p className="text-sm font-semibold text-[var(--color-text)]" style={{ textTransform: 'none', letterSpacing: '-0.01em', fontSize: 14 }}>
        {t('street_intel.could_not_verify')}
      </p>
    </div>
  </div>
);

const SIDE_KEY_MAP: Record<string, string> = {
  North: 'street_intel.side_north',
  South: 'street_intel.side_south',
  East: 'street_intel.side_east',
  West: 'street_intel.side_west',
  even: 'street_intel.side_even',
  odd: 'street_intel.side_odd',
  Northeast: 'street_intel.side_northeast',
  Southeast: 'street_intel.side_southeast',
  Southwest: 'street_intel.side_southwest',
  Northwest: 'street_intel.side_northwest',
};

export const StreetIntelligenceCard = ({
  segmentId, parkingSide, streetName,
  sideConfidence, confirmedParkingSide, drivingSide, resolvedPublicRules, resolvedRegulationStatus,
  meterAvailability, onConfirmSide,
  onResult,
}: Props) => {
  useLang();
  const sideLabel = (side: string) => SIDE_KEY_MAP[side] ? t(SIDE_KEY_MAP[side]) : side;

  // Effective side: user-confirmed takes priority, then GPS only if confidence is high
  const effectiveSide = confirmedParkingSide || (sideConfidence === 'high' ? parkingSide : null);
  const identity = useMemo(() => ({}),
    [segmentId, streetName, effectiveSide, sideConfidence, resolvedPublicRules, resolvedRegulationStatus]);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const [loadedIdentity, setLoadedIdentity] = useState<object | null>(null);
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  const [result, setResult] = useState<SafeUntilResult | null>(null);
  const [meterWindows, setMeterWindows] = useState<MeterWindow[]>([]);
  const [meterTerms, setMeterTerms] = useState<{ maxStayMinutes?: number; rateDisplay?: string } | null>(null);
  const [restrictionWindows, setRestrictionWindows] = useState<CleaningSchedule[]>([]);
  const [timeLimitedWindows, setTimeLimitedWindows] = useState<CleaningSchedule[]>([]);
  const [cleaningWindows, setCleaningWindows] = useState<CleaningSchedule[]>([]);
  const [availableSides, setAvailableSides] = useState<string[]>([]);
  const [presentation, setPresentation] = useState<StreetIntelligencePresentation>({
    state: 'unknown', source: null, sources: [], lastSourceSync: null, reasons: [],
  });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [debugLines, setDebugLines] = useState<string[]>([]);

  const isDebugMode = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('debugStreet');
  const cdbg = (msg: string) => {
    if (!isDebugMode) return;
    console.log('[StreetIntelCardDebug]', msg);
    setDebugLines(prev => [...prev, `${new Date().toLocaleTimeString()} ${msg}`]);
  };

  useEffect(() => {
    let cancelled = false;
    const isCurrent = () => !cancelled && identityRef.current === identity;
    let cache: { movement: CleaningSchedule[]; cleaning: CleaningSchedule[]; boundaries: CleaningSchedule[];
      suspensions: SuspensionDoc[]; date: string } | null = null;
    let refreshing = false;
    let acquisitionFailed = false;
    let retryAfter = 0;
    let clock: ReturnType<typeof watchStreetGuidanceClock>;
    const unavailable = () => {
      setResult(null);
      onResultRef.current?.({ movementResult: null, cleaningAvailable: false, nextCleaningAt: null });
    };
    const readSuspensions = async (date: string) => {
      const snapshot = await getDocs(query(
        collection(db, 'suspensions'),
        where('date', '>=', addNYCDateKeyDays(date, -1)),
        where('date', '<=', addNYCDateKeyDays(date, MAX_FORWARD_SEARCH_DAYS_AHEAD)),
        orderBy('date', 'desc'),
      ));
      return snapshot.docs.map(d => ({ id: d.id, ...d.data() } as SuspensionDoc))
        .filter(s => s.status !== 'archived');
    };
    const recheck = (): number => {
      if (!isCurrent()) return Infinity;
      if (!cache) {
        if (acquisitionFailed && Date.now() >= retryAfter) {
          acquisitionFailed = false;
          void load();
        }
        return acquisitionFailed ? retryAfter : Infinity;
      }
      if (!effectiveSide) return Infinity;
      const now = new Date();
      const today = toNYCDateKey(now);
      if (today !== cache.date) {
        // The forward-search horizon moved. Never expose yesterday's green
        // result while the newly required suspension coverage is unresolved.
        unavailable();
        setLoadError(true);
        if (!refreshing && Date.now() >= retryAfter) {
          refreshing = true;
          void readSuspensions(today).then(suspensions => {
            if (!isCurrent()) return;
            cache = { ...cache!, suspensions, date: today };
            retryAfter = 0;
          }).catch(() => {
            if (isCurrent()) retryAfter = Date.now() + 60000;
          }).finally(() => {
            if (isCurrent()) {
              refreshing = false;
              clock.recheck();
            }
          });
        }
        return refreshing ? Infinity : Math.max(Date.now() + 1, retryAfter);
      }
      try {
        const r = computeSafeUntil(cache.movement, effectiveSide, cache.suspensions, now);
        const cleaning = computeSafeUntil(cache.cleaning, effectiveSide, cache.suspensions, now);
        const nextCleaningAt = !cleaning.activeNow && cleaning.scheduleDescription
          && cleaning.safeUntil && cleaning.safeUntil > now ? cleaning.safeUntil : null;
        setResult(r);
        setLoadError(false);
        onResultRef.current?.({ movementResult: r, cleaningAvailable: Boolean(nextCleaningAt), nextCleaningAt });
      } catch {
        unavailable();
        setLoadError(true);
      }
      return nextStreetGuidanceBoundary(cache.boundaries, effectiveSide, now);
    };
    setLoading(true);
    setLoadError(false);
    setResult(null);
    setAvailableSides([]);
    setMeterWindows([]);
    setMeterTerms(null);
    setRestrictionWindows([]);
    setTimeLimitedWindows([]);
    setCleaningWindows([]);
    setPresentation({ state: 'unknown', source: null, sources: [], lastSourceSync: null, reasons: [] });
    unavailable();

    const load = async () => {
      cdbg(`load — sideConfidence:${sideConfidence} hasEffectiveSide:${Boolean(effectiveSide)}`);
      try {
        // Include yesterday for overnight occurrences that are still active,
        // through today + MAX_FORWARD_SEARCH_DAYS_AHEAD (NYC civil dates).
        // Bounding the fetch to that horizon avoids reading the
        // suspensions collection's entire history on every card load.
        const todayKey = toNYCDateKey(new Date());
        const suspensions = await readSuspensions(todayKey);
        if (!isCurrent()) return;

        let rules: Array<StreetRuleDoc & { ruleSetVersion?: string }> = [];
        let authoritativeSegment: Record<string, unknown> | null = null;
        const resolvedAreVerified = Array.isArray(resolvedPublicRules)
          && (resolvedRegulationStatus == null || resolvedRegulationStatus === 'verified' || resolvedRegulationStatus === 'partial');
        if (resolvedAreVerified) {
          rules = resolvedPublicRules.map((rule, index) => ({
            id: `response_${index}`,
            ...(rule as StreetRuleDoc),
          }));
          const source = typeof rules[0]?.source === 'string' ? rules[0].source : 'nyc_open_data';
          authoritativeSegment = {
            segmentId,
            streetName,
            status: 'active',
            source,
            provenance: { provider: source },
            confidenceScore: 1,
          };
        } else if (Array.isArray(resolvedPublicRules) && resolvedRegulationStatus && resolvedRegulationStatus !== 'verified') {
          rules = [];
          authoritativeSegment = {
            segmentId,
            streetName,
            status: 'active',
            source: 'nyc_open_data',
            provenance: { provider: 'nyc_open_data' },
            confidenceScore: 1,
            protocolVersion: 2,
          };
        } else {
          const segSnap = await getDoc(doc(db, 'streetSegments', segmentId));
          if (!isCurrent()) return;
          const segment = (typeof segSnap.exists === 'function' ? segSnap.exists() : Boolean(segSnap.exists))
            ? segSnap.data() : null;
          const activeRuleSetVersion = segment?.protocolVersion === 2
            ? segment.activeRuleSetVersion : null;
          const rulesSnap = await getDocs(activeRuleSetVersion
            ? query(
              collection(db, 'streetSegments', segmentId, 'streetRules'),
              where('ruleSetVersion', '==', activeRuleSetVersion),
            )
            : query(
              collection(db, 'streetSegments', segmentId, 'streetRules'),
              where('supersededAt', '==', null),
            ));
          if (!isCurrent()) return;
          const loadedRules = rulesSnap.docs
            .map(d => ({ id: d.id, ...d.data() } as StreetRuleDoc & { ruleSetVersion?: string }))
            .filter(rule => !activeRuleSetVersion || rule.ruleSetVersion === activeRuleSetVersion);
          const selected = filterAuthoritativeRules(segment, loadedRules);
          rules = selected.ok ? selected.rules : [];
          authoritativeSegment = selected.ok ? segment : null;
        }
        cdbg(`streetRules count: ${rules.length}`);
        const nextPresentation = classifyStreetIntelligence(authoritativeSegment, rules);
        cdbg(`presentation state: ${nextPresentation.state} | source: ${nextPresentation.source ?? 'none'}`);
        setPresentation(nextPresentation);

        const cleaningRules = rules.filter(r => r.type === 'streetCleaning' || !r.type);
        const meterRules = rules.filter(r => r.type === 'meter');
        const restrictionSet = rules.filter(r => r.type === 'curbRestrictionSet' || r.type === 'noParking' || r.type === 'noStanding' || r.type === 'noStopping' || r.type === 'timeLimited');
        const allSchedules: CleaningSchedule[] = cleaningRules.flatMap(r => ((r.schedules || []) as CleaningSchedule[]).map(s => ({ ...s, type: 'streetCleaning' as const })));
        const restrictionSchedules: CleaningSchedule[] = restrictionSet.flatMap(r => ((r.schedules || []) as CleaningSchedule[]).map(s => ({
          ...s,
          type: (s.type || r.type) as CleaningSchedule['type'],
          ...(r.type === 'timeLimited' ? { maxStayMinutes: r.maxStayMinutes } : {}),
        })));
        const movement = [
          ...allSchedules,
          ...restrictionSchedules.filter(s => s.type === 'noParking' || s.type === 'noStanding' || s.type === 'noStopping'),
        ];
        const timeLimited = restrictionSchedules.filter(s => s.type === 'timeLimited');
        const meters: MeterWindow[] = meterRules.flatMap(r => (r.schedules || []) as MeterWindow[]);
        const terms = meterRules.find(r => r.meterTerms)?.meterTerms || null;

        cdbg(`total schedules: ${allSchedules.length}`);
        setMeterWindows(meters);
        setMeterTerms(terms);
        setRestrictionWindows(restrictionSchedules.filter(s => s.type === 'noParking' || s.type === 'noStanding' || s.type === 'noStopping'));
        setTimeLimitedWindows(timeLimited);
        setCleaningWindows(allSchedules);

        if (nextPresentation.state !== 'supported') {
          cdbg('UI branch: unknown/unavailable');
          unavailable();
          return;
        }

        if (!effectiveSide) {
          const sides = [...new Set([
            ...allSchedules.map(s => s.side),
            ...restrictionSchedules.map(s => s.side),
            ...meters.map(s => s.side),
          ])].filter(Boolean);
          cdbg(`UI branch: side-picker schedules=${allSchedules.length}`);
          setAvailableSides(sides);
          unavailable();
          return;
        }

        cache = { movement, cleaning: allSchedules, boundaries: [
          ...movement, ...meters.map(window => ({ ...window, side: window.side || effectiveSide })), ...timeLimited,
        ],
          suspensions, date: todayKey };
        clock.recheck();
      } catch {
        if (!isCurrent()) return;
        cdbg('load failed');
        console.warn('StreetIntelligenceCard load failed');
        setLoadError(true);
        unavailable();
        acquisitionFailed = true;
        retryAfter = Date.now() + 60000;
        clock.recheck();
      } finally {
        if (isCurrent()) { setLoadedIdentity(identity); setLoading(false); }
      }
    };

    clock = watchStreetGuidanceClock(recheck);
    load();
    return () => { cancelled = true; clock.dispose(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);

  const debugBlock = isDebugMode && debugLines.length > 0 ? (
    <div style={{ marginTop: 8, padding: '6px 8px', background: 'rgba(0,0,0,0.85)', borderRadius: 8, border: '1px solid #1e75ff55' }}>
      <p style={{ color: 'var(--color-brand)', fontWeight: 700, fontSize: 10, margin: '0 0 4px', fontFamily: 'monospace' }}>StreetIntelCardDebug</p>
      {debugLines.map((l, i) => {
        const isWarn = l.includes('null') || l.includes('no-schedule') || l.includes('side-mismatch') || l.includes('error');
        return <p key={i} style={{ margin: '1px 0', fontSize: 10, color: isWarn ? '#f87171' : '#a3e635', fontFamily: 'monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{l}</p>;
      })}
    </div>
  ) : null;

  const curbVerified = sideConfidence === 'high' && Boolean(parkingSide);
  const identifiedCurb = curbVerified ? (
    <div className="pq-mycar-intel-street">
      <CheckCircle size={14} className="text-[var(--color-text-secondary)] shrink-0" />
      <div>
        <p className="text-sm font-semibold text-[var(--color-text)]">{t('street_intel.curb_identified')}</p>
        {drivingSide === 'left' || drivingSide === 'right' ? (
          <p className="pq-mycar-intel-reason" style={{ marginBottom: 0 }}>
            {t(drivingSide === 'right' ? 'street_intel.parked_right' : 'street_intel.parked_left')}
          </p>
        ) : null}
      </div>
    </div>
  ) : null;
  const parkingUnavailable = (
    <div>
      <p className="text-sm font-semibold text-[var(--color-text)]">{t('street_intel.parking_information_unavailable')}</p>
      <p className="pq-mycar-intel-reason" style={{ marginBottom: 0 }}>
        {t('street_intel.parking_information_unavailable_body')}
      </p>
    </div>
  );

  if (loading || loadedIdentity !== identity) {
    if (curbVerified) {
      return (
        <div className="pq-mycar-intel" role="status">
          {identifiedCurb}
          <p className="pq-mycar-intel-reason" style={{ marginBottom: 0 }}>
            {t('street_intel.parking_information_loading')}
          </p>
        </div>
      );
    }
    return (
      <div className="pq-mycar-intel animate-pulse">
        <div className="h-3 w-24 bg-white/10 rounded mb-3" />
        <div className="h-7 w-48 bg-white/10 rounded mb-2" />
        <div className="h-3 w-36 bg-white/10 rounded" />
      </div>
    );
  }

  if (loadError || presentation.state === 'unknown' || presentation.state === 'caution') {
    if (curbVerified) {
      return (
        <div className="pq-mycar-intel">
          {identifiedCurb}
          {parkingUnavailable}
          {debugBlock}
        </div>
      );
    }
    return <StreetIntelligenceUnavailableCard />;
  }

  if (!effectiveSide) {
    if (availableSides.length === 0) return null;
    return (
      <div className="pq-mycar-intel pq-mycar-intel--caution">
        {identifiedCurb}
        <div className="pq-mycar-intel-street">
          <AlertTriangle size={14} className="text-[var(--color-warning)] shrink-0" />
          <p>{t('street_intel.info_available')}</p>
        </div>
        <p className="text-sm text-white font-semibold mb-1">
          {t('street_intel.which_side')}
        </p>
        <p className="pq-mycar-intel-reason">
          {t('street_intel.schedules_found_street', { street: streetName })}
        </p>
        <div className="pq-mycar-intel-side-btns">
          {availableSides.map(side => (
            <button
              key={side}
              onClick={() => onConfirmSide(side)}
              className="pq-mycar-intel-side-btn"
            >
              {sideLabel(side)}
            </button>
          ))}
        </div>
        {debugBlock}
      </div>
    );
  }

  if (!result) return null;

  const effectiveSideLabel = sideLabel(effectiveSide);
  const diagonalSide = effectiveSide === 'Northeast' || effectiveSide === 'Southeast'
    || effectiveSide === 'Southwest' || effectiveSide === 'Northwest';
  const sideHeader = drivingSide === 'left' || drivingSide === 'right'
    ? `${streetName} · ${t(drivingSide === 'right' ? 'street_intel.parked_right' : 'street_intel.parked_left')}`
    : diagonalSide
      ? `${streetName} · ${effectiveSideLabel}`
      : streetName;
  const sideMeters = meterWindows.filter(window => !window.side || window.side === effectiveSide);
  const sideRestrictions = restrictionWindows.filter(window => !window.side || window.side === effectiveSide);
  const sideTimeLimits = timeLimitedWindows.filter(window => !window.side || window.side === effectiveSide);
  const kindTitle = (kind?: string | null) => {
    if (kind === 'noStanding') return t('street_intel.no_standing');
    if (kind === 'noStopping') return t('street_intel.no_stopping');
    if (kind === 'noParking') return t('street_intel.no_parking');
    return t('street_intel.street_cleaning');
  };
  const restrictionDetails = sideRestrictions.length ? (
    <div className="pq-mycar-intel-reason" style={{ marginTop: 10, marginBottom: 0 }}>
      {sideRestrictions.map((window, index) => (
        <div key={`${window.type}-${index}`} className={index ? 'mt-2' : undefined}>
          <span className="block text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--color-text-secondary)] mb-1">
            {kindTitle(window.type)}
          </span>
          <span className="block">{window.anytime ? t('street_intel.anytime') : formatMeterWindowLabel({
            side: window.side,
            days: window.days,
            startTime: window.startTime || '00:00',
            endTime: window.endTime || '00:00',
          })}</span>
        </div>
      ))}
    </div>
  ) : null;
  const sideCleaning = cleaningWindows.filter(window => !window.side || window.side === effectiveSide);
  const meterDetails = sideMeters.length ? (
    <div className="pq-mycar-intel-reason" style={{ marginTop: 10, marginBottom: 0 }}>
      <span className="block text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--color-text-secondary)] mb-1">
        {t('street_intel.metered_parking')}
      </span>
      <span className="block">{formatMeterWindowLabel(sideMeters[0])}</span>
      <span className="block text-[var(--color-text-secondary)]">{formatMeterStatus(sideMeters)}</span>
      {(meterTerms?.rateDisplay || formatMaxStay(meterTerms?.maxStayMinutes)) && (
        <span className="block text-[var(--color-text-secondary)]">
          {[meterTerms?.rateDisplay, formatMaxStay(meterTerms?.maxStayMinutes)].filter(Boolean).join(' · ')}
        </span>
      )}
    </div>
  ) : (meterAvailability === 'unavailable' || meterAvailability === 'none') ? (
    <p className="pq-mycar-intel-reason" style={{ marginTop: 10, marginBottom: 0 }}>
      {t('street_intel.meter_information_unavailable')}
    </p>
  ) : null;
  const cleaningDetails = sideCleaning.length ? (
    <div className="pq-mycar-intel-reason" style={{ marginTop: 10, marginBottom: 0 }}>
      <span className="block text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--color-text-secondary)] mb-1">
        {t('street_intel.street_cleaning')}
      </span>
      <span className="block">{formatMeterWindowLabel({
        side: sideCleaning[0].side,
        days: sideCleaning[0].days,
        startTime: sideCleaning[0].startTime || '00:00',
        endTime: sideCleaning[0].endTime || '00:00',
      })}</span>
    </div>
  ) : (sideMeters.length || sideRestrictions.length) ? (
    <p className="pq-mycar-intel-reason" style={{ marginTop: 10, marginBottom: 0 }}>
      {t('street_intel.cleaning_schedule_unavailable')}
    </p>
  ) : null;
  const timeLimitDetails = sideTimeLimits.length ? (
    <div className="pq-mycar-intel-reason" style={{ marginTop: 10, marginBottom: 0 }}>
      <span className="block text-[11px] font-semibold uppercase tracking-[0.12em] text-[var(--color-text-secondary)] mb-1">
        {t('street_intel.time_limited')}
      </span>
      {sideTimeLimits.map((limit, index) => {
        const minutes = limit.maxStayMinutes;
        const duration = Number.isSafeInteger(minutes) && minutes! > 0
          ? minutes! % 60 === 0 ? t('street_intel.maximum_hours', { hours: minutes! / 60 })
            : t('street_intel.maximum_minutes', { minutes: minutes! })
          : t('street_intel.maximum_unverified');
        const validTime = (time?: string) => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
        const window = limit.anytime ? t('street_intel.anytime')
          : validTime(limit.startTime) && validTime(limit.endTime) && limit.days?.length
            ? formatMeterWindowLabel({ side: limit.side, days: limit.days, startTime: limit.startTime!, endTime: limit.endTime! })
            : t('street_intel.posted_window_unverified');
        return <div key={index}><span className="block">{duration}</span>
          <span className="block">{window}</span></div>;
      })}
      <span className="block">{t('street_intel.remaining_stay_unverified')}</span>
    </div>
  ) : null;

  if (!result.scheduleDescription && !sideMeters.length && !sideRestrictions.length && !sideTimeLimits.length) {
    if (curbVerified) {
      return (
        <div className="pq-mycar-intel">
          {identifiedCurb}
          {parkingUnavailable}
          {debugBlock}
        </div>
      );
    }
    return (
      <div className="pq-mycar-intel">
        <div className="pq-mycar-intel-street">
          <Leaf size={14} className="text-[var(--color-text-secondary)]" />
          <p>{sideHeader}</p>
        </div>
        <p className="pq-mycar-intel-reason" style={{ marginBottom: 0 }}>
          {confirmedParkingSide
            ? t('street_intel.no_schedule_for_side', { side: effectiveSideLabel.toLowerCase() })
            : t('street_intel.no_schedule_unknown')}
        </p>
        {debugBlock}
      </div>
    );
  }

  const toneClass = result.activeNow
    ? 'pq-mycar-intel--danger'
    : '';
  const iconTone = result.activeNow
    ? 'is-danger'
    : '';
  const datetimeTone = result.activeNow
    ? 'is-danger'
    : '';

  return (
    <div className={`pq-mycar-intel ${toneClass}`}>
      {identifiedCurb}
      <div className="pq-mycar-intel-street">
        <Leaf size={14} className="text-[var(--color-text-secondary)]" />
        <p>{sideHeader}</p>
      </div>

      {result.scheduleDescription ? (
        <>
          {result.activeNow ? (
        <div className="pq-mycar-intel-hero">
          <div className={`pq-mycar-intel-hero-icon ${iconTone}`}>
            <AlertTriangle size={18} />
          </div>
          <div>
            <p className={`pq-mycar-intel-datetime ${datetimeTone}`}>
              {result.anytime
                  ? t('street_intel.restricted')
                  : result.restrictionKind && result.restrictionKind !== 'streetCleaning'
                    ? t('street_intel.restricted_now')
                    : t('street_intel.active_now')}
            </p>
            <p className="pq-mycar-intel-reason" style={{ marginTop: 4, marginBottom: 0 }}>
              {result.restrictionKind && result.restrictionKind !== 'streetCleaning'
                  ? (result.anytime
                    ? `${kindTitle(result.restrictionKind)} · ${t('street_intel.anytime')}`
                    : (result.safeUntil
                      ? t('street_intel.until', { time: formatRestrictionEnd(result.safeUntil, new Date()) })
                      : t('street_intel.end_unverified')))
                  : t('street_intel.active_now_body')}
            </p>
          </div>
        </div>
      ) : result.nextDay ? (
        <div className="pq-mycar-intel-hero">
          <div className={`pq-mycar-intel-hero-icon ${iconTone}`}>
            <CheckCircle size={18} />
          </div>
          <div>
            <p className="pq-mycar-intel-label">
              {t('street_intel.next_posted_restriction')}
            </p>
            <p className={`pq-mycar-intel-datetime ${datetimeTone}`}>
              {result.safeUntil ? formatNYCDateTime(result.safeUntil) : `${result.nextDay} ${result.nextTime}`}
            </p>
          </div>
        </div>
      ) : (
        <div className="pq-mycar-intel-hero">
          <div className={`pq-mycar-intel-hero-icon ${iconTone}`}>
            <CheckCircle size={18} />
          </div>
          <p className="text-sm text-[var(--color-text-secondary)]">{t('street_intel.no_known_upcoming')}</p>
        </div>
      )}
        </>
      ) : null}

      {restrictionDetails}
      {cleaningDetails}
      {timeLimitDetails}
      {meterDetails}
      <p className="pq-mycar-intel-reason">{t(ruleEvidenceLabelKey(presentation.sources))} {t('street_intel.coverage_disclosure')}{' '}
        {/* The block and its side are found with OpenStreetMap data, which must be credited where it is used. */}
        <a className="underline" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap</a>
      </p>

      {debugBlock}
    </div>
  );
};
