import React, { useState, useEffect, useRef } from 'react';
import { ChevronLeft, MapPin, Clock, ChevronDown, Handshake, ParkingSquare, Crown } from 'lucide-react';
import { t, useLang, getLang } from '../i18n';
import { InlineLoader, SectionLoader } from '../components/LoadingScreen';
import { createActivityFeed, ACTIVITY_LABEL_KEYS, type ActivityEvent, type ActivityKind } from '../utils/activityHistory';

const PAGE_SIZE = 20;

const SUCCESS = 'bg-green-500/10 text-[var(--color-success)] border-green-500/20';
const ACTIVE = 'bg-blue-500/10 text-[var(--color-accent)] border-blue-500/20';
const NEUTRAL = 'bg-gray-500/10 text-[var(--color-text-secondary)] border-[var(--color-border)]';
const BADGES: Record<ActivityKind, { key: string; style: string }> = {
  live: { key: 'activity.status_active', style: ACTIVE },
  scheduled: { key: 'activity.status_scheduled', style: ACTIVE },
  pending: { key: 'activity.status_pending', style: ACTIVE },
  helped: { key: 'activity.status_helped_driver', style: SUCCESS },
  parked: { key: 'activity.status_parked', style: SUCCESS },
  not_confirmed: { key: 'activity.status_not_confirmed', style: NEUTRAL },
  ended: { key: 'activity.status_completed', style: NEUTRAL },
  completed: { key: 'activity.status_completed', style: NEUTRAL },
  unsuccessful: { key: 'activity.status_unsuccessful', style: 'bg-red-500/10 text-[var(--color-danger)] border-red-500/20' },
};

type Filter = 'all' | 'shared' | 'parked';
const FILTERS: Filter[] = ['all', 'shared', 'parked'];

export const ActivitiesView = ({ user, onBack }: { user: any; onBack: () => void }) => {
  useLang();
  const [items, setItems] = useState<ActivityEvent[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const feedRef = useRef<ReturnType<typeof createActivityFeed> | null>(null);

  /** One page. A failure keeps the rows already shown and is never reported as "no history". */
  const loadPage = async (feed: ReturnType<typeof createActivityFeed>) => {
    setFailed(false);
    try {
      const page = await feed.next();
      if (feedRef.current !== feed) return;
      setItems(current => [...current, ...page]);
      setHasMore(feed.hasMore());
    } catch (err) {
      console.error('Error fetching parking history', (err as { code?: string })?.code ?? 'unknown');
      if (feedRef.current === feed) setFailed(true);
    }
    if (feedRef.current === feed) {
      setLoading(false);
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (!user?.id) return;
    feedRef.current = createActivityFeed(user.id, PAGE_SIZE);
    setItems([]);
    setHasMore(false);
    setLoading(true);
    void loadPage(feedRef.current);
  }, [user?.id, attempt]);

  const handleLoadMore = () => {
    if (loadingMore || !feedRef.current) return;
    setLoadingMore(true);
    void loadPage(feedRef.current);
  };

  const visible = filter === 'all' ? items : items.filter(item => item.role === filter);

  return (
    <div className="min-h-full bg-[var(--color-bg)] text-[var(--color-text)] mobile-safe-top md:pt-4 pb-20 px-4 max-w-md mx-auto">
      <div className="flex items-center gap-4 mb-6">
        <button onClick={onBack} aria-label={t('activity.back_aria')} className="w-11 h-11 rounded-full flex items-center justify-center bg-white/5 border border-[var(--color-border)] text-[var(--color-text)] hover:bg-white/10 transition-all shrink-0">
          <ChevronLeft size={20} />
        </button>
        <div>
          <h1 className="text-xl font-bold text-[var(--color-text)] tracking-wide">{t('activity.title')}</h1>
          <p className="text-xs text-[var(--color-text-secondary)]">{t('activity.subtitle')}</p>
        </div>
      </div>

      {!loading && items.length > 0 && (
        <div role="group" aria-label={t('activity.filter_aria')} className="grid grid-cols-3 gap-1 p-1 mb-3 rounded-2xl bg-[var(--color-card)] border border-[var(--color-border)]">
          {FILTERS.map(value => (
            <button
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
              className={`min-h-[44px] rounded-xl text-xs font-semibold ${filter === value ? 'bg-[var(--color-overlay)] text-[var(--color-text)] border border-[var(--color-border)]' : 'text-[var(--color-text-secondary)]'}`}
            >
              {t(`activity.filter_${value}`)}
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <SectionLoader label={t('common.loading')} className="p-10" />
      ) : failed && items.length === 0 ? (
        <div className="text-center p-10 bg-[var(--color-card)] border border-[var(--color-border)] rounded-2xl">
          <p role="alert" className="text-sm mb-4">{t('activity.load_error')}</p>
          <button type="button" onClick={() => setAttempt(n => n + 1)} className="w-full min-h-[44px] rounded-xl bg-[var(--color-brand)] text-white text-sm font-semibold">
            {t('activity.retry')}
          </button>
        </div>
      ) : items.length === 0 && !hasMore ? (
        <div className="text-center p-10 text-[var(--color-text-secondary)] bg-[var(--color-card)] border border-[var(--color-border)] backdrop-blur-md rounded-2xl">
          <MapPin className="mx-auto mb-3.5 opacity-80" size={32} />
          <p className="text-sm">{t('activity.no_history')}</p>
          <p className="text-xs mt-1">{t('activity.no_history_hint')}</p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {visible.length === 0 && (
            <p className="py-6 text-center text-sm text-[var(--color-text-secondary)]">{t('activity.filter_empty')}</p>
          )}
          {visible.map(item => {
            const locale = getLang() === 'es' ? 'es' : 'en-US';
            const displayDate = item.ts ? new Date(item.ts).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
            const displayAddress = item.address || t(item.role === 'shared' ? 'activity.address_fallback_finder' : 'activity.address_fallback_driver');
            const badge = BADGES[item.kind];
            return (
              <div key={item.key} className="bg-[var(--color-card)] border border-[var(--color-border)] backdrop-blur-md rounded-2xl p-3.5 flex items-center gap-3.5">
                <div className={`p-2 rounded-xl shrink-0 ${item.role === 'shared' ? 'bg-yellow-400/15 text-[var(--color-warning)]' : 'bg-green-500/10 text-[var(--color-success)]'}`}>
                  {item.role === 'shared' ? <Handshake size={18} /> : <ParkingSquare size={18} />}
                </div>
                <div className="flex-1 min-w-0">
                  <h2 data-activity-address className="font-semibold text-sm text-[var(--color-text)] truncate">{displayAddress}</h2>
                  <p className="text-xs text-[var(--color-text)] mt-0.5">{t(ACTIVITY_LABEL_KEYS[item.kind])}</p>
                  <p className="text-[11px] text-[var(--color-text-secondary)] flex items-center gap-1.5 mt-0.5">
                    <Clock size={11} className="shrink-0" />
                    <span>{displayDate}</span>
                  </p>
                </div>
                <span className="shrink-0 flex flex-col items-end gap-1">
                  <span className={`text-[11px] font-bold px-2 py-0.5 rounded-lg border ${badge.style}`}>
                    {t(badge.key)}
                  </span>
                  {item.crowns > 0 && (
                    <span className="inline-flex items-center gap-1 text-xs font-bold text-[var(--color-warning)]">
                      <Crown size={11} aria-hidden="true" />
                      {t(item.crowns === 1 ? 'profile.crowns_singular' : 'profile.crowns_plural', { count: `+${item.crowns}` })}
                    </span>
                  )}
                </span>
              </div>
            );
          })}

          {failed && <p role="alert" className="text-center text-xs text-[var(--color-danger)]">{t('activity.load_more_error')}</p>}
          {hasMore && (
            <button
              onClick={handleLoadMore}
              disabled={loadingMore}
              aria-busy={loadingMore}
              data-activity-more
              className="w-full min-h-[44px] rounded-xl text-xs font-semibold bg-white/5 border border-[var(--color-border)] hover:bg-white/10 transition-all text-[var(--color-text-secondary)] flex items-center justify-center gap-1.5"
            >
              {loadingMore ? (
                <InlineLoader size={16} label={t('common.loading')} className="text-[var(--color-brand)]" />
              ) : (
                <>
                  <ChevronDown size={14} />
                  {t(failed ? 'activity.retry' : 'activity.load_more')}
                </>
              )}
            </button>
          )}
          <p className="text-center text-[11px] text-[var(--color-text-secondary)] pt-1">{t('activity.not_listed')}</p>
        </div>
      )}
    </div>
  );
};
