import React, { useEffect, useRef, useState } from 'react';
import { t, useLang } from '../i18n';
import { useModalAccessibility } from '../hooks/useModalAccessibility';
import { isUpdateRequired } from '../utils/appVersionGate';

/** Covers the app when this build is no longer supported. See utils/appVersionGate. */
export const UpdateRequiredGate: React.FC<{ onRequired?: () => void }> = ({ onRequired }) => {
    useLang();
    const [required, setRequired] = useState(false);
    const dialogRef = useRef<HTMLDivElement>(null);
    // No way past it, so Escape does nothing.
    useModalAccessibility({ isOpen: required, dialogRef, onEscape: () => {} });

    useEffect(() => {
        let cancelled = false;
        void isUpdateRequired().then(result => {
            if (cancelled) return;
            setRequired(result);
            if (result) onRequired?.();
        });
        return () => { cancelled = true; };
    }, []);

    if (!required) return null;
    return (
        <div
            ref={dialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="update-required-title"
            aria-describedby="update-required-body"
            tabIndex={-1}
            className="fixed inset-0 z-[9999] flex flex-col items-center justify-center gap-3 overflow-y-auto p-6 text-center bg-[var(--color-bg)] text-[var(--color-text)]"
        >
            <h1 id="update-required-title" className="text-2xl font-bold">{t('update_required.title')}</h1>
            <p id="update-required-body" className="max-w-sm text-[var(--color-text-secondary)]">{t('update_required.body')}</p>
        </div>
    );
};
