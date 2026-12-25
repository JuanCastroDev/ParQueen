import React, { useEffect, useState } from 'react';
import { ChevronUp, Clock, Navigation } from 'lucide-react';
import { useLang } from '../../../i18n';
import { InlineLoader } from '../../../components/LoadingScreen';
import { driverNameOf, fmtTime, ft, leftInline } from './format';
import type { MyClaimState } from './useMyClaim';
import './finder.css';

function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

/** P7: the claim stays one tap away on the map, Nearby and Messages, and after the app reopens. */
export const ClaimBar: React.FC<{ state: MyClaimState; onOpen: (spotId: string) => void; className?: string }> = ({ state, onOpen, className }) => {
  useLang();
  const { claim, checking, returned } = state;
  const now = useClock(!!claim);
  if (!claim) return null;

  const address = claim.address || ft('address_unknown');
  const icon = claim.scheduled ? <Clock size={20} aria-hidden="true" /> : <Navigation size={20} aria-hidden="true" />;

  if (checking) {
    return (
      <div className={`pqf pqf-claimbar-wrap${className ? ` ${className}` : ''}`}>
        <div className="pqf-claimbar" role="status" aria-busy="true">
          <span className={`pqf-claimbar-icon${claim.scheduled ? ' is-up' : ''}`} aria-hidden="true"><InlineLoader size={18} /></span>
          <span className="pqf-claimbar-text"><b>{address}</b><span>{ft(offline() ? 'bar_offline' : 'bar_checking')}</span></span>
        </div>
      </div>
    );
  }

  const ended = claim.endsMs > 0 && claim.endsMs <= now;
  const left = leftInline(claim.endsMs, now);
  const sub = ended ? ft('bar_ending')
    : returned === 'restored' ? ft('bar_still_held', { left })
      : returned === 'maps' ? ft('bar_back_from_maps', { left })
        : claim.scheduled ? ft('bar_leaves', { name: driverNameOf(claim.finderName), time: fmtTime(claim.departureMs) })
          : ft('bar_on_your_way', { left });
  const span = claim.endsMs - claim.startedMs;
  const fraction = !claim.scheduled && claim.startedMs > 0 && span > 0
    ? Math.max(0, Math.min(1, (claim.endsMs - now) / span)) : null;

  return (
    <div className={`pqf pqf-claimbar-wrap${className ? ` ${className}` : ''}`}>
      <button
        type="button"
        className="pqf-claimbar"
        onClick={() => onOpen(claim.spotId)}
        aria-label={`${ft(claim.scheduled ? 'sched_label' : 'dock_label')}: ${address}. ${sub}. ${ft(returned === 'restored' ? 'resume' : 'open')}`}
      >
        <span className={`pqf-claimbar-icon${claim.scheduled ? ' is-up' : ''}`} aria-hidden="true">{icon}</span>
        <span className="pqf-claimbar-text"><b>{address}</b><span>{sub}</span></span>
        <span className="pqf-claimbar-go" aria-hidden="true">
          {returned === 'restored' ? ft('resume') : <><ChevronUp size={18} />{ft('open')}</>}
        </span>
        {fraction !== null && <i className="pqf-claimbar-progress" style={{ transform: `scaleX(${fraction})` }} aria-hidden="true" />}
      </button>
    </div>
  );
};
