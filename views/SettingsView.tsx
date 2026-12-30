import React, { useState, useRef, useEffect } from 'react';
import { Share } from '@capacitor/share';
import { useFocusOnMount } from '../hooks/useFocusOnMount';
import { ChevronLeft, ChevronRight, Edit, Mail, Bell, Moon, LogOut, Trash2, Check, AlertCircle, Navigation, Phone, Play, Globe, Shield, FileText, MessageCircle, UserRoundX, Share2 } from 'lucide-react';
import { t, useLang, getLang } from '../i18n';
import { doc, updateDoc } from 'firebase/firestore';
import { db } from '../firebase';
import { AppView } from '../types';
import { getNotificationsSummaryState, getLocationSummaryState } from '../utils/settingsSummary';
import { blockedUsersSummary } from '../utils/blockedUsersSummary';
import type { LocationPermissionState } from '../utils/nearbyActivity';
import type { NotificationRuntimeState } from '../utils/notificationRegistration';
import { LEGAL_PATHS } from '../utils/legalRoutes';
import type { ThemePreference } from '../utils/themePreference';
import { isAndroidSharePlatform } from '../utils/sharePlatform';
import { AnalyticsConsentSwitch } from './AnalyticsConsentSwitch';
import { productAnalyticsBuilt } from '../utils/posthogAnalyticsRuntime';
import { AiPhotoConsentRow } from './AiPhotoConsentRow';
import { getAppInfo, type AppInfo } from '../utils/nativeBridge';
import { maskPhoneNumber } from '../utils/reauthBeforeDelete';

interface SettingsViewProps {
    user: any;
    setView: (view: AppView) => void;
    onBack: () => void;
    onLogout: () => void;
    onDeleteAccount: () => void;
    onPreviewOnboarding?: () => void;
    onPreviewLocation?: () => void;
    themePreference: ThemePreference;
    onThemeChange: (preference: ThemePreference) => void;
    permissionState?: LocationPermissionState;
    notificationRuntime?: NotificationRuntimeState | null;
    /** The sign-in number. Shown to its owner only, masked until asked. */
    phoneNumber?: string | null;
}

const focusRing = 'focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:outline-none';
const PARQUEEN_SHARE_URL = 'https://parqueen.app/';
const isShareCancellation = (error: unknown) => (
    error instanceof Error && (error.name === 'AbortError' || error.message === 'Share canceled')
);

const THEME_OPTIONS = [
    ['system', 'settings.appearance_system'],
    ['light', 'settings.appearance_light'],
    ['dark', 'settings.appearance_dark'],
] as const;

// One row language for the whole screen: icon, title, optional detail, and a
// trailing chevron only when the row navigates somewhere.
const RowBody = ({ icon, title, detail, trailing, tone = 'primary' }: {
    icon: React.ReactNode;
    title: React.ReactNode;
    detail?: React.ReactNode;
    trailing?: React.ReactNode;
    tone?: 'primary' | 'quiet' | 'bare';
}) => (
    <>
        <span className={`pq-row-icon${tone === 'quiet' ? ' pq-row-icon--quiet' : tone === 'bare' ? ' pq-row-icon--bare' : ''}`} aria-hidden="true">{icon}</span>
        <span className="flex-1 min-w-0">
            <span className={`block ${tone === 'primary' ? 'text-[15px]' : tone === 'quiet' ? 'text-[14px]' : 'text-[13.5px]'} font-semibold text-[var(--color-text)] leading-snug`}>{title}</span>
            {detail && <span className="block mt-0.5 text-[12.5px] leading-snug text-[var(--color-text-secondary)]">{detail}</span>}
        </span>
        {trailing}
    </>
);

const Chevron = () => <ChevronRight size={17} className="pq-row-chevron shrink-0" aria-hidden="true" />;

export const SettingsView: React.FC<SettingsViewProps> = ({ user, setView, onBack, onLogout, onDeleteAccount, onPreviewOnboarding, onPreviewLocation, themePreference, onThemeChange, permissionState, notificationRuntime, phoneNumber }) => {
    useLang();
    const [phoneShown, setPhoneShown] = useState(false);
    const [shareStatus, setShareStatus] = useState<'shared' | 'copied' | 'manual' | null>(null);
    const headingRef = useRef<HTMLHeadingElement>(null);
    useFocusOnMount(headingRef);
    // The installed version, read from the phone. On the web there is no real number to show.
    const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
    useEffect(() => {
        let current = true;
        void getAppInfo().then(info => { if (current) setAppInfo(info); });
        return () => { current = false; };
    }, []);

    const handleShare = async () => {
        setShareStatus(null);
        if (isAndroidSharePlatform()) {
            try {
                const result = await Share.share({
                    title: 'ParQueen',
                    text: t('settings.share_text'),
                    url: PARQUEEN_SHARE_URL,
                    dialogTitle: t('settings.share_parqueen'),
                });
                if (!result.activityType) return;
                setShareStatus('shared');
                return;
            } catch (error) {
                if (isShareCancellation(error)) return;
            }
        } else if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
            try {
                await navigator.share({
                    title: 'ParQueen',
                    text: t('settings.share_text'),
                    url: PARQUEEN_SHARE_URL,
                });
                setShareStatus('shared');
                return;
            } catch (error) {
                if (isShareCancellation(error)) return;
            }
        }

        try {
            if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
            await navigator.clipboard.writeText(PARQUEEN_SHARE_URL);
            setShareStatus('copied');
        } catch {
            setShareStatus('manual');
        }
    };

    const notifSummary = getNotificationsSummaryState(
        user?.notificationsEnabled ?? true,
        user?.notificationRadius ?? 1,
        notificationRuntime,
    );
    const locSummary = permissionState
        ? getLocationSummaryState(permissionState)
        : null;
    const blockedSummary = blockedUsersSummary(user?.blockedUsers?.length ?? 0);

    // Inset ring: grouped surfaces clip overflow, so an outer ring would lose its sides.
    const rowClass = `pq-settings-row w-full flex items-center gap-3.5 px-4 py-3 text-left ${focusRing} focus-visible:ring-inset`;

    return (
        <div className="pq-settings mobile-safe-top md:pt-4 min-h-full bg-[var(--color-bg)] text-[var(--color-text)] px-4 pb-12">
            <div className="max-w-md mx-auto flex flex-col">

                {/* Header — same icon-button language and centred title as Profile.
                    Settings is a pushed screen, so it keeps its Back control. */}
                <header className="relative flex items-center justify-center h-11">
                    <button
                        onClick={onBack}
                        aria-label={t('settings.back_aria')}
                        className={`pq-icon-btn absolute left-0 top-0 bg-[var(--color-overlay)] border border-[var(--color-border)] ${focusRing}`}
                    >
                        <ChevronLeft size={20} aria-hidden="true" />
                    </button>
                    <h1 ref={headingRef} tabIndex={-1} className="text-[17px] font-extrabold tracking-tight focus:outline-none">
                        {t('settings.title')}
                    </h1>
                </header>

                {/* ── Account ────────────────────────────────────────────── */}
                <section aria-labelledby="pq-set-account" className="mt-6">
                    <h2 id="pq-set-account" className="pq-group-label">{t('settings.section_account')}</h2>
                    <div className="pq-group">
                        <button onClick={() => setView(AppView.EDIT_PROFILE)} className={rowClass}>
                            <RowBody icon={<Edit size={17} />} title={t('settings.edit_profile')} detail={t('settings.edit_profile_subtitle')} trailing={<Chevron />} />
                        </button>
                        <button onClick={() => setView(AppView.BLOCKED_USERS)} className={rowClass}>
                            <RowBody
                                icon={<UserRoundX size={17} />}
                                title={t('settings.blocked_users')}
                                detail={t(blockedSummary.key, blockedSummary.params)}
                                trailing={<Chevron />}
                            />
                        </button>

                        {phoneNumber && (
                            <div className={rowClass}>
                                <RowBody
                                    icon={<Phone size={17} />}
                                    title={t('settings.phone_number')}
                                    detail={<>
                                        <span className="block">{phoneShown ? phoneNumber : maskPhoneNumber(phoneNumber)}</span>
                                        <span className="block mt-1">{t('settings.phone_private')}</span>
                                    </>}
                                    trailing={
                                        <button type="button" onClick={() => setPhoneShown(shown => !shown)} className={`shrink-0 min-h-[44px] min-w-[44px] px-2 rounded-xl text-[13px] font-bold pq-accent-text ${focusRing}`}>
                                            {t(phoneShown ? 'settings.phone_hide' : 'settings.phone_show')}
                                        </button>
                                    }
                                />
                            </div>
                        )}

                        {/* Email is read-only: ParQueen collects no new addresses. A saved one is shown as it is. */}
                        {user?.email && (
                            <div className={rowClass}>
                                <RowBody
                                    icon={<Mail size={17} />}
                                    title={
                                        <span className="flex items-center gap-2 flex-wrap">
                                            {t('settings.email_address')}
                                            {user.emailVerified
                                                ? <span className="pq-badge pq-badge--ok"><Check size={11} aria-hidden="true" />{t('settings.email_verified')}</span>
                                                : <span className="pq-badge pq-badge--warn"><AlertCircle size={11} aria-hidden="true" />{t('settings.email_unverified')}</span>}
                                        </span>
                                    }
                                    detail={<>
                                        <span className="pq-settings-email block truncate" title={user.email}>{user.email}</span>
                                        <span className="block mt-1">{t('settings.email_unused')}</span>
                                    </>}
                                />
                            </div>
                        )}
                    </div>
                </section>

                {/* ── Preferences ────────────────────────────────────────── */}
                <section aria-labelledby="pq-set-prefs" className="mt-7">
                    <h2 id="pq-set-prefs" className="pq-group-label">{t('settings.section_preferences')}</h2>
                    <div className="pq-group">
                        <button onClick={() => setView(AppView.NOTIFICATIONS_SETTINGS)} className={rowClass}>
                            <RowBody
                                icon={<Bell size={17} />}
                                title={t('settings.notifications')}
                                detail={<>{t(notifSummary.statusKey)}{notifSummary.showRadius && `${t('settings.location_summary_separator')}${notifSummary.radius} mi`}</>}
                                trailing={<Chevron />}
                            />
                        </button>

                        <button onClick={() => setView(AppView.LOCATION_SETTINGS)} className={rowClass}>
                            <RowBody
                                icon={<Navigation size={17} />}
                                title={t('settings.location')}
                                detail={locSummary && t(locSummary.permissionKey)}
                                trailing={<Chevron />}
                            />
                        </button>

                        <div className="pq-settings-row px-4 py-3">
                            <div className="flex items-center gap-3.5">
                                <RowBody
                                    icon={<Moon size={17} />}
                                    title={<span id="pq-set-appearance">{t('settings.appearance')}</span>}
                                    detail={t(themePreference === 'system' ? 'settings.appearance_system_detail' : 'settings.appearance_fixed_detail')}
                                />
                            </div>
                            <div role="radiogroup" aria-labelledby="pq-set-appearance" className="mt-3 flex gap-2">
                                {THEME_OPTIONS.map(([value, labelKey]) => (
                                    <button
                                        key={value}
                                        type="button"
                                        role="radio"
                                        aria-checked={themePreference === value}
                                        onClick={() => onThemeChange(value)}
                                        className={`flex-1 min-h-[44px] px-2 rounded-xl border text-[13px] font-semibold ${themePreference === value ? 'border-[var(--color-brand)] bg-[var(--color-brand)] text-white' : 'border-[var(--color-border)] text-[var(--color-text-secondary)]'} ${focusRing}`}
                                    >
                                        {t(labelKey)}
                                    </button>
                                ))}
                            </div>
                        </div>

                        {productAnalyticsBuilt() && (
                            <AnalyticsConsentSwitch
                                userId={user?.id ?? null}
                                rowClass={rowClass}
                            />
                        )}

                        <AiPhotoConsentRow
                            key={user?.id ?? 'signed-out'}
                            userId={user?.id ?? null}
                            rowClass={rowClass}
                        />

                        <button onClick={() => setView(AppView.LANGUAGE_SETTINGS)} className={rowClass}>
                            <RowBody
                                icon={<Globe size={17} />}
                                title={t('settings.language')}
                                detail={getLang() === 'en' ? t('settings.language_english') : t('settings.language_spanish')}
                                trailing={<Chevron />}
                            />
                        </button>
                    </div>
                </section>

                {/* ── Help & Support — open list, lighter than the groups ─── */}
                <section aria-labelledby="pq-set-help" className="mt-7">
                    <h2 id="pq-set-help" className="pq-group-label">{t('settings.section_help')}</h2>
                    <div className="pq-plain-list">
                        <button
                            onClick={() => {
                                localStorage.removeItem('parqueenAppTourSeen_v1');
                                setView(AppView.MAP);
                            }}
                            className={`${rowClass} px-1`}
                        >
                            <RowBody tone="quiet" icon={<Play size={16} />} title={t('tour.replay_label')} detail={t('tour.replay_subtitle')} trailing={<Chevron />} />
                        </button>
                        {onPreviewOnboarding && (
                            <button type="button" data-testid="settings-preview-onboarding" onClick={onPreviewOnboarding} className={`${rowClass} px-1`}>
                                <RowBody tone="quiet" icon={<Play size={16} />} title={t('settings.onboarding_preview')} detail={t('settings.onboarding_preview_subtitle')} trailing={<Chevron />} />
                            </button>
                        )}
                        {onPreviewLocation && (
                            <button type="button" data-testid="settings-preview-location" onClick={onPreviewLocation} className={`${rowClass} px-1`}>
                                <RowBody tone="quiet" icon={<Navigation size={16} />} title={t('settings.location_preview')} detail={t('settings.location_preview_subtitle')} trailing={<Chevron />} />
                            </button>
                        )}
                        <button onClick={handleShare} className={`${rowClass} px-1`}>
                            <RowBody tone="quiet" icon={<Share2 size={16} />} title={t('settings.share_parqueen')} detail={t('settings.share_subtitle')} />
                        </button>
                        <button onClick={() => setView(AppView.CONTACT_US)} className={`${rowClass} px-1`}>
                            <RowBody tone="quiet" icon={<MessageCircle size={16} />} title={t('profile.contact_us')} detail={t('profile.contact_subtitle')} trailing={<Chevron />} />
                        </button>
                    </div>
                    {shareStatus && (
                        <div className="pq-inline-note mt-2" role="status" aria-live="polite" aria-atomic="true">
                            {shareStatus === 'manual' ? (
                                <>
                                    {t('settings.share_manual')}{' '}
                                    <a className="pq-accent-text underline" href={PARQUEEN_SHARE_URL} target="_blank" rel="noopener noreferrer">
                                        {PARQUEEN_SHARE_URL}
                                    </a>
                                </>
                            ) : t(shareStatus === 'shared' ? 'settings.share_success' : 'settings.share_copied')}
                        </div>
                    )}
                </section>

                {/* ── Legal — lightest weight ─────────────────────────────── */}
                <section aria-labelledby="pq-set-legal" className="mt-7">
                    <h2 id="pq-set-legal" className="pq-group-label">{t('settings.section_legal')}</h2>
                    <div className="pq-plain-list pq-plain-list--legal">
                        <a
                            href={LEGAL_PATHS.privacy}
                            onClick={event => {
                                event.preventDefault();
                                setView(AppView.PRIVACY_POLICY);
                            }}
                            className={`${rowClass} px-1`}
                        >
                            <RowBody tone="bare" icon={<Shield size={16} />} title={t('profile.privacy_policy')} detail={t('profile.privacy_policy_subtitle')} trailing={<Chevron />} />
                        </a>
                        <a
                            href={LEGAL_PATHS.terms}
                            onClick={event => {
                                event.preventDefault();
                                setView(AppView.TERMS_OF_USE);
                            }}
                            className={`${rowClass} px-1`}
                        >
                            <RowBody tone="bare" icon={<FileText size={16} />} title={t('profile.terms_of_use')} detail={t('profile.terms_subtitle')} trailing={<Chevron />} />
                        </a>
                    </div>
                </section>

                {/* ── Account actions — set apart from ordinary settings ──── */}
                <section aria-labelledby="pq-set-actions" className="mt-9">
                    <h2 id="pq-set-actions" className="sr-only">{t('settings.section_account_actions')}</h2>
                    <button onClick={onLogout} className={`pq-signout w-full min-h-[52px] rounded-2xl flex items-center justify-center gap-2 text-[15px] font-semibold ${focusRing}`}>
                        <LogOut size={17} aria-hidden="true" />
                        {t('settings.logout')}
                    </button>
                    <button onClick={onDeleteAccount} className={`pq-danger-link w-full min-h-[44px] mt-3 rounded-xl flex flex-col items-center justify-center text-center ${focusRing}`}>
                        <span className="flex items-center gap-1.5 text-[13.5px] font-semibold"><Trash2 size={14} aria-hidden="true" />{t('settings.delete_account')}</span>
                        <span className="text-[11.5px] text-[var(--color-text-secondary)] mt-0.5">{t('settings.delete_account_subtitle')}</span>
                    </button>
                </section>

                {appInfo && (
                    <p className="mt-5 text-center text-[12px] text-[var(--color-text-secondary)]">
                        {t('settings.app_version', { version: appInfo.version, build: appInfo.build })}
                    </p>
                )}

            </div>
        </div>
    );
};
