import React, { useRef } from 'react';
import { Car, Crown, MapPin, RotateCcw } from 'lucide-react';
import { InlineLoader } from '../../../components/LoadingScreen';
import { useModalAccessibility } from '../../../hooks/useModalAccessibility';
import { t, useLang } from '../../../i18n';
import { ft } from './format';
import { Btn } from './parts';
import './finder.css';

/** The private parking location saved after a confirmed handoff. null: there is nothing to say about it. */
export type ParkedSave = 'saving' | 'saved' | 'failed' | null;

interface ParkedScreenProps {
  finderName?: string | null;
  address: string;
  save: ParkedSave;
  /** Repeats only the private save: the handoff and the Crown are already recorded. */
  onRetrySave?: () => void;
  onManage: () => void;
  onBackToMap: () => void;
}

/** "You're parked!", shown only after the server has confirmed the handoff. */
export const ParkedScreen: React.FC<ParkedScreenProps> = ({ finderName, address, save, onRetrySave, onManage, onBackToMap }) => {
  useLang();
  const root = useRef<HTMLDivElement>(null);
  useModalAccessibility({ isOpen: true, dialogRef: root, onEscape: onBackToMap });
  const name = (finderName || '').trim();

  return (
    <div ref={root} className="pqf pqf-parked" role="dialog" aria-modal="true" aria-labelledby="pq-parked-title">
      <div className="pqf-mark" aria-hidden="true">
        <div className="ping-ring" /><div className="ping-ring ping-ring-2" /><div className="ping-ring ping-ring-3" />
        <span className="pqf-glow" />
        <img src="/Parqueen_Logo.png" alt="" className="ping-logo-drop" />
      </div>
      <div className="pqf-parked-card">
        <h2 id="pq-parked-title">{t('handoff.youre_parked')}</h2>
        <p className="is-kind">{ft('parked_kind')}</p>
        <p>{name ? ft('parked_thanks', { name }) : t('handoff.finder_helped_anon')}</p>
        <span className="pqf-crown">
          <Crown size={16} aria-hidden="true" />
          <span data-testid="handoff-crown-copy">{t('handoff.crown_earned')}</span>
        </span>

        {save === 'saved' && (
          <div className="pqf-saved" role="status">
            <MapPin size={18} aria-hidden="true" />
            <span><b>{ft('save_done')}</b>{ft('save_done_sub', { address: address || ft('address_unknown') })}</span>
          </div>
        )}
        {save === 'saving' && (
          <div className="pqf-saved" role="status" aria-busy="true">
            <InlineLoader size={18} />
            <span><b>{ft('save_busy')}</b>{ft('save_private')}</span>
          </div>
        )}
        {save === 'failed' && (
          <div className="pqf-error" role="alert"><span>{ft('save_failed', { name: name || ft('driver') })}</span></div>
        )}

        <div className="pqf-actions">
          {save === 'failed' ? (
            <Btn onClick={onRetrySave}><RotateCcw size={18} aria-hidden="true" />{ft('save_retry')}</Btn>
          ) : (
            <Btn onClick={onManage} disabled={save === 'saving'}>
              <Car size={18} aria-hidden="true" />{ft('manage_parking')}
            </Btn>
          )}
          <Btn kind="secondary" onClick={onBackToMap}>{ft('back_to_map')}</Btn>
        </div>
      </div>
    </div>
  );
};
