import React, { useEffect, useRef, useState } from 'react';
import { t, useLang } from '../i18n';
import { useModalAccessibility } from '../hooks/useModalAccessibility';
import { isUpdateRequired } from '../utils/appVersionGate';

/**
 * Takes the place of the app when this build is no longer supported. See utils/appVersionGate.
 * What it wraps is unmounted, not covered: a hidden button could still be tapped, focused or read out.
 */
export const UpdateRequiredGate: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
    useLang();
    const [required, setRequired] = useState(false);
    const dialogRef = useRef<HTMLDivElement>(null);
    // No way past it, so Escape does nothing.
    useModalAccessibility({ isOpen: required, dialogRef, onEscape: () => {} });

    useEffect(() => {
        let cancelled = false;
        void isUpdateRequired().then(result => { if (!cancelled) setRequired(result); });
        return () => { cancelled = true; };
    }, []);

    if (!required) return <>{children}</>;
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
