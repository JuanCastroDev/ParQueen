import React from 'react';
import { t, useLang } from '../i18n';

/**
 * Shown when the server refuses the signed-in driver's own profile, as it does for a suspended
 * account. Without it every screen just reports a connection problem. Suspending switches off
 * sign-in, and deleting needs a fresh one, so the text must not send the driver to Settings.
 */
export function AccountUnavailableNotice({ onDismiss }: { onDismiss: () => void }) {
  useLang();
  return (
    <div role="alert" className="fixed left-3 right-3 top-[calc(env(safe-area-inset-top)+12px)] z-[60] mx-auto max-w-sm rounded-2xl border border-[var(--color-border)] bg-[var(--color-bg)] p-4 shadow-2xl">
      <p className="text-sm font-bold text-[var(--color-text)]">{t('account.unavailable_title')}</p>
      <p className="mt-1 text-[13px] text-[var(--color-muted)]">{t('account.unavailable_body')}</p>
      <button type="button" onClick={onDismiss} className="mt-2 min-h-[44px] px-3 rounded-xl text-[13px] font-bold pq-accent-text">
        {t('account.unavailable_ok')}
      </button>
    </div>
  );
}
