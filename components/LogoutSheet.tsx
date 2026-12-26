import React, { useEffect, useRef, useState } from 'react';
import { collection, getDocs, limit, orderBy, query, where } from 'firebase/firestore';
import { Bell, BellOff, Car, Clock, Lock, MapPin } from 'lucide-react';
import { db } from '../firebase';
import { t, useLang, getLang } from '../i18n';
import { AccessibleModal } from './AccessibleModal';
import { InlineLoader } from './LoadingScreen';
import { listScannerReminders } from '../utils/scannerReminders';
import { timestampToMillis } from '../utils/pingLifecycle';
import type { MyClaim } from '../views/street-parking/finder/useMyClaim';

interface LogoutSheetProps {
  userId: string | null;
  claim: MyClaim | null;
  onCancel: () => void;
  onReturnToHandoff: (spotId: string) => void;
  /** Rejects when the driver is still logged in. */
  onConfirm: () => Promise<void>;
}

interface Shared {
  handoff: { spotId: string; name: string | null } | null;
  departureMs: number | null;
}

const has = (key: string): boolean => {
  try { return localStorage.getItem(key) !== null; } catch { return false; }
};

const when = (ms: number, withDay: boolean): string => new Date(ms).toLocaleString(getLang() === 'es' ? 'es-US' : 'en-US', {
  timeZone: 'America/New_York',
  ...(withDay ? { weekday: 'short' } : {}),
  hour: 'numeric',
  minute: '2-digit',
});

/** What the driver's own Pings are doing right now. A failed read says nothing rather than guessing. */
async function readShared(uid: string): Promise<Shared> {
  const snap = await getDocs(query(collection(db, 'spots'), where('finderId', '==', uid), orderBy('reportedAt', 'desc'), limit(5)));
  const spots: Array<Record<string, any>> = snap.docs.map(d => ({ ...d.data(), id: d.id }));
  const incoming = spots.find(s => s.status === 'interested' && s.interestedUserId);
  const scheduled = spots.find(s => s.status === 'available' && s.pingMode === 'later' && timestampToMillis(s.reportedAt) > Date.now());
  return {
    handoff: incoming ? { spotId: incoming.id, name: incoming.interestedUserName || null } : null,
    departureMs: scheduled ? timestampToMillis(scheduled.reportedAt) : null,
  };
}

/** Log out asks first and says what stops on this phone (Profile & Settings X-R1). */
export const LogoutSheet: React.FC<LogoutSheetProps> = ({ userId, claim, onCancel, onReturnToHandoff, onConfirm }) => {
  useLang();
  const stayRef = useRef<HTMLButtonElement>(null);
  // Read once: logging out clears these while the sheet is still open.
  const [reminders] = useState(() => listScannerReminders());
  const [hasTimer] = useState(() => has('pq_parking_timer'));
  const [hasParking] = useState(() => has('pq_saved_spot'));
  const [shared, setShared] = useState<Shared>({ handoff: null, departureMs: null });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!userId) return undefined;
    let current = true;
    void readShared(userId).then(result => { if (current) setShared(result); }).catch(() => {});
    return () => { current = false; };
  }, [userId]);

  const handoffSpotId = claim?.spotId ?? shared.handoff?.spotId ?? null;
  const other = (claim ? claim.finderName : shared.handoff?.name) || t('messages.anonymous');

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await onConfirm();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };

  const primary = 'w-full min-h-[48px] rounded-xl bg-[var(--color-brand)] text-white font-semibold flex items-center justify-center gap-2 disabled:opacity-50';
  const secondary = 'w-full min-h-[48px] rounded-xl border border-[var(--color-border)] text-[var(--color-text)] font-medium flex items-center justify-center gap-2 disabled:opacity-50';
  const bullet = (icon: React.ReactNode, text: React.ReactNode) => (
    <li className="flex gap-3">
      <span className="shrink-0 mt-0.5 text-[var(--color-text-secondary)]" aria-hidden="true">{icon}</span>
      <span className="min-w-0">{text}</span>
    </li>
  );
  const logoutButton = (
    <button type="button" onClick={() => { void confirm(); }} disabled={busy} className={handoffSpotId ? secondary : primary}>
      {busy
        ? <InlineLoader size={16} label={t('settings.logout_busy')} />
        : t(failed ? 'settings.logout_retry' : handoffSpotId ? 'settings.logout_anyway' : 'settings.logout')}
    </button>
  );

  return (
    <AccessibleModal
      ariaLabel={t('settings.logout_title')}
      initialFocusRef={stayRef}
      onDismiss={busy ? undefined : onCancel}
      overlayClassName="fixed inset-0 z-50 bg-black/70 flex items-end sm:items-center justify-center p-4"
      panelClassName="bg-[var(--color-bg)] text-[var(--color-text)] border border-[var(--color-border)] rounded-2xl p-5 max-w-sm w-full max-h-[90vh] overflow-y-auto"
    >
      <h2 className="text-xl font-bold mb-3">{t('settings.logout_title')}</h2>

      {handoffSpotId && (
        <div className="mb-4 rounded-xl border border-[var(--color-warning)] p-3">
          <p className="flex gap-2 font-bold text-sm">
            <Car size={17} className="shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
            {t(claim ? 'settings.logout_claimer' : 'settings.logout_sharer', { name: other })}
          </p>
          <p className="mt-1.5 text-[13px] leading-snug text-[var(--color-text-secondary)]">
            {t(claim ? 'settings.logout_claimer_body' : 'settings.logout_sharer_body', { name: other })}
          </p>
        </div>
      )}

      <ul className="space-y-3 text-[13.5px] leading-snug">
        {shared.departureMs !== null && bullet(<Clock size={17} />, t('settings.logout_scheduled', { time: when(shared.departureMs, false) }))}
        {reminders.length > 0 && bullet(<BellOff size={17} />, t(reminders.length === 1 ? 'settings.logout_reminder_one' : 'settings.logout_reminder_many', {
          count: reminders.length,
          list: reminders.map(r => when(r.at, true)).join('; '),
        }))}
        {hasTimer && bullet(<Clock size={17} />, t('settings.logout_timer'))}
        {hasParking && bullet(<MapPin size={17} />, t('settings.logout_parking'))}
        {bullet(<Bell size={17} />, t('settings.logout_push'))}
        {bullet(<Lock size={17} />, t('settings.logout_private'))}
      </ul>

      {failed && <p role="alert" className="mt-3 text-sm text-[var(--color-danger)]">{t('settings.logout_failed')}</p>}

      <div className="mt-5 flex flex-col gap-2.5">
        {handoffSpotId ? (
          <>
            <button ref={stayRef} type="button" disabled={busy} onClick={() => onReturnToHandoff(handoffSpotId)} className={primary}>
              {t('settings.logout_return')}
            </button>
            {logoutButton}
            <button type="button" disabled={busy} onClick={onCancel} className={secondary}>{t('settings.logout_stay')}</button>
          </>
        ) : (
          <>
            {logoutButton}
            <button ref={stayRef} type="button" disabled={busy} onClick={onCancel} className={secondary}>{t('settings.logout_stay')}</button>
          </>
        )}
      </div>
    </AccessibleModal>
  );
};
