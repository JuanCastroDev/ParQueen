import React, { useRef } from 'react';
import { t, useLang } from '../i18n';
import { AccessibleModal } from './AccessibleModal';

interface AgeRefusalProps {
  /** Only someone who is signed in has an account to delete or leave. */
  signedIn: boolean;
  onLogout: () => void;
  onDelete: () => void;
}

/**
 * Apple's age range says under 18 (utils/ageRange.ts). There is no way on from here, and by law the text may
 * not suggest changing the age. Same place on the screen as AgeNotice, which it replaces.
 */
export function AgeRefusal({ signedIn, onLogout, onDelete }: AgeRefusalProps) {
  useLang();
  const titleRef = useRef<HTMLHeadingElement>(null);
  return (
    <AccessibleModal
      ariaLabel={t('age.refused_title')}
      initialFocusRef={titleRef}
      overlayClassName="fixed inset-0 z-[300] bg-black/70 flex items-end sm:items-center justify-center p-4"
      panelClassName="bg-[var(--color-bg)] border border-[var(--color-border)] rounded-2xl p-6 max-w-sm w-full max-h-full overflow-y-auto"
    >
      <h2 ref={titleRef} tabIndex={-1} className="text-xl font-bold text-[var(--color-text)] mb-2 outline-none">{t('age.refused_title')}</h2>
      <p className="text-sm text-[var(--color-text-secondary)]">{t('age.refused_body')}</p>
      {signedIn && (
        <>
          <p className="mt-3 text-[13px] text-[var(--color-text-secondary)]">{t('age.refused_account')}</p>
          <button type="button" data-age-refused="logout" onClick={onLogout} className="mt-4 w-full min-h-[48px] rounded-xl border border-[var(--color-border)] text-[var(--color-text)] font-medium">
            {t('age.logout')}
          </button>
          <button type="button" data-age-refused="delete" onClick={onDelete} className="mt-2 w-full min-h-[44px] rounded-xl text-[var(--color-danger)] font-medium">
            {t('settings.delete_account')}
          </button>
        </>
      )}
    </AccessibleModal>
  );
}
