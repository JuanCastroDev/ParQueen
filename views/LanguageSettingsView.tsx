import React, { useState } from 'react';
import { ChevronLeft, Check } from 'lucide-react';
import { t, useLang, getLang } from '../i18n';
import { languageSync } from '../utils/languageSync';

interface LanguageSettingsViewProps {
    user: any;
    onBack: () => void;
}

const LANGS: { code: 'en' | 'es'; labelKey: string }[] = [
    { code: 'en', labelKey: 'settings.language_english' },
    { code: 'es', labelKey: 'settings.language_spanish' },
];

export const LanguageSettingsView: React.FC<LanguageSettingsViewProps> = ({ onBack }) => {
    useLang();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const current = getLang();

    const handleSelect = async (code: 'en' | 'es') => {
        // Choosing the current language again retries a save that failed.
        if ((code === current && !error) || saving) return;
        setSaving(true);
        setError('');
        try {
            // Shows at once and stays on this phone even when the account cannot be reached.
            await languageSync.choose(code);
        } catch {
            setError(t('settings.language_save_error'));
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="min-h-full bg-[var(--color-bg)] text-[var(--color-text)] mobile-safe-top md:pt-4 pb-20 px-4">
            <div className="max-w-md mx-auto flex flex-col">

                {/* Header */}
                <div className="flex items-center justify-between mb-4">
                    <button onClick={onBack} aria-label={t('settings.language_back_aria')} className="w-11 h-11 rounded-full flex items-center justify-center bg-white/5 border border-[var(--color-border)] text-[var(--color-text)] hover:bg-white/10 active:scale-95 transition-all shrink-0">
                        <ChevronLeft size={20} />
                    </button>
                    <h1 className="text-xl font-bold text-[var(--color-text)] tracking-wide">{t('settings.language_title')}</h1>
                    <div className="w-11" />
                </div>

                <div className="space-y-3">
                    <div className="bg-[var(--color-card)] border border-[var(--color-border)] rounded-2xl overflow-hidden">
                        <div role="radiogroup" aria-label={t('settings.language_title')} className="divide-y divide-[var(--color-border)]">
                            {LANGS.map(({ code, labelKey }) => (
                                <button
                                    key={code}
                                    type="button"
                                    role="radio"
                                    aria-checked={current === code}
                                    lang={code}
                                    onClick={() => handleSelect(code)}
                                    disabled={saving}
                                    className="w-full p-4 flex items-center justify-between text-left hover:bg-white/5 active:bg-white/10 transition-colors disabled:opacity-40"
                                >
                                    <span className="font-semibold text-[var(--color-text)] text-sm">{t(labelKey as any)}</span>
                                    {current === code && <Check size={18} className="text-[var(--color-accent)] shrink-0" aria-hidden="true" />}
                                </button>
                            ))}
                        </div>
                    </div>

                    {error && <p role="alert" className="text-[var(--color-danger)] text-xs px-1">{error}</p>}
                </div>
            </div>
        </div>
    );
};
