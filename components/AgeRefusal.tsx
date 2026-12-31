import React, { useRef } from 'react';
import { t, useLang } from '../i18n';
import { AccessibleModal } from './AccessibleModal';

interface AgeRefusalProps {
  /** Only someone who is signed in has an account to delete or leave. */
  signedIn: boolean;
  onLogout: () => void;
  onDelete: () => void;
}

const LINK = 'inline-flex min-h-[44px] items-center [overflow-wrap:anywhere] text-[13px] font-semibold text-[var(--color-info)] underline';

/**
 * Apple's age range says under 18 (utils/ageRange.ts). There is no way on from here, and by law the text may
 * not suggest changing the age. Whoever thinks the answer is wrong can write to us; the text asks for no proof,
 * so that nobody sends a document. Same place on the screen as AgeNotice, which it replaces.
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
      <p className="mt-3 text-[13px] text-[var(--color-text-secondary)]">{t('age.refused_appeal')}</p>
      <a data-age-refused="support" href="mailto:support@parqueen.app" className={LINK}>support@parqueen.app</a>
      {signedIn ? (
        <>
          <p className="mt-2 text-[13px] text-[var(--color-text-secondary)]">{t('age.refused_account')}</p>
          <button type="button" data-age-refused="logout" onClick={onLogout} className="mt-4 w-full min-h-[48px] rounded-xl border border-[var(--color-border)] text-[var(--color-text)] font-medium">
            {t('age.logout')}
          </button>
          <button type="button" data-age-refused="delete" onClick={onDelete} className="mt-2 w-full min-h-[44px] rounded-xl text-[var(--color-danger)] font-medium">
            {t('settings.delete_account')}
          </button>
        </>
      ) : (
        <>
          <p className="mt-2 text-[13px] text-[var(--color-text-secondary)]">{t('age.refused_signed_out')}</p>
          <a data-age-refused="delete-page" href="https://parqueen.app/delete-account" target="_blank" rel="noopener noreferrer" className={LINK}>parqueen.app/delete-account</a>
        </>
      )}
    </AccessibleModal>
  );
}
