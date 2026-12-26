import React, { useEffect, useState } from 'react';
import { ChevronLeft, Bell } from 'lucide-react';
import { t, useLang } from '../i18n';
import { doc, getDoc, updateDoc } from 'firebase/firestore';
import { setPushDevicePaused } from '../utils/pushDevice';
import { PUSH_DEVICE_ID_KEY } from '../utils/deviceStatePolicy';
import { db } from '../firebase';
import { NotificationEnableCard } from '../components/NotificationEnableCard';
import { SignReminderList } from './sign-scanner/SignReminders';
import { deriveNotificationPresentation } from '../utils/notificationPresentation';
import { RADIUS_OPTIONS, DEFAULT_RADIUS } from '../utils/notificationRadius';
import type { NotificationRuntimeState } from '../utils/notificationRegistration';

interface NotificationsSettingsViewProps {
    user: any;
    onBack: () => void;
    notificationRuntime?: NotificationRuntimeState | null;
    notificationBusy?: boolean;
    onEnableNotifications?: () => void;
    onRecheckNotifications?: () => void;
}

// Reminders the driver asked for have their own switches. The server sends them unless one is off, even with
// nearby alerts off (functions/pushTargets.js). There is no "messages" switch: nothing sends that push yet.
const PUSH_CATEGORY_ROWS = [
    ['handoffs', 'settings.push_handoffs', 'settings.push_handoffs_detail'],
    ['cleaning', 'settings.push_cleaning', 'settings.push_cleaning_detail'],
] as const;
type PushCategory = typeof PUSH_CATEGORY_ROWS[number][0];

const Toggle = ({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) => (
    <button
        onClick={() => !disabled && onChange(!checked)}
        disabled={disabled}
        role="switch"
        aria-label={label}
        aria-checked={checked}
        className="shrink-0 h-11 flex items-center disabled:opacity-40"
    >
        <span className={`relative block w-11 h-6 rounded-full transition-colors ${checked ? 'bg-[var(--color-brand)]' : 'bg-[var(--color-border)]'}`}>
            <span className={`absolute top-0.5 left-[2px] w-5 h-5 rounded-full shadow transition-transform ${checked ? 'translate-x-5 bg-white' : 'bg-white dark:bg-gray-300'}`} />
        </span>
    </button>
);

// Imported, not redeclared: the Nearby Activity feed queries this same list.

export const NotificationsSettingsView: React.FC<NotificationsSettingsViewProps> = ({
    user,
    onBack,
    notificationRuntime,
    notificationBusy = false,
    onEnableNotifications,
    onRecheckNotifications,
}) => {
    const lang = useLang();
    const [enabled, setEnabled] = useState<boolean>(user?.notificationsEnabled ?? true);
    const [radius, setRadius] = useState<number>(user?.notificationRadius ?? DEFAULT_RADIUS);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    useEffect(() => {
        setEnabled(user?.notificationsEnabled ?? true);
    }, [user?.notificationsEnabled]);
    // The radius belongs to the account: a change on another phone shows here.
    useEffect(() => {
        setRadius(user?.notificationRadius ?? DEFAULT_RADIUS);
    }, [user?.notificationRadius]);

    // This phone's own pause. Null when the phone isn't registered for push, so there is no switch to show.
    const [pushPaused, setPushPaused] = useState<boolean | null>(null);
    useEffect(() => {
        let current = true;
        const read = async () => {
            try {
                const id = localStorage.getItem(PUSH_DEVICE_ID_KEY);
                if (!user?.id || !id) return;
                const snap = await getDoc(doc(db, 'users', user.id, 'devices', id));
                if (current && snap.exists()) setPushPaused(snap.data().paused === true);
            } catch {
                // Unreadable: show no switch rather than a guessed position.
            }
        };
        void read();
        return () => { current = false; };
    }, [user?.id, notificationRuntime?.registration]);
    const deliveryEnabled = notificationRuntime === undefined
        ? enabled
        : deriveNotificationPresentation(enabled, notificationRuntime ?? null).kind === 'enabled';

    const writePref = async (field: string, value: boolean | number) => {
        if (!user?.id) return;
        setSaving(true);
        setError('');
        try {
            await updateDoc(doc(db, 'users', user.id, 'private', 'preferences'), { [field]: value });
        } catch {
            setError(t('settings.pref_save_error'));
            // revert local state
            if (field === 'notificationsEnabled') setEnabled(v => !v);
            if (field === 'notificationRadius') setRadius(user?.notificationRadius ?? DEFAULT_RADIUS);
        } finally {
            setSaving(false);
        }
    };

    // What the driver last picked here, shown until the account snapshot says the same.
    const [picked, setPicked] = useState<Partial<Record<PushCategory, boolean>>>({});
    const categoryOn = (category: PushCategory) => picked[category] ?? user?.pushCategories?.[category] ?? true;

    const handleCategory = async (category: PushCategory, value: boolean) => {
        if (!user?.id) return;
        setPicked(previous => ({ ...previous, [category]: value }));
        setSaving(true);
        setError('');
        try {
            await updateDoc(doc(db, 'users', user.id, 'private', 'preferences'), { [`pushCategories.${category}`]: value });
        } catch {
            setError(t('settings.pref_save_error'));
            setPicked(previous => ({ ...previous, [category]: !value }));
        } finally {
            setSaving(false);
        }
    };

    const handlePushOnPhone = async (on: boolean) => {
        if (!user?.id) return;
        setPushPaused(!on);
        setSaving(true);
        setError('');
        try {
            await setPushDevicePaused(user.id, !on);
        } catch {
            setError(t('settings.pref_save_error'));
            setPushPaused(on);
        } finally {
            setSaving(false);
        }
    };

    const handleToggle = (v: boolean) => {
        if (v) {
            onEnableNotifications?.();
            return;
        }
        setEnabled(false);
        writePref('notificationsEnabled', false);
    };

    const handleRadius = (r: number) => {
        setRadius(r);
        writePref('notificationRadius', r);
    };

    return (
        <div className="min-h-full bg-[var(--color-bg)] text-[var(--color-text)] mobile-safe-top md:pt-4 pb-20 px-4">
            <div className="max-w-md mx-auto flex flex-col">

                {/* Header */}
                <div className="flex items-center justify-between mb-4">
                    <button onClick={onBack} aria-label={t('settings.notif_settings_back_aria')} className="w-11 h-11 rounded-full flex items-center justify-center bg-white/5 border border-[var(--color-border)] text-[var(--color-text)] hover:bg-white/10 active:scale-95 transition-all shrink-0">
                        <ChevronLeft size={20} />
                    </button>
                    <h1 className="text-xl font-bold text-[var(--color-text)] tracking-wide">{t('settings.notif_settings_title')}</h1>
                    <div className="w-11" />
                </div>

                <div className="space-y-3">
                    {onEnableNotifications && onRecheckNotifications && (
                        <NotificationEnableCard
                            runtime={notificationRuntime ?? null}
                            productPreferenceEnabled={enabled}
                            busy={notificationBusy}
                            onEnable={onEnableNotifications}
                            onRecheck={onRecheckNotifications}
                        />
                    )}
                    <div className="bg-[var(--color-card)] border border-[var(--color-border)] rounded-2xl overflow-hidden">
                        <div className="divide-y divide-[var(--color-border)]">

                            {/* Enable toggle */}
                            <div className="p-4 flex items-center justify-between gap-3">
                                <div className="flex items-center gap-3.5 min-w-0">
                                    <div className="bg-[#1e75ff]/10 p-2.5 rounded-xl text-[var(--color-info)] shrink-0"><Bell size={18} /></div>
                                    <div className="min-w-0">
                                        <h3 className="font-bold text-[var(--color-text)] text-sm">{t('settings.notifications')}</h3>
                                        <p className="text-xs text-[var(--color-text-secondary)] mt-0.5 leading-snug">{t('settings.notif_description')}</p>
                                    </div>
                                </div>
                                <Toggle label={t('settings.notifications')} checked={deliveryEnabled} onChange={handleToggle} disabled={saving || notificationBusy} />
                            </div>

                            {/* Radius chips — only when enabled */}
                            {deliveryEnabled && (
                                <div className="p-4">
                                    <p className="text-xs font-bold text-[var(--color-text-secondary)] uppercase tracking-wider mb-3">{t('settings.notif_radius')}</p>
                                    <div className="flex gap-2 flex-wrap">
                                        {RADIUS_OPTIONS.map(r => (
                                            <button
                                                key={r}
                                                onClick={() => handleRadius(r)}
                                                disabled={saving}
                                                aria-pressed={radius === r}
                                                className={`min-h-[44px] px-4 rounded-full text-sm font-semibold transition-all active:scale-95 disabled:opacity-40 ${radius === r ? 'bg-[var(--color-brand)] text-white' : 'bg-white/5 border border-[var(--color-border)] text-[var(--color-text-secondary)]'}`}
                                            >
                                                {r} mi
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>

                    <div className="bg-[var(--color-card)] border border-[var(--color-border)] rounded-2xl overflow-hidden divide-y divide-[var(--color-border)]">
                        {pushPaused !== null && (
                            <div className="p-4 flex items-center justify-between gap-3">
                                <div className="min-w-0">
                                    <h3 className="font-bold text-[var(--color-text)] text-sm">{t('settings.push_this_phone')}</h3>
                                    <p className="text-xs text-[var(--color-text-secondary)] mt-0.5 leading-snug">{t('settings.push_this_phone_detail')}</p>
                                </div>
                                <Toggle label={t('settings.push_this_phone')} checked={!pushPaused} onChange={v => { void handlePushOnPhone(v); }} disabled={saving} />
                            </div>
                        )}
                        {PUSH_CATEGORY_ROWS.map(([category, titleKey, detailKey]) => (
                            <div key={category} className="p-4 flex items-center justify-between gap-3">
                                <div className="min-w-0">
                                    <h3 className="font-bold text-[var(--color-text)] text-sm">{t(titleKey)}</h3>
                                    <p className="text-xs text-[var(--color-text-secondary)] mt-0.5 leading-snug">{t(detailKey)}</p>
                                </div>
                                <Toggle label={t(titleKey)} checked={categoryOn(category)} onChange={v => { void handleCategory(category, v); }} disabled={saving} />
                            </div>
                        ))}
                    </div>

                    {error && <p role="alert" className="text-[var(--color-danger)] text-xs px-1">{error}</p>}

                    {/* Reminders set from a scanned sign live on this phone, whatever the push switches say. */}
                    <div className="pq-scan pq-scan--embed"><SignReminderList lang={lang} place="settings" /></div>
                </div>
            </div>
        </div>
    );
};
