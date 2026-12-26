import React, { useState } from 'react';
import { ScanLine } from 'lucide-react';
import { t, useLang } from '../i18n';
import { hasAiPhotoConsent, revokeAiPhotoConsent } from '../utils/aiPhotoConsent';

/**
 * Shows whether sign photos may be sent to Google's AI and lets that be taken back.
 * It can only be turned on at the Scanner, where the full question is asked.
 */
export const AiPhotoConsentRow: React.FC<{ userId: string | null; rowClass: string }> = ({ userId, rowClass }) => {
  useLang();
  const [given, setGiven] = useState(() => hasAiPhotoConsent(userId));

  return (
    <button
      type="button"
      role="switch"
      aria-label={t('settings.ai_photos')}
      aria-checked={given}
      disabled={!given}
      onClick={() => { revokeAiPhotoConsent(userId); setGiven(false); }}
      className={`${rowClass} disabled:opacity-60`}
    >
      <span className="pq-row-icon" aria-hidden="true">
        <ScanLine size={17} />
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-[15px] font-semibold text-[var(--color-text)] leading-snug">{t('settings.ai_photos')}</span>
        <span className="block mt-0.5 text-[12.5px] leading-snug text-[var(--color-text-secondary)]">
          {t(given ? 'settings.ai_photos_on' : 'settings.ai_photos_off')}
        </span>
      </span>
      <span className={`pq-switch${given ? ' pq-switch--on' : ''}`} aria-hidden="true">
        <span className="pq-switch-thumb" />
      </span>
    </button>
  );
};
