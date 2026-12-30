import React, { useRef } from 'react';
import { t, useLang } from '../i18n';
import { AccessibleModal } from './AccessibleModal';

interface AgeNoticeProps {
  onConfirm: () => void;
  onLogout: () => void;
  onDelete: () => void;
  onOpenTerms: () => void;
}

/**
 * Asked once of an account that was already signed in when the 18+ rule arrived. New sign-ins confirm
 * on the phone-number screen and never see this. Someone under 18 can delete the account right here: nobody
 * can do it for them from an e-mail.
 * It lies above the location question (200), and App does not show it while an update is required: a modal makes what is behind it inert,
 * so anything drawn over it would be a screen whose buttons do nothing.
 */
export function AgeNotice({ onConfirm, onLogout, onDelete, onOpenTerms }: AgeNoticeProps) {
  useLang();
  const confirmRef = useRef<HTMLButtonElement>(null);
  return (
    <AccessibleModal
      ariaLabel={t('age.title')}
      initialFocusRef={confirmRef}
      overlayClassName="fixed inset-0 z-[300] bg-black/70 flex items-end sm:items-center justify-center p-4"
      panelClassName="bg-[var(--color-bg)] border border-[var(--color-border)] rounded-2xl p-6 max-w-sm w-full max-h-full overflow-y-auto"
    >
      <h2 className="text-xl font-bold text-[var(--color-text)] mb-2">{t('age.title')}</h2>
      <p className="text-sm text-[var(--color-text-secondary)] mb-3">{t('age.body')}</p>
      <p className="text-[13px] text-[var(--color-text-secondary)] mb-2">{t('age.under')}</p>
      <button type="button" data-age="terms" onClick={onOpenTerms} className="min-h-[44px] text-[13px] font-semibold text-[var(--color-info)] underline">
        {t('legal.terms')}
      </button>
      <button ref={confirmRef} type="button" data-age="confirm" onClick={onConfirm} className="mt-2 w-full min-h-[48px] rounded-xl bg-[var(--color-brand)] text-white font-semibold">
        {t('age.confirm')}
      </button>
      <button type="button" data-age="logout" onClick={onLogout} className="mt-2 w-full min-h-[48px] rounded-xl border border-[var(--color-border)] text-[var(--color-text)] font-medium">
        {t('age.logout')}
      </button>
      <button type="button" data-age="delete" onClick={onDelete} className="mt-2 w-full min-h-[44px] rounded-xl text-[var(--color-danger)] font-medium">
        {t('settings.delete_account')}
      </button>
    </AccessibleModal>
  );
}
