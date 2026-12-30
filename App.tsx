import React, { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { beginAnalyticsConsentSession, receiveAnalyticsConsentSnapshot, invalidateAnalyticsConsent } from './utils/analyticsConsentSession';
import { observePendingAnalyticsOptOut, reconcilePendingAnalyticsOptOut } from './utils/analyticsConsentReconciliation';
import { LoadingScreen } from './components/LoadingScreen';
import { AuthStartupRecovery } from './components/AuthStartupRecovery';
import { OnboardingView } from './views/OnboardingView';
import { ONBOARDING_V2_ENABLED } from './utils/onboardingFlags';
import { ONBOARDING_V2_ANDROID_PREVIEW_ENABLED } from './utils/onboardingPreview';
import { bindPendingIntent, clearPendingIntent, takePendingIntent, type OnboardingIntent } from './utils/onboardingIntent';
import type { OnboardingV2AndroidBackHandle } from './views/onboarding-v2/OnboardingV2View';
// The onboarding hand-off transition belongs to the navigation (it must survive the screen switch), so it is loaded
// with App; the story itself stays lazy.
import { BrandTransition } from './views/onboarding-v2/BrandTransition';
import { prefersReducedMotion, useOnboardingHandoff } from './views/onboarding-v2/useOnboardingHandoff';
// Onboarding 2.0 is only fetched when its build flag is on; the legacy OnboardingView stays the rollback.
const OnboardingV2View = lazy(() => import('./views/onboarding-v2/OnboardingV2View').then(m => ({ default: m.OnboardingV2View })));
const LocationPromptView = lazy(() => import('./views/LocationPromptView').then(m => ({ default: m.LocationPromptView })));
const AppCheckQaPanel = import.meta.env.VITE_PARQUEEN_APPCHECK_QA === 'true'
  ? lazy(() => import('./utils/AppCheckQaPanel'))
  : null;

// All other views are lazy-loaded so the initial bundle only contains what's
// needed for the login screen. Each view is brought in on demand the first
// time its AppView is rendered, which keeps heavy dependencies (mapbox-gl,
// leaflet, recharts, the Gemini-backed assistant, the admin dashboard, etc.)
// out of the critical path for users who never visit those screens.
import { useMyClaim } from './views/street-parking/finder/useMyClaim';
import { ClaimBar } from './views/street-parking/finder/ClaimBar';
const MapView = lazy(() => import('./views/StreetParkingView').then(m => ({ default: m.MapView })));
const SignScannerView = lazy(() => import('./views/sign-scanner/SignScannerView').then(m => ({ default: m.SignScannerView })));
const MessagesView = lazy(() => import('./views/MessagesView').then(m => ({ default: m.MessagesView })));
const ProfileView = lazy(() => import('./views/ProfileView').then(m => ({ default: m.ProfileView })));
const NotificationsView = lazy(() => import('./views/NotificationsView').then(m => ({ default: m.NotificationsView })));
const NotificationsSettingsView = lazy(() => import('./views/NotificationsSettingsView').then(m => ({ default: m.NotificationsSettingsView })));
const LocationSettingsView = lazy(() => import('./views/LocationSettingsView').then(m => ({ default: m.LocationSettingsView })));
const LanguageSettingsView = lazy(() => import('./views/LanguageSettingsView').then(m => ({ default: m.LanguageSettingsView })));
const BlockedUsersView = lazy(() => import('./views/BlockedUsersView').then(m => ({ default: m.BlockedUsersView })));
const CreateAccountView = lazy(() => import('./views/CreateAccountView').then(m => ({ default: m.CreateAccountView })));
const SetupProfileView = lazy(() => import('./views/SetupProfileView').then(m => ({ default: m.SetupProfileView })));
const VerifyPhoneView = lazy(() => import('./views/VerifyPhoneView').then(m => ({ default: m.VerifyPhoneView })));
const NameEntryView = lazy(() => import('./views/NameEntryView').then(m => ({ default: m.NameEntryView })));
const EditProfileView = lazy(() => import('./views/EditProfileView').then(m => ({ default: m.EditProfileView })));
const SettingsView = lazy(() => import('./views/SettingsView').then(m => ({ default: m.SettingsView })));
const AdminDashboardView = lazy(() => import('./views/AdminDashboardView').then(m => ({ default: m.AdminDashboardView })));
const AdminLoginView = lazy(() => import('./views/AdminLoginView').then(m => ({ default: m.AdminLoginView })));

const ActivitiesView = lazy(() => import('./views/ActivitiesView').then(m => ({ default: m.ActivitiesView })));
const EditVehicleView = lazy(() => import('./views/EditVehicleView').then(m => ({ default: m.EditVehicleView })));
const PrivacyPolicyView = lazy(() => import('./views/PrivacyPolicyView').then(m => ({ default: m.PrivacyPolicyView })));
const TermsOfUseView = lazy(() => import('./views/TermsOfUseView').then(m => ({ default: m.TermsOfUseView })));
const ContactUsView = lazy(() => import('./views/ContactUsView').then(m => ({ default: m.ContactUsView })));
import { AppView } from './types';
import { readPersistedAccess, persistAccessChoice, persistReconciledAccess, shouldShowPrimer, reconcileLocationAccess, type LocationAccess } from './utils/locationAccess';
import {
  AUTH_BOOTSTRAP_LOCATION_TIMEOUT_MS,
  AUTH_BOOTSTRAP_TIMEOUT_MS,
  AUTH_INITIAL_STATE_TIMEOUT_MS,
  createBootstrapDeadline,
  createBootstrapGenerationTracker,
  decideAdminDomainAuthenticatedView,
  decideAuthenticatedConsumerBootstrap,
  decideLoggedOutStartupView,
  isExpectedBootstrapUnavailable,
  lookupProfileBootstrapStatus,
  projectPrivatePreferencesSnapshot,
  projectPublicProfileSnapshot,
} from './utils/authBootstrap';
import { withTimeout } from './utils/withTimeout';
import { captureClientException } from './utils/errorReporting';
import { startupDiagnosticPlatform } from './utils/authInitialization';
import { nearbyPermissionState, type LocationCallbacks } from './utils/nearbyActivity';
import { checkLocationPermission, requestLocationPermission } from './utils/geolocation';
import { useLocationOff } from './hooks/useLocationOff';
import { resolveGeolocationPath } from './utils/geolocationPlatform';
import { t } from './i18n';
import { titleText } from './views/street-parking/finder/format';
import { clearDeviceState } from './utils/deviceStatePolicy';
import { languageSync } from './utils/languageSync';
import { useThemePreference } from './utils/themePreference';
import { ChevronLeft, X } from 'lucide-react';
import ErrorBoundary from './ErrorBoundary';
import { checkScannerReminders, forgetAllReminders } from './utils/scannerReminders';
import { logoutUser, deleteUser, unlinkFcmTokenBeforeDeletion, checkAccountDeletion, finishAccountDeletion } from './database';
import { deletionStatusFromError, type DeletionOutcome } from './utils/accountDeletionStatus';
import { ConfirmationResult, RecaptchaVerifier, signOut } from 'firebase/auth';
import { useInAppLegalNavigation } from './hooks/useInAppLegalNavigation';
import { applyAndroidBackAction, useAndroidSystemBack } from './hooks/useAndroidSystemBack';
import { dispatchAndroidSystemBack, resolveAndroidBack } from './utils/androidBackNavigation';
import { androidBackOverlayCount, dismissTopAndroidBackOverlay } from './utils/androidBackOverlay';
import { OBV2_DIAG, diag } from './utils/obv2Diag';
import type { MessagesAndroidBackHandle } from './views/MessagesView';
import type { OnboardingAndroidBackHandle } from './views/OnboardingView';
import type { SignScannerAndroidBackHandle } from './views/sign-scanner/SignScannerView';
import { App as CapacitorApp } from '@capacitor/app';
import { legalViewFor } from './utils/inAppLegalNavigation';
import type { PhoneVerificationSession } from './utils/phoneAuth';
import { iosPhoneAuthUiTone, reportIosPhoneAuthConfirmFailure, reportIosPhoneAuthFailure } from './utils/phoneAuthNative';
import {
  requireAuthPhoneUser,
  resendPhoneReauthentication,
  startPhoneReauthentication,
  type PhoneReauthSession,
} from './utils/phoneReauth';
import { maskPhoneNumber, verifyUidUnchanged } from './utils/reauthBeforeDelete';
import { auth, db } from './firebaseConfig';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { doc, onSnapshot, getDoc } from "firebase/firestore";
import { getFunctions, httpsCallable } from 'firebase/functions';
import { getApp } from 'firebase/app';
import { UpdateRequiredGate } from './components/UpdateRequiredGate';
import { clearRecaptchaVerifier } from './utils/recaptchaLifecycle';
import { notificationRegistration, type NotificationRuntimeState } from './utils/notificationRegistration';
import { createNotificationLifecycle } from './utils/notificationLifecycle';
import {
  consumeNotificationIntentFragment,
  normalizeNotificationIntent,
  readNotificationIntentFromPayload,
  type NotificationIntent,
} from './utils/notificationIntent';
import { createNotificationIntentQueue, executeNotificationIntent } from './utils/notificationNavigation';
import { subscribeReminderTaps } from './utils/localReminders';
import { subscribeHiddenUserIds } from './utils/hiddenUsers';
import { clearMessageStores } from './utils/messageStore';
import { ForegroundNotificationToast } from './components/ForegroundNotificationToast';
import { AccessibleModal } from './components/AccessibleModal';
import { AccountUnavailableNotice } from './components/AccountUnavailableNotice';
import { LogoutSheet } from './components/LogoutSheet';
import { AgeNotice } from './components/AgeNotice';
import { confirmAge, hasConfirmedAge } from './utils/ageConfirmation';
import { AgeRefusal } from './components/AgeRefusal';
import { useAgeRangeGate } from './hooks/useAgeRangeGate';
import { useUnreadMessages } from './views/street-parking/useUnreadMessages';
import { parsePersistedCount } from './utils/persistedCount';
import { watchSavedSpotExpiry } from './utils/savedSpotLifecycle';

// Clears all account-scoped browser state after account deletion, down to the keep-list in
// utils/deviceStatePolicy (theme and language), so this phone's preferences survive account transitions.
// Clearing FCM ownership markers ensures legacyInstall detection on the next sign-in,
// which calls deleteToken before associating a new registration with the new account.
const clearLocalAccountState = () => {
  clearDeviceState('deletion');
};

export default function App() {
  // Admin portal lives at admin.parqueen.app. On localhost, add ?admin to test it.
  const isAdminDomain = window.location.hostname === 'admin.parqueen.app'
    || (window.location.hostname === 'localhost' && new URLSearchParams(window.location.search).has('admin'));
  const [currentView, setCurrentView] = useState(AppView.CREATE_ACCOUNT);
  // Where Edit profile was opened from, so Back returns there.
  const lastViewRef = useRef(currentView);
  if (currentView !== AppView.EDIT_PROFILE) lastViewRef.current = currentView;
  const editProfileReturn = lastViewRef.current === AppView.PROFILE ? AppView.PROFILE : AppView.SETTINGS;
  // The map's locate button also opens Location; Back returns to whichever screen did.
  const locationReturnRef = useRef(AppView.SETTINGS);
  if (currentView !== AppView.LOCATION_SETTINGS) locationReturnRef.current = currentView === AppView.MAP ? AppView.MAP : AppView.SETTINGS;
  const [vehicleOnboarding, setVehicleOnboarding] = useState(false);
  const [locationAccess, setLocationAccess] = useState<LocationAccess>(() => readPersistedAccess());
  const [locationServicesEnabled, setLocationServicesEnabled] = useState<boolean | null>(null);
  const [pendingSpotId, setPendingSpotId] = useState<string | null>(null);
  const [pendingMyCarOpen, setPendingMyCarOpen] = useState(false);
  // Onboarding 2.0: where Back on the phone-number screen returns (the completed story, or the welcome when the driver
  // said they already have an account), and the one-shot map intention.
  const [onboardingReturn, setOnboardingReturn] = useState<'story' | 'account' | null>(null);
  // The branded hand-off from the story to Create account (one per Get Started, never replayed on return).
  const onboardingHandoff = useOnboardingHandoff();
  const [focusCreateAccount, setFocusCreateAccount] = useState(false);
  const [previewOnboarding, setPreviewOnboarding] = useState(false);
  // Founder preview: the story can hand off (with the real transition) to an inert Create account, and come back.
  const [previewOnboardingAccount, setPreviewOnboardingAccount] = useState(false);
  const [previewStoryStart, setPreviewStoryStart] = useState<'welcome' | 'end'>('welcome');
  const [previewLocation, setPreviewLocation] = useState(false);
  const [mapOnboardingIntent, setMapOnboardingIntent] = useState<OnboardingIntent | null>(null);
  const [user, setUser] = useState(null);
  // The claim bar follows the driver across Map, Nearby and Messages.
  const myClaim = useMyClaim(db, user?.id);
  const unreadMessagesCount = useUnreadMessages(user?.id, user?.blockedUsers);
  const [pendingUpdatesCount, setPendingUpdatesCount] = useState(() => {
    return parsePersistedCount(localStorage.getItem('pendingUpdatesCount'));
  });
  const [loading, setLoading] = useState(true);
  const [authStartupTimedOut, setAuthStartupTimedOut] = useState(false);
  const ageGate = useAgeRangeGate(!loading);
  // Nobody goes on this phone's push list before the age check has let them in.
  const pushUserId: string | null = ageGate === 'open' ? user?.id ?? null : null;
  // Onboarding 2.0, its brand transition and the location prompt keep a night palette in light appearance too.
  const [themePreference, setThemePreference] = useThemePreference(
    (ONBOARDING_V2_ENABLED && currentView === AppView.ONBOARDING) || !!onboardingHandoff.tx
    || currentView === AppView.LOCATION_PROMPT || previewLocation
    || (previewOnboarding && !previewOnboardingAccount),
  );
  const [activeChatContext, setActiveChatContext] = useState<{ userId: string; context: string } | null>(null);
  const [chatReturnSpotId, setChatReturnSpotId] = useState<string | null>(null);
  const [pushToast, setPushToast] = useState<{ title: string; body: string; intent: NotificationIntent } | null>(null);

  const navigatePrimary = (view: AppView) => {
    if (view === AppView.NOTIFICATIONS) setPendingUpdatesCount(0);
    setCurrentView(view);
  };
  const { setViewWithLegalReturn, closeLegal } = useInAppLegalNavigation(currentView, setCurrentView);
  const messagesAndroidBackRef = useRef<MessagesAndroidBackHandle | null>(null);
  const onboardingAndroidBackRef = useRef<OnboardingAndroidBackHandle | OnboardingV2AndroidBackHandle | null>(null);
  const signScannerAndroidBackRef = useRef<SignScannerAndroidBackHandle | null>(null);
  const androidBackStateRef = useRef({
    currentView,
    vehicleOnboarding,
    locationAccess,
    closeLegal,
    onboardingReturn,
    previewOnboarding,
    previewOnboardingAccount,
    previewLocation,
    cancelHandoff: onboardingHandoff.cancel,
  });
  androidBackStateRef.current = {
    currentView,
    vehicleOnboarding,
    locationAccess,
    closeLegal,
    onboardingReturn,
    previewOnboarding,
    previewOnboardingAccount,
    previewLocation,
    cancelHandoff: onboardingHandoff.cancel,
  };

  useAndroidSystemBack({
    handleBack: () => {
      const state = androidBackStateRef.current;
      if (state.previewLocation && state.currentView === AppView.SETTINGS) {
        setPreviewLocation(false);
        return;
      }
      if (state.previewOnboarding && state.currentView === AppView.SETTINGS) {
        // Founder preview: Back behaves as in the real flow (transition, Create account, story), and leaves the preview
        // from its welcome.
        const handoff = state.cancelHandoff();
        if (handoff === 'before-swap') return;
        if (handoff === 'after-swap' || state.previewOnboardingAccount) {
          setPreviewOnboardingAccount(false);
          return;
        }
        if (onboardingAndroidBackRef.current?.handleAndroidBack() === 'handled') return;
        setPreviewOnboarding(false);
        return;
      }
      // Onboarding 2.0 hand-off running: Back stops it. Before the swap nothing was navigated; after it, Create account
      // reached from the story returns to the completed story.
      if (state.currentView === AppView.ONBOARDING || state.currentView === AppView.CREATE_ACCOUNT) {
        const handoff = state.cancelHandoff();
        diag('back:handoff', { result: handoff });
        if (handoff === 'before-swap') return;
        if (handoff === 'after-swap' && state.onboardingReturn !== null) {
          setCurrentView(AppView.ONBOARDING);
          return;
        }
      }
      diag('back:press', { view: state.currentView, onboardingReturn: state.onboardingReturn, overlays: androidBackOverlayCount(), visibility: typeof document !== 'undefined' ? document.visibilityState : null });
      dispatchAndroidSystemBack(
        () => {
          const consumed = dismissTopAndroidBackOverlay();
          if (consumed) diag('back:overlay-dismissed', { view: state.currentView });
          return consumed;
        },
        () => {
          const action = resolveAndroidBack({
            currentView: state.currentView,
            vehicleOnboarding: state.vehicleOnboarding,
            locationAccess: state.locationAccess,
            returnToOnboarding: ONBOARDING_V2_ENABLED && state.onboardingReturn !== null,
            editProfileReturn: lastViewRef.current === AppView.PROFILE ? AppView.PROFILE : AppView.SETTINGS,
            locationSettingsReturn: locationReturnRef.current,
          });
          diag('back:resolved', { view: state.currentView, action: action.type, to: action.type === 'navigate' ? action.view : null });
          return action;
        },
        (action) => applyAndroidBackAction(action, {
          currentView: state.currentView,
          navigate: (view) => setCurrentView(view),
          closeLegal: () => state.closeLegal(),
          delegateMessages: () => {
            messagesAndroidBackRef.current?.handleAndroidBack();
          },
          delegateOnboarding: () => {
            const result = onboardingAndroidBackRef.current?.handleAndroidBack();
            diag('back:onboarding-delegate', { result: result ?? 'no-handler' });
            if (result !== 'handled') {
              void CapacitorApp.minimizeApp();
            }
          },
          delegateAssistant: () => {
            const result = signScannerAndroidBackRef.current?.handleAndroidBack();
            if (result !== 'handled') {
              setCurrentView(AppView.MAP);
            }
          },
          minimize: () => {
            diag('back:minimize', { view: state.currentView });
            void CapacitorApp.minimizeApp();
          },
          clearVehicleOnboarding: () => setVehicleOnboarding(false),
        }),
      );
    },
  });
  // Onboarding 2.0: Create account is ready before the hand-off swaps to it (the transition never reveals a loader),
  // and focus lands on its heading once it is there.
  useEffect(() => {
    if (ONBOARDING_V2_ENABLED && (currentView === AppView.ONBOARDING || previewOnboarding)) void import('./views/CreateAccountView');
  }, [currentView, previewOnboarding]);
  useEffect(() => {
    if (!focusCreateAccount) return undefined;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = () => {
      const heading = document.getElementById('create-account-heading');
      if (heading) { heading.focus({ preventScroll: true }); setFocusCreateAccount(false); return; }
      if (++tries < 40) timer = setTimeout(attempt, 25);
      else setFocusCreateAccount(false);
    };
    attempt();
    return () => clearTimeout(timer);
  }, [focusCreateAccount, currentView, previewOnboardingAccount]);
  // Leaving the founder preview resets it (and stops a transition it started).
  useEffect(() => {
    if (previewOnboarding) return;
    onboardingHandoff.cancel();
    setPreviewOnboardingAccount(false);
    setPreviewStoryStart('welcome');
  }, [previewOnboarding]); // eslint-disable-line react-hooks/exhaustive-deps
  // CodeQL alert #3 (#400): delete an expired or invalid saved parking spot at start and on every
  // return to the foreground, even when the map is not mounted.
  useEffect(() => watchSavedSpotExpiry(), []);
  useLocationOff(user?.id ?? null, locationAccess, setLocationAccess);
  // Drop passed scanner reminders and cancel any phone notification that has no record.
  useEffect(() => { void checkScannerReminders(); }, []);
  // QA diagnostics (VITE_OBV2_DIAG=1 builds only): view changes and app lifecycle, no user data
  useEffect(() => { diag('view', { view: currentView, onboardingReturn }); }, [currentView, onboardingReturn]);
  useEffect(() => {
    if (!OBV2_DIAG) return;
    const onVis = () => diag('lifecycle:visibility', { state: document.visibilityState });
    document.addEventListener('visibilitychange', onVis);
    const handles: Array<{ remove: () => Promise<void> }> = [];
    void CapacitorApp.addListener('appStateChange', s => diag('lifecycle:appState', { active: s.isActive })).then(h => handles.push(h)).catch(() => {});
    void CapacitorApp.addListener('pause', () => diag('lifecycle:pause')).then(h => handles.push(h)).catch(() => {});
    void CapacitorApp.addListener('resume', () => diag('lifecycle:resume')).then(h => handles.push(h)).catch(() => {});
    return () => { document.removeEventListener('visibilitychange', onVis); handles.forEach(h => void h.remove()); };
  }, []);
  const pushToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [notificationRuntime, setNotificationRuntime] = useState<NotificationRuntimeState | null>(null);
  const [notificationBusy, setNotificationBusy] = useState(false);
  const notificationAccountRef = useRef<{
    uid: string | null;
    preferenceStatus?: 'enabled' | 'disabled';
  }>({
    uid: null,
  });
  notificationAccountRef.current = {
    uid: pushUserId,
    preferenceStatus: user?.notificationPreferenceStatus,
  };
  const notificationIntentQueueRef = useRef<ReturnType<typeof createNotificationIntentQueue> | null>(null);
  const [titleUnlock, setTitleUnlock] = useState<string | null>(null);
  const [accountUnavailable, setAccountUnavailable] = useState(false);
  const prevTitleRef = useRef<string | null>(null);
  const privateEmailRef = useRef<string | undefined>(undefined);
  const [deletePhase, setDeletePhase] = useState<'idle' | 'confirming' | 'deleting' | 'failed' | 'reauth_entering_phone' | 'reauth_verifying_otp'>('idle');
  const [deletionOutcome, setDeletionOutcome] = useState<DeletionOutcome>('not_started');
  const [checkingDeletion, setCheckingDeletion] = useState(false);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  // phone stores canonical E.164 (e.g. "+15555551234", "+51987654321")
  const [phone, setPhone] = useState('');
  const [confirmationResult, setConfirmationResult] = useState<PhoneVerificationSession | PhoneReauthSession | ConfirmationResult | null>(null);
  const [reauthOtp, setReauthOtp] = useState('');
  const [reauthResendCooldown, setReauthResendCooldown] = useState(0);
  const [reauthError, setReauthError] = useState('');
  const reauthRecaptchaRef = useRef<RecaptchaVerifier | null>(null);
  const reauthCooldownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // The account the driver asked to delete. Set when the sheet opens: every step of the deletion, its
  // reauthentication, its cleanup and its status checks acts for this account and no other.
  const originalUidRef = useRef<string | null>(null);
  const reauthSendingRef = useRef(false);
  const reauthVerifyingRef = useRef(false);
  /** Bumps on clear/dismiss so in-flight send/verify cannot advance a stale deletion reauth. */
  const reauthSessionGenRef = useRef(0);

  const clearReauthState = () => {
    if (reauthCooldownRef.current) { clearInterval(reauthCooldownRef.current); reauthCooldownRef.current = null; }
    clearRecaptchaVerifier(reauthRecaptchaRef);
    reauthSendingRef.current = false;
    reauthVerifyingRef.current = false;
    reauthSessionGenRef.current += 1;
    setConfirmationResult(null);
    setReauthOtp('');
    setReauthResendCooldown(0);
    setReauthError('');
  };

  const handleDeleteModalDismiss = () => {
    clearReauthState();
    setDeletePhase('idle');
  };

  /** The account being deleted, only while it is still the one signed in. */
  const deletionAccount = () => {
    const current = auth.currentUser;
    return current && current.uid === originalUidRef.current ? current : null;
  };

  const signedInAsSomeoneElse = (uid: string) => !!auth.currentUser && auth.currentUser.uid !== uid;

  useEffect(() => {
    let userProfileUnsubscribe = () => {};
    let privateAccountUnsubscribe = () => {};
    let privatePreferencesUnsubscribe = () => {};
    let privateSocialUnsubscribe = () => {};
    let hiddenUsersUnsubscribe = () => {};
    const bootstrapGenerations = createBootstrapGenerationTracker();

    const reportBootstrapListenerError = (error: unknown, route: string) => {
      if (isExpectedBootstrapUnavailable(error)) return;
      captureClientException(error, { component: 'App', route });
    };

    const stopAnalyticsConsentReconciliation = observePendingAnalyticsOptOut();
    let active = true;
    let sawInitialAuthState = false;
    const initialStateTimer = setTimeout(() => {
      if (!active || sawInitialAuthState) return;
      setLoading(false);
      setAuthStartupTimedOut(true);
      const platform = startupDiagnosticPlatform();
      captureClientException(new Error('auth_initial_state_timeout'), {
        component: 'App',
        route: 'auth_initial_state_timeout',
        ...(platform ? { platform } : {}),
        timeoutMs: AUTH_INITIAL_STATE_TIMEOUT_MS,
      });
    }, AUTH_INITIAL_STATE_TIMEOUT_MS);

    const authStateUnsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      if (!active) return;
      sawInitialAuthState = true;
      clearTimeout(initialStateTimer);
      // A deletion belongs to the account that asked for it. Another sign-in closes it.
      if (firebaseUser && originalUidRef.current && firebaseUser.uid !== originalUidRef.current) {
        handleDeleteModalDismiss();
      }
      // Messages F-06: no account's local copy, drafts or unsent text outlives its sign-out.
      clearMessageStores(firebaseUser?.uid ?? null);
      if (!active) return;
      setAuthStartupTimedOut(false);
      const generation = bootstrapGenerations.begin();
      beginAnalyticsConsentSession(firebaseUser?.uid ?? null);
      languageSync.setAccount(firebaseUser && !isAdminDomain ? firebaseUser.uid : null);
      if (firebaseUser) void reconcilePendingAnalyticsOptOut(firebaseUser.uid).catch(() => {});
      const deadline = createBootstrapDeadline(AUTH_BOOTSTRAP_TIMEOUT_MS);
      userProfileUnsubscribe();
      privateAccountUnsubscribe();
      privatePreferencesUnsubscribe();
      privateSocialUnsubscribe();
      hiddenUsersUnsubscribe();
      privateEmailRef.current = undefined;
      setLoading(true);
      if (firebaseUser && !isAdminDomain) {
        setUser(prev => prev?.id === firebaseUser.uid ? prev : { id: firebaseUser.uid });
      }

      try {
        if (firebaseUser) {
          const userDocRef = doc(db, 'users', firebaseUser.uid);

          // Admin domain: skip FCM and profile listener — bounded overall window.
          if (isAdminDomain) {
            const tokenBudget = deadline.budgetMs();
            let tokenStatus: 'admin' | 'non_admin' | 'unavailable' = 'unavailable';
            if (tokenBudget > 0) {
              try {
                const token = await withTimeout(
                  firebaseUser.getIdTokenResult(),
                  tokenBudget,
                  'admin-id-token',
                );
                if (!generation.isCurrent()) return;
                tokenStatus = token.claims.role === 'admin' ? 'admin' : 'non_admin';
              } catch (error) {
                if (!generation.isCurrent()) return;
                if (!isExpectedBootstrapUnavailable(error)) {
                  captureClientException(error, { component: 'App', route: 'auth_bootstrap_admin_token' });
                }
                tokenStatus = 'unavailable';
              }
            }
            if (!generation.isCurrent()) return;
            setCurrentView(decideAdminDomainAuthenticatedView(tokenStatus));
            return;
          }

          // Listen for profile data changes (recover when connectivity returns).
          // Generation check blocks queued events from a superseded auth bootstrap.
          userProfileUnsubscribe = onSnapshot(
            userDocRef,
            (userDoc) => {
              if (!generation.isCurrent()) return;
              setAccountUnavailable(false);
              if (userDoc.exists()) {
                const userData = userDoc.data();
                // Prefer email from private subcollection; fall back to public doc for pre-migration accounts
                const emailOverride = privateEmailRef.current !== undefined
                  ? { email: privateEmailRef.current }
                  : {};
                setUser(prev => projectPublicProfileSnapshot(
                  prev,
                  userDoc.id,
                  userData,
                  emailOverride,
                ));
                const newTitle = userData.title || 'Newcomer';
                if (prevTitleRef.current && prevTitleRef.current !== newTitle && newTitle !== 'Newcomer') {
                  setTitleUnlock(newTitle);
                  setTimeout(() => setTitleUnlock(null), 5000);
                }
                prevTitleRef.current = newTitle;
                languageSync.confirmProfile(firebaseUser.uid);
              } else {
                setUser(prev => projectPublicProfileSnapshot(prev, firebaseUser.uid, {}, {}));
              }
            },
            (error) => {
              // A suspended account may not read its own profile.
              if (generation.isCurrent() && (error as { code?: string })?.code === 'permission-denied') setAccountUnavailable(true);
              reportBootstrapListenerError(error, 'auth_bootstrap_profile_listener');
            },
          );

          // Listen for private account data (email) — owner-only subcollection
          const privateAccountRef = doc(db, 'users', firebaseUser.uid, 'private', 'account');
          privateAccountUnsubscribe = onSnapshot(
            privateAccountRef,
            (snap) => {
              if (!generation.isCurrent()) return;
              const email = snap.exists() ? snap.data().email : undefined;
              privateEmailRef.current = email;
              setUser(prev => prev ? { ...prev, email } : prev);
            },
            (error) => reportBootstrapListenerError(error, 'auth_bootstrap_private_account_listener'),
          );

          // Listen for private preferences (notif settings, location pref) — owner-only
          const privatePrefsRef = doc(db, 'users', firebaseUser.uid, 'private', 'preferences');
          privatePreferencesUnsubscribe = onSnapshot(
            privatePrefsRef,
            { includeMetadataChanges: true },
            (snap) => {
              if (!generation.isCurrent()) return;
              receiveAnalyticsConsentSnapshot(
                firebaseUser.uid,
                snap.exists() ? snap.data() : null,
                snap.metadata,
              );
              // Any fresh preference event is an opportunity to reconcile a
              // durable OFF intent after reconnect; never clear it here.
              if (!snap.metadata.fromCache && !snap.metadata.hasPendingWrites) {
                void reconcilePendingAnalyticsOptOut(firebaseUser.uid).catch(() => {});
              }
              const prefs = snap.exists() ? snap.data() : {};
              languageSync.receivePreferences(firebaseUser.uid, {
                lang: prefs.lang,
                fromCache: snap.metadata.fromCache,
                hasPendingWrites: snap.metadata.hasPendingWrites,
              });
              setUser(prev => projectPrivatePreferencesSnapshot(
                prev,
                firebaseUser.uid,
                prefs,
                snap.metadata,
              ));
            },
            (error) => {
              if (!generation.isCurrent()) return;
              invalidateAnalyticsConsent();
              reportBootstrapListenerError(error, 'auth_bootstrap_private_prefs_listener');
            },
          );

          // Listen for private social (blockedUsers) — owner-only
          const privateSocialRef = doc(db, 'users', firebaseUser.uid, 'private', 'social');
          privateSocialUnsubscribe = onSnapshot(
            privateSocialRef,
            (snap) => {
              if (!generation.isCurrent()) return;
              if (!snap.exists()) return;
              setUser(prev => prev ? { ...prev, blockedUsers: snap.data().blockedUsers || [] } : prev);
            },
            (error) => reportBootstrapListenerError(error, 'auth_bootstrap_private_social_listener'),
          );

          // Server-derived two-way block list; tolerates the document or rule not existing yet.
          hiddenUsersUnsubscribe = subscribeHiddenUserIds(db, firebaseUser.uid, (hiddenUserIds) => {
            if (!generation.isCurrent()) return;
            setUser(prev => prev ? { ...prev, hiddenUserIds } : prev);
          });

          // Bounded admin-claim check — shares the overall bootstrap deadline.
          let isAdmin = false;
          const tokenBudget = deadline.budgetMs();
          if (tokenBudget > 0) {
            try {
              const token = await withTimeout(
                firebaseUser.getIdTokenResult(),
                tokenBudget,
                'id-token',
              );
              if (!generation.isCurrent()) return;
              isAdmin = token.claims.role === 'admin';
            } catch (error) {
              if (!generation.isCurrent()) return;
              if (!isExpectedBootstrapUnavailable(error)) {
                captureClientException(error, { component: 'App', route: 'auth_bootstrap_token' });
              }
              isAdmin = false;
            }
          }

          if (isAdmin) {
            if (!generation.isCurrent()) return;
            setCurrentView(AppView.ADMIN_DASHBOARD);
          } else {
            // Profile existence shares remaining overall deadline (not a fresh 6s).
            const profileBudget = deadline.budgetMs();
            const profileStatus = await lookupProfileBootstrapStatus(
              () => getDoc(userDocRef),
              {
                timeoutMs: profileBudget,
                label: 'profile-get',
                onUnexpectedError: (error) => {
                  captureClientException(error, { component: 'App', route: 'auth_bootstrap_profile' });
                },
              },
            );
            if (!generation.isCurrent()) return;

            let access = readPersistedAccess();
            if (profileStatus === 'exists') {
              // Location reconcile: 2.5s sub-cap clipped to remaining overall time.
              const locationBudget = deadline.budgetMs(AUTH_BOOTSTRAP_LOCATION_TIMEOUT_MS);
              if (locationBudget > 0) {
                try {
                  const snap = await withTimeout(
                    checkLocationPermission(),
                    locationBudget,
                    'location-permission',
                  );
                  if (!generation.isCurrent()) return;
                  if (snap.locationServicesEnabled === false) setLocationServicesEnabled(false);
                  else if (snap.locationServicesEnabled === true) setLocationServicesEnabled(true);
                  const reconciled = reconcileLocationAccess(snap.status, access, resolveGeolocationPath());
                  if (reconciled !== access) {
                    persistReconciledAccess(reconciled);
                    access = reconciled;
                  }
                } catch {}
              }
            }

            if (!generation.isCurrent()) return;
            const decision = decideAuthenticatedConsumerBootstrap(profileStatus, access);
            setLocationAccess(access);
            if (decision.seedMinimalUser) {
              setUser(prev => prev ?? { id: firebaseUser.uid });
            }
            setCurrentView(decision.view);
          }
        } else {
          // No user is logged in — clear any pending deletion modal before rerouting.
          // Successful deletion triggers this branch via signOut(); without this reset
          // deletePhase stays 'deleting' and the modal survives the Auth transition.
          clearReauthState();
          setDeletePhase('idle');
          // Also reached when a session is revoked or expires, where no Log out ran.
          void notificationRegistration.releaseSignedOut?.();
          setUser(null);
          if (!generation.isCurrent()) return;
          const hasSeen = !!localStorage.getItem('hasSeenOnboarding');
          setCurrentView(decideLoggedOutStartupView({
            isAdminDomain,
            hasSeenOnboarding: hasSeen,
          }));
        }
      } finally {
        if (generation.isCurrent()) {
          setLoading(false);
        }
      }
    });

    return () => {
      active = false;
      clearTimeout(initialStateTimer);
      if (reauthCooldownRef.current) clearInterval(reauthCooldownRef.current);
      clearRecaptchaVerifier(reauthRecaptchaRef);
      bootstrapGenerations.begin(); // invalidate any in-flight bootstrap
      beginAnalyticsConsentSession(null);
      languageSync.dispose();
      stopAnalyticsConsentReconciliation();
      authStateUnsubscribe();
      userProfileUnsubscribe();
      privateAccountUnsubscribe();
      privatePreferencesUnsubscribe();
      privateSocialUnsubscribe();
      hiddenUsersUnsubscribe();
    };
  }, []);

  // One lifecycle owns silent granted-token refresh and the foreground FCM
  // listener. Authentication never requests notification permission.
  useEffect(() => {
    const lifecycle = createNotificationLifecycle(notificationRegistration, {
      onState: setNotificationRuntime,
      onPayload: payload => {
        const message = payload as {
          notification?: { title?: string; body?: string };
          data?: { title?: string; body?: string };
        };
        setPushToast({
          title: message.notification?.title ?? message.data?.title ?? '',
          body: message.notification?.body ?? message.data?.body ?? '',
          intent: readNotificationIntentFromPayload(payload),
        });
        if (pushToastTimerRef.current) clearTimeout(pushToastTimerRef.current);
        pushToastTimerRef.current = setTimeout(() => {
          setPushToast(null);
          pushToastTimerRef.current = null;
        }, 5000);
      },
    });
    void lifecycle.setUser(pushUserId ? {
      uid: pushUserId,
      productPreferenceEnabled: user.notificationPreferenceStatus === 'enabled'
        ? true
        : user.notificationPreferenceStatus === 'disabled'
          ? false
          : null,
    } : null);
    return () => {
      lifecycle.dispose();
      if (pushToastTimerRef.current) clearTimeout(pushToastTimerRef.current);
      pushToastTimerRef.current = null;
    };
  }, [pushUserId, user?.notificationPreferenceStatus]);

  // Refused: this iPhone gets no more pushes, as after a log out. The server hears that, and no reason.
  // Reminders that the phone itself holds about a parked car stay.
  useEffect(() => {
    if (ageGate !== 'refused') return;
    void notificationRegistration.stopDevicePush();
    if (user?.id) void unlinkFcmTokenBeforeDeletion(user.id);
  }, [ageGate, user?.id]);

  // Recover OS notification permission after Android Settings changes.
  // Inspect / silent refresh only — never prompt on resume.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      void notificationRegistration.finishRelease?.();
      const { uid, preferenceStatus } = notificationAccountRef.current;
      if (!uid || !preferenceStatus) return;
      void (async () => {
        const inspected = await notificationRegistration.inspect();
        if (notificationAccountRef.current.uid !== uid
          || notificationAccountRef.current.preferenceStatus !== preferenceStatus) return;
        const runtime = inspected.capability === 'supported' && inspected.permission === 'granted'
          ? await notificationRegistration.refreshGranted(uid, preferenceStatus === 'enabled')
          : inspected;
        if (notificationAccountRef.current.uid === uid
          && notificationAccountRef.current.preferenceStatus === preferenceStatus) {
          setNotificationRuntime(runtime);
        }
      })();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  // Onboarding 2.0 intention: local navigation context only, never an authorization claim.
  // Bound to the first account that signs in on this device, consumed once on the map, expires after 24 h.
  useEffect(() => {
    if (!ONBOARDING_V2_ENABLED) return;
    const uid = user?.id;
    if (!uid) {
      setMapOnboardingIntent(null);
      return;
    }
    setOnboardingReturn(null);
    bindPendingIntent(uid);
  }, [user?.id]);

  useEffect(() => {
    if (!ONBOARDING_V2_ENABLED) return;
    const uid = user?.id;
    if (!uid || currentView !== AppView.MAP) return;
    if (pendingSpotId || pendingMyCarOpen) {
      clearPendingIntent();
      return;
    }
    const intent = takePendingIntent(uid);
    if (intent) setMapOnboardingIntent(intent);
  }, [user?.id, currentView, pendingSpotId, pendingMyCarOpen]);

  useEffect(() => {
    const queue = createNotificationIntentQueue(intent => {
      executeNotificationIntent(intent, {
        openPing: spotId => {
          // A valid actionable deep link wins over a pending onboarding intention (Blueprint D16).
          clearPendingIntent();
          setMapOnboardingIntent(null);
          setPendingMyCarOpen(false);
          setPendingSpotId(spotId);
          setCurrentView(AppView.MAP);
        },
        openMyCar: () => {
          clearPendingIntent();
          setMapOnboardingIntent(null);
          setPendingSpotId(null);
          setPendingMyCarOpen(true);
          setCurrentView(AppView.MAP);
        },
        openMessages: () => {
          setPendingSpotId(null);
          setPendingMyCarOpen(false);
          setActiveChatContext(null);
          setCurrentView(AppView.MESSAGES);
        },
        openNotifications: () => {
          setPendingSpotId(null);
          setPendingMyCarOpen(false);
          setCurrentView(AppView.NOTIFICATIONS);
        },
      });
    });
    notificationIntentQueueRef.current = queue;

    const startupIntent = consumeNotificationIntentFragment(window.location, window.history);
    if (startupIntent) queue.accept(startupIntent);

    const onWorkerMessage = (event: MessageEvent) => {
      const message = event.data as { kind?: unknown; version?: unknown; intent?: unknown } | null;
      if (message?.kind !== 'PARQUEEN_NOTIFICATION_OPEN' || message.version !== 1) return;
      queue.accept(normalizeNotificationIntent(message.intent) ?? { version: 1, type: 'notifications' });
    };
    navigator.serviceWorker?.addEventListener('message', onWorkerMessage);
    const unsubscribeReminders = subscribeReminderTaps(() => queue.accept({ version: 1, type: 'my_car' }));
    let unsubscribeOpen = () => {};
    void notificationRegistration.subscribeOpen(payload => {
      queue.accept(
        normalizeNotificationIntent(payload)
          ?? readNotificationIntentFromPayload(payload),
      );
    }).then(unsubscribe => {
      unsubscribeOpen = unsubscribe;
    });
    return () => {
      navigator.serviceWorker?.removeEventListener('message', onWorkerMessage);
      unsubscribeOpen();
      unsubscribeReminders();
      queue.dispose();
      if (notificationIntentQueueRef.current === queue) notificationIntentQueueRef.current = null;
    };
  }, []);

  useEffect(() => {
    notificationIntentQueueRef.current?.setReady(!loading && !!user?.id);
  }, [loading, user?.id]);


  // Web lifecycle: recheck permission when returning to foreground on the Notifications screen.
  // Native adapters use AppState.addEventListener('change', ...) instead.
  useEffect(() => {
    if (currentView !== AppView.NOTIFICATIONS) return;
    const pState = nearbyPermissionState(locationAccess, { locationServicesEnabled });
    if (pState !== 'permanently_blocked' && pState !== 'services_disabled') return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') locationCallbacks.recheckPermission();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [currentView, locationAccess]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleEnableNotifications = async () => {
    if (!user?.id || notificationBusy) return;
    const uid = user.id;
    setNotificationBusy(true);
    try {
      const runtime = await notificationRegistration.enable(uid);
      if (notificationAccountRef.current.uid === uid) setNotificationRuntime(runtime);
    } finally {
      setNotificationBusy(false);
    }
  };

  const handleRecheckNotifications = async () => {
    if (!user?.id || notificationBusy) return;
    const uid = user.id;
    const preferenceStatus = user.notificationPreferenceStatus as 'enabled' | 'disabled' | undefined;
    setNotificationBusy(true);
    try {
      const inspected = await notificationRegistration.inspect();
      if (notificationAccountRef.current.uid !== uid
        || notificationAccountRef.current.preferenceStatus !== preferenceStatus) return;
      const runtime = inspected.capability === 'supported'
        && inspected.permission === 'granted'
        && preferenceStatus
        ? await notificationRegistration.refreshGranted(uid, preferenceStatus === 'enabled')
        : inspected;
      if (notificationAccountRef.current.uid === uid
        && notificationAccountRef.current.preferenceStatus === preferenceStatus) {
        setNotificationRuntime(runtime);
      }
    } finally {
      setNotificationBusy(false);
    }
  };

  const handleMessageUser = (userId: string, context: string, returnSpotId?: string) => {
    setActiveChatContext({ userId, context });
    setChatReturnSpotId(returnSpotId ?? null);
    setCurrentView(AppView.MESSAGES);
  };

  // Messages quick replies (WP-01, temporary until WP-50) read the Ping a chat
  // was opened from. That Ping belongs to one visit to Messages by one account:
  // drop it when Messages is left by any route (Back, the nav bar, sign-out)
  // and whenever the signed-in account changes.
  useEffect(() => {
    if (currentView !== AppView.MESSAGES) setChatReturnSpotId(null);
  }, [currentView]);
  // Likewise the request to open that chat: without its Ping it would create a
  // pair chat, which the launch Rules refuse (legacyClientChatCreateAllowed).
  useEffect(() => {
    if (currentView !== AppView.MESSAGES) setActiveChatContext(null);
  }, [currentView]);
  useEffect(() => {
    setChatReturnSpotId(null);
  }, [user?.id]);

  const handleCreateAccount = (phone: string, result: PhoneVerificationSession) => {
    setPhone(phone);
    setConfirmationResult(result);
    setCurrentView(AppView.VERIFY_PHONE);
  };

  const handleNameComplete = async (username: string) => {
    // claimUsername (server) is now the sole authoritative writer of both
    // the username reservation and the initial users/{uid} account doc
    // (including its private/social and private/preferences siblings) for
    // a brand-new account — no separate client-side profile-creation step
    // is needed; fullName is collected later via updateDisplayName.
    try {
      const functions = getFunctions(getApp(), 'us-central1');
      await httpsCallable(functions, 'claimUsername')({ username });
      if (ONBOARDING_V2_ENABLED) {
        // Vehicle details are optional and offered later in context, not as a signup step.
        setCurrentView(shouldShowPrimer(locationAccess) ? AppView.LOCATION_PROMPT : AppView.MAP);
      } else {
        setVehicleOnboarding(true);
        setCurrentView(AppView.EDIT_VEHICLE);
      }
    } catch (error: any) {
      console.error("Failed to save profile: ", error);
      alert(t('edit_profile.save_failed'));
    }
  };

  const handleSaveProfile = async (profileData) => {
    try {
      const uid = auth.currentUser?.uid;
      if (!uid) throw new Error("Not authenticated");
      // fullName is authoritative-server-owned — direct client writes to
      // users/{uid}.fullName are denied by firestore.rules.
      const functions = getFunctions(getApp(), 'us-central1');
      await httpsCallable(functions, 'updateDisplayName')({ fullName: profileData.fullName });
      // dob and gender are private — write to owner-only subcollection
      const { doc: fsDoc, setDoc } = await import("firebase/firestore");
      const privateUpdates: Record<string, string> = {};
      if (profileData.dob)    privateUpdates.dob    = profileData.dob;
      if (profileData.gender) privateUpdates.gender = profileData.gender;
      if (Object.keys(privateUpdates).length > 0) {
        await setDoc(fsDoc(db, 'users', uid, 'private', 'profile'), privateUpdates, { merge: true });
      }
      setCurrentView(AppView.MAP);
    } catch (error: any) {
      console.error("Failed to save profile: ", error);
      alert(t('edit_profile.save_failed'));
    }
  };


  // Product permission callbacks. OS vs browser details live in utils/geolocation.
  const locationCallbacks: LocationCallbacks = {
    requestLocationPermission: async () => {
      try {
        const snap = await requestLocationPermission();
        if (snap.locationServicesEnabled === false) {
          setLocationServicesEnabled(false);
          return;
        }
        if (snap.locationServicesEnabled === true) setLocationServicesEnabled(true);
        const next = reconcileLocationAccess(snap.status, locationAccess, resolveGeolocationPath());
        if (next !== locationAccess) persistReconciledAccess(next);
        setLocationAccess(next);
      } catch {}
    },
    openAppSettings: () => {
      locationCallbacks.recheckPermission();
    },
    openLocationServicesSettings: () => {
      // No settings deep-link in this phase; recheck covers returning from OS Settings.
    },
    canOpenAppSettings: false,
    canOpenLocationServicesSettings: false,
    recheckPermission: async () => {
      try {
        const snap = await checkLocationPermission();
        if (snap.locationServicesEnabled === false) {
          setLocationServicesEnabled(false);
          return;
        }
        if (snap.locationServicesEnabled === true) setLocationServicesEnabled(true);
        const reconciled = reconcileLocationAccess(snap.status, locationAccess, resolveGeolocationPath());
        if (reconciled !== locationAccess) persistReconciledAccess(reconciled);
        setLocationAccess(reconciled);
      } catch {}
    },
  };

  const handleLogout = async () => {
    try {
      await logoutUser();
      await forgetAllReminders();
    } catch (error) {
      console.error("Failed to logout: ", error);
      alert(t('settings.logout_failed'));
    }
  };

  // Settings asks first (LogoutSheet). The admin dashboard keeps the direct log out above.
  const [logoutAsked, setLogoutAsked] = useState(false);
  const [, setAgeAnswered] = useState(false); // re-renders once the 18+ answer is stored
  const confirmLogout = async () => {
    await logoutUser();
    await forgetAllReminders();
    setLogoutAsked(false);
  };

  const handleDeleteAccount = () => {
    originalUidRef.current = auth.currentUser?.uid ?? null;
    setDeletionOutcome('not_started');
    setDeletePhase('confirming');
  };

  // The server confirmed a deletion whose first answer was lost or unfinished.
  // Once another account is signed in, what is on this phone is theirs and stays.
  const completeConfirmedDeletion = async (uid: string) => {
    await finishAccountDeletion(uid);
    if (!signedInAsSomeoneElse(uid)) await forgetAllReminders();
    if (!signedInAsSomeoneElse(uid)) clearLocalAccountState();
    if (originalUidRef.current === uid) setDeletePhase('idle');
  };

  // The request failed or its answer was lost. Say only what the server can confirm.
  const handleDeletionFailure = async (error: unknown, account: User, sessionGen: number) => {
    const outcome = deletionStatusFromError(error) ?? await checkAccountDeletion(account);
    if (outcome === 'complete') {
      await completeConfirmedDeletion(account.uid);
      return;
    }
    // The session ended or changed meanwhile: whoever is here now is told nothing about it.
    if (sessionGen !== reauthSessionGenRef.current) return;
    if (signedInAsSomeoneElse(account.uid)) {
      handleDeleteModalDismiss();
      return;
    }
    setDeletionOutcome(outcome);
    setDeletePhase('failed');
  };

  const handleCheckDeletion = async () => {
    if (deletePhase === 'deleting') return;
    const account = deletionAccount();
    if (!account) {
      handleDeleteModalDismiss();
      return;
    }
    setCheckingDeletion(true);
    setDeletePhase('deleting');
    try {
      await handleDeletionFailure(null, account, reauthSessionGenRef.current);
    } finally {
      setCheckingDeletion(false);
    }
  };

  const startResendCooldown = () => {
    if (reauthCooldownRef.current) clearInterval(reauthCooldownRef.current);
    setReauthResendCooldown(30);
    reauthCooldownRef.current = setInterval(() => {
      setReauthResendCooldown(prev => {
        if (prev <= 1) { clearInterval(reauthCooldownRef.current!); reauthCooldownRef.current = null; return 0; }
        return prev - 1;
      });
    }, 1000);
  };

  const handleReauthSendOtp = async () => {
    if (reauthSendingRef.current) return;
    if (!deletionAccount()) {
      handleDeleteModalDismiss();
      return;
    }
    let currentUser;
    try {
      currentUser = requireAuthPhoneUser(auth);
    } catch {
      setDeletePhase('failed');
      return;
    }
    const sessionGen = reauthSessionGenRef.current;
    reauthSendingRef.current = true;
    setReauthError('');
    try {
      // Web uses Recaptcha. Android and iOS native use PhoneAuth + reauthenticateWithCredential.
      const result = await startPhoneReauthentication({
        currentUser,
        recaptchaRef: reauthRecaptchaRef,
        containerId: 'reauth-recaptcha-anchor',
      });
      if (sessionGen !== reauthSessionGenRef.current) return;
      setConfirmationResult(result);
      setDeletePhase('reauth_verifying_otp');
      startResendCooldown();
    } catch (error: any) {
      if (sessionGen !== reauthSessionGenRef.current) return;
      clearReauthState();
      const iosTone = iosPhoneAuthUiTone(error);
      if (iosTone) {
        reportIosPhoneAuthFailure(error, 'deletion_reauth_send');
        if (iosTone === 'invalid_number') {
          setReauthError(t('create_account.error_invalid'));
          setDeletePhase('reauth_entering_phone');
        } else if (iosTone === 'too_many_requests') {
          setReauthError(t('create_account.error_too_many'));
          setDeletePhase('reauth_entering_phone');
        } else {
          setDeletePhase('failed');
        }
      } else if (['auth/invalid-app-credential', 'auth/missing-app-credential', 'auth/captcha-check-failed'].includes(error?.code)) {
        setReauthError(t('phone_auth.error_expired'));
        setDeletePhase('reauth_entering_phone');
      } else {
        setDeletePhase('failed');
      }
    } finally {
      reauthSendingRef.current = false;
    }
  };

  const handleReauthVerifyOtp = async () => {
    if (!confirmationResult || reauthOtp.length < 6) return;
    if (deletePhase === 'deleting') return;
    if (reauthVerifyingRef.current) return;
    const originalUid = originalUidRef.current;
    if (!originalUid) { setDeletePhase('failed'); return; }
    let sessionGen = reauthSessionGenRef.current;
    const activeSession = confirmationResult;
    reauthVerifyingRef.current = true;
    setDeletePhase('deleting');
    let codeAccepted = false;
    let requestedFor: User | null = null;
    try {
      await activeSession.confirm(reauthOtp);
      if (sessionGen !== reauthSessionGenRef.current) return;
      // UID preservation check — abort if a different account was signed in during OTP
      verifyUidUnchanged(auth.currentUser?.uid, originalUid);
      codeAccepted = true;
      clearReauthState();
      // That clear is this attempt's own, so a later failure must still be shown.
      // Only a clear from elsewhere (the session ending) makes the attempt stale.
      sessionGen = reauthSessionGenRef.current;
      const account = auth.currentUser!;
      await unlinkFcmTokenBeforeDeletion(originalUid);
      if (sessionGen !== reauthSessionGenRef.current) return;
      requestedFor = account;
      await deleteUser(originalUid);
      if (!signedInAsSomeoneElse(originalUid)) await forgetAllReminders();
      if (!signedInAsSomeoneElse(originalUid)) clearLocalAccountState();
      if (originalUidRef.current === originalUid) setDeletePhase('idle');
    } catch (e: any) {
      // A request that was sent is followed up even if the session has ended since.
      if (requestedFor) {
        await handleDeletionFailure(e, requestedFor, sessionGen);
        return;
      }
      if (sessionGen !== reauthSessionGenRef.current) return;
      if (!codeAccepted) reportIosPhoneAuthConfirmFailure(e, 'deletion_reauth_confirm');
      if (e?.code === 'auth/account-switched' || e?.code === 'ios_phone_auth_uid_mismatch') {
        try { await signOut(auth); } catch {}
      }
      clearReauthState();
      if (codeAccepted && signedInAsSomeoneElse(originalUid)) setDeletePhase('idle');
      else setDeletePhase('failed');
    } finally {
      reauthVerifyingRef.current = false;
    }
  };

  const handleReauthResend = async () => {
    if (reauthResendCooldown > 0 || reauthSendingRef.current) return;
    if (!deletionAccount()) {
      handleDeleteModalDismiss();
      return;
    }
    let currentUser;
    try {
      currentUser = requireAuthPhoneUser(auth);
    } catch {
      setDeletePhase('failed');
      return;
    }
    const sessionGen = reauthSessionGenRef.current;
    reauthSendingRef.current = true;
    setReauthError('');
    try {
      const result = await resendPhoneReauthentication({
        currentUser,
        recaptchaRef: reauthRecaptchaRef,
        containerId: 'reauth-recaptcha-anchor',
      });
      if (sessionGen !== reauthSessionGenRef.current) return;
      setConfirmationResult(result);
      startResendCooldown();
    } catch (error: any) {
      if (sessionGen !== reauthSessionGenRef.current) return;
      clearReauthState();
      const iosTone = iosPhoneAuthUiTone(error);
      if (iosTone) {
        reportIosPhoneAuthFailure(error, 'deletion_reauth_resend');
        if (iosTone === 'invalid_number') {
          setReauthError(t('create_account.error_invalid'));
          setDeletePhase('reauth_entering_phone');
        } else if (iosTone === 'too_many_requests') {
          setReauthError(t('create_account.error_too_many'));
          setDeletePhase('reauth_entering_phone');
        } else {
          setDeletePhase('failed');
        }
      } else if (['auth/invalid-app-credential', 'auth/missing-app-credential', 'auth/captcha-check-failed'].includes(error?.code)) {
        setReauthError(t('phone_auth.error_expired'));
        setDeletePhase('reauth_entering_phone');
      } else {
        setDeletePhase('failed');
      }
    } finally {
      reauthSendingRef.current = false;
    }
  };

  const handleDeleteConfirm = async () => {
    if (deletePhase === 'deleting') return;
    const account = deletionAccount();
    if (!account) {
      handleDeleteModalDismiss();
      return;
    }
    const { uid } = account;
    const sessionGen = reauthSessionGenRef.current;
    setDeletePhase('deleting');
    try {
      await unlinkFcmTokenBeforeDeletion(uid);
      if (sessionGen !== reauthSessionGenRef.current) return;
      if (!deletionAccount()) {
        handleDeleteModalDismiss();
        return;
      }
      await deleteUser(uid);
      if (!signedInAsSomeoneElse(uid)) await forgetAllReminders();
      if (!signedInAsSomeoneElse(uid)) clearLocalAccountState();
      if (originalUidRef.current === uid) setDeletePhase('idle');
    } catch (error: any) {
      console.error("Failed to delete account:", error);
      if (error?.code !== 'functions/failed-precondition') {
        await handleDeletionFailure(error, account, sessionGen);
      } else if (sessionGen === reauthSessionGenRef.current) {
        if (deletionAccount()) setDeletePhase('reauth_entering_phone');
        else handleDeleteModalDismiss();
      }
    }
  };

  const renderView = () => {
    if (authStartupTimedOut) {
      return (
        <AuthStartupRecovery
          onRetry={() => {
            window.location.reload();
          }}
        />
      );
    }

    if (loading) {
      return <LoadingScreen />;
    }


    // Founder preview: real story, isolated callbacks, no signup, storage, or Ping side effects.
    if (previewOnboarding && ONBOARDING_V2_ANDROID_PREVIEW_ENABLED && currentView === AppView.SETTINGS && user?.id) {
      return (
        <>
          {previewOnboardingAccount ? (
            // The real Create account screen, inert: nothing can be typed or sent from the preview.
            <div className="h-full w-full" {...({ inert: '' } as Record<string, string>)} aria-hidden="true">
              <CreateAccountView onContinue={() => {}} onBack={() => {}} />
            </div>
          ) : (
            <OnboardingV2View
              initialState={previewStoryStart}
              leaving={!!onboardingHandoff.tx && !onboardingHandoff.tx.cancelling}
              onGetStarted={from => {
                onboardingHandoff.start(prefersReducedMotion() ? 'fade' : 'brand', from, () => {
                  setPreviewStoryStart('end');
                  setPreviewOnboardingAccount(true);
                  setFocusCreateAccount(true);
                });
              }}
              onAccount={() => setPreviewOnboarding(false)}
              androidBackRef={onboardingAndroidBackRef as React.MutableRefObject<OnboardingV2AndroidBackHandle | null>}
            />
          )}
          <button
            type="button"
            aria-label={t('settings.onboarding_preview_exit')}
            title={t('settings.onboarding_preview_exit')}
            onClick={() => setPreviewOnboarding(false)}
            className="fixed z-[70] right-3 top-[calc(env(safe-area-inset-top,0px)+58px)] h-10 w-10 rounded-full border border-white/30 bg-[#050d1c]/85 text-white flex items-center justify-center shadow-lg focus-visible:ring-2 focus-visible:ring-cyan-300"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </>
      );
    }

    // Visual-only location QA. OS permission cannot be requested or changed in preview mode.
    if (previewLocation && ONBOARDING_V2_ANDROID_PREVIEW_ENABLED && currentView === AppView.SETTINGS && user?.id) {
      return (
        <>
          <LocationPromptView previewMode onComplete={() => setPreviewLocation(false)} />
          <button
            type="button"
            aria-label={t('settings.location_preview_exit')}
            title={t('settings.location_preview_exit')}
            onClick={() => setPreviewLocation(false)}
            className="fixed z-[220] right-3 top-[calc(env(safe-area-inset-top,0px)+58px)] h-10 w-10 rounded-full border border-white/30 bg-[#050d1c]/85 text-white flex items-center justify-center shadow-lg focus-visible:ring-2 focus-visible:ring-cyan-300"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </>
      );
    }

    // MAP and MESSAGES share the same MapView instance so selectedItem survives the transition.
    // While Messages is the full-screen overlay, the map stays mounted but is inert so its
    // still-open Ping BottomSheet cannot reclaim keyboard focus (Android adjustResize).
    if (currentView === AppView.MAP || currentView === AppView.MESSAGES) {
      const messagesObscuresMap = currentView === AppView.MESSAGES;
      return (
        <>
          <div
            className="h-full"
            aria-hidden={messagesObscuresMap ? true : undefined}
            {...(messagesObscuresMap ? ({ inert: '' } as Record<string, string>) : {})}
          >
            <MapView
              user={user}
              onMessageUser={handleMessageUser}
              setView={navigatePrimary}
              myClaim={myClaim}
              pendingSpotId={pendingSpotId}
              onPendingSpotConsumed={() => setPendingSpotId(null)}
              onPendingSpotUnavailable={() => {
                setCurrentView(AppView.NOTIFICATIONS);
                setPushToast({
                  title: t('notifications.ping_unavailable'),
                  body: '',
                  intent: { version: 1, type: 'notifications' },
                });
              }}
              pendingMyCarOpen={pendingMyCarOpen}
              onPendingMyCarConsumed={() => setPendingMyCarOpen(false)}
              allowLocationTracking={locationAccess === 'granted'}
              showPrimaryNavigation={currentView === AppView.MAP}
              unreadMessagesCount={unreadMessagesCount}
              onPendingUpdatesCountChange={setPendingUpdatesCount}
              onboardingIntent={ONBOARDING_V2_ENABLED && !pendingSpotId && !pendingMyCarOpen ? mapOnboardingIntent : null}
              onOnboardingIntentHandled={() => setMapOnboardingIntent(null)}
              suppressAutoTour={ONBOARDING_V2_ENABLED}
            />
          </div>
          {currentView === AppView.MESSAGES && (
            <div className="fixed inset-0 z-50 bg-[var(--color-bg)]">
              <MessagesView
                user={user}
                activeChatContext={activeChatContext}
                contextPingId={activeChatContext ? chatReturnSpotId : null}
                onBack={() => {
                  setActiveChatContext(null);
                  setChatReturnSpotId(null);
                  setCurrentView(AppView.MAP);
                }}
                setView={navigatePrimary}
                unreadMessagesCount={unreadMessagesCount}
                pendingUpdatesCount={pendingUpdatesCount}
                androidBackRef={messagesAndroidBackRef}
                onViewPing={(id) => {
                  setActiveChatContext(null);
                  setChatReturnSpotId(null);
                  setPendingSpotId(id);
                  setCurrentView(AppView.MAP);
                }}
              />
              <ClaimBar className="is-over-nav" state={myClaim} onOpen={(id) => {
                myClaim.markOpened();
                setActiveChatContext(null);
                setChatReturnSpotId(null);
                setPendingSpotId(id);
                setCurrentView(AppView.MAP);
              }} />
            </div>
          )}
        </>
      );
    }

    switch (currentView) {
      case AppView.ONBOARDING:
        if (ONBOARDING_V2_ENABLED) {
          return <OnboardingV2View
            initialState={onboardingReturn === 'story' ? 'end' : 'welcome'}
            leaving={!!onboardingHandoff.tx && !onboardingHandoff.tx.cancelling}
            onGetStarted={from => {
              // The branded transition; the navigation happens at its swap, under full cover. No intention is chosen
              // in this flow, so none is saved, and any stale one is cleared: the map opens plainly after sign-up.
              onboardingHandoff.start(prefersReducedMotion() ? 'fade' : 'brand', from, () => {
                clearPendingIntent();
                localStorage.setItem('hasSeenOnboarding', '1');
                setOnboardingReturn('story');
                setCurrentView(AppView.CREATE_ACCOUNT);
                setFocusCreateAccount(true);
              });
            }}
            onAccount={() => {
              onboardingHandoff.start('fade', null, () => {
                clearPendingIntent();
                localStorage.setItem('hasSeenOnboarding', '1');
                setOnboardingReturn('account');
                setCurrentView(AppView.CREATE_ACCOUNT);
                setFocusCreateAccount(true);
              });
            }}
            androidBackRef={onboardingAndroidBackRef as React.MutableRefObject<OnboardingV2AndroidBackHandle | null>}
          />;
        }
        return <OnboardingView
          onComplete={() => { localStorage.setItem('hasSeenOnboarding', '1'); setCurrentView(AppView.CREATE_ACCOUNT); }}
          androidBackRef={onboardingAndroidBackRef}
        />;
      case AppView.CREATE_ACCOUNT:
        return <CreateAccountView
          onContinue={handleCreateAccount}
          onBack={ONBOARDING_V2_ENABLED && onboardingReturn !== null ? () => setCurrentView(AppView.ONBOARDING) : undefined}
          existingAccount={onboardingReturn === 'account'}
          onOpenLegal={document => setViewWithLegalReturn(legalViewFor(document))}
        />;
      case AppView.VERIFY_PHONE:
        return <VerifyPhoneView
          phone={phone}
          existingAccount={onboardingReturn === 'account'}
          confirmationResult={confirmationResult!}
          onVerify={async () => {
            // Primary: look up by UID — all user docs use firebaseUser.uid as doc ID.
            const uid = auth.currentUser?.uid;
            if (!uid) { setCurrentView(AppView.SETUP_PROFILE); return; }
            const userDoc = await getDoc(doc(db, 'users', uid));
            if (userDoc.exists()) {
              setUser(prev => projectPublicProfileSnapshot(prev, uid, userDoc.data(), {}));
              setCurrentView(locationAccess === 'unknown' ? AppView.LOCATION_PROMPT : AppView.MAP);
            } else {
              setCurrentView(AppView.SETUP_PROFILE);
            }
          }}
          onEditNumber={() => setCurrentView(AppView.CREATE_ACCOUNT)}
        />;
      case AppView.SETUP_PROFILE:
        return <NameEntryView onComplete={handleNameComplete} />;
      case AppView.COMPLETE_PROFILE:
        return <SetupProfileView phone={phone} onSave={handleSaveProfile} onSkip={() => setCurrentView(AppView.PROFILE)} />;
      case AppView.EDIT_PROFILE:
        return <EditProfileView onBack={() => setCurrentView(editProfileReturn)} />;
      case AppView.AI_ASSISTANT:
        // The Sign Scanner owns its header and Back. It replaced the Parking Tools hub, so the
        // map's Scan entry point opens the scanner directly.
        return (
          <div className="h-full flex flex-col bg-[var(--color-bg)]">
            <SignScannerView
              onBack={() => setCurrentView(AppView.MAP)}
              androidBackRef={signScannerAndroidBackRef}
            />
          </div>
        );

      case AppView.PROFILE:
        return <ProfileView user={user} setView={navigatePrimary} onBack={() => setCurrentView(AppView.MAP)} unreadMessagesCount={unreadMessagesCount} pendingUpdatesCount={pendingUpdatesCount} />;
      case AppView.SETTINGS:
        return <SettingsView user={user} setView={setViewWithLegalReturn} onBack={() => setCurrentView(AppView.PROFILE)} onLogout={() => setLogoutAsked(true)} onDeleteAccount={handleDeleteAccount} onPreviewOnboarding={ONBOARDING_V2_ANDROID_PREVIEW_ENABLED && user?.id ? () => setPreviewOnboarding(true) : undefined} onPreviewLocation={ONBOARDING_V2_ANDROID_PREVIEW_ENABLED && user?.id ? () => setPreviewLocation(true) : undefined} themePreference={themePreference} onThemeChange={setThemePreference} permissionState={nearbyPermissionState(locationAccess, { locationServicesEnabled })} notificationRuntime={notificationRuntime} phoneNumber={auth.currentUser?.phoneNumber} />;
      case AppView.NOTIFICATIONS_SETTINGS:
        return <NotificationsSettingsView user={user} onBack={() => setCurrentView(AppView.SETTINGS)} notificationRuntime={notificationRuntime} notificationBusy={notificationBusy} onEnableNotifications={handleEnableNotifications} onRecheckNotifications={handleRecheckNotifications} />;
      case AppView.LOCATION_SETTINGS:
        return <LocationSettingsView onBack={() => setCurrentView(locationReturnRef.current)} returnsToMap={locationReturnRef.current === AppView.MAP} permissionState={nearbyPermissionState(locationAccess, { locationServicesEnabled })} callbacks={locationCallbacks} />;
      case AppView.LANGUAGE_SETTINGS:
        return <LanguageSettingsView user={user} onBack={() => setCurrentView(AppView.SETTINGS)} />;
      case AppView.BLOCKED_USERS:
        return <BlockedUsersView user={user} onBack={() => setCurrentView(AppView.SETTINGS)} />;
      case AppView.NOTIFICATIONS:
        return (
          <>
            <NotificationsView user={user} onBack={() => setCurrentView(AppView.MAP)} onSelectSpot={(id) => { setPendingSpotId(id); setCurrentView(AppView.MAP); }} permissionState={nearbyPermissionState(locationAccess, { locationServicesEnabled })} callbacks={locationCallbacks} notificationRuntime={notificationRuntime} notificationBusy={notificationBusy} onEnableNotifications={handleEnableNotifications} onRecheckNotifications={handleRecheckNotifications} setView={navigatePrimary} unreadMessagesCount={unreadMessagesCount} pendingUpdatesCount={pendingUpdatesCount} />
            <ClaimBar className="is-over-nav" state={myClaim} onOpen={(id) => { myClaim.markOpened(); setPendingSpotId(id); setCurrentView(AppView.MAP); }} />
          </>
        );
      case AppView.ADMIN_LOGIN:
        return <AdminLoginView onVerified={() => setCurrentView(AppView.ADMIN_DASHBOARD)} />;
      case AppView.ADMIN_DASHBOARD:
        return <AdminDashboardView onLogout={handleLogout} />;
      case AppView.PARKING_SPACE:
        return <ActivitiesView user={user} onBack={() => setCurrentView(AppView.PROFILE)} />;
      case AppView.PRIVACY_POLICY:
        return <PrivacyPolicyView onBack={closeLegal} />;
      case AppView.TERMS_OF_USE:
        return <TermsOfUseView onBack={closeLegal} />;
      case AppView.CONTACT_US:
        return <ContactUsView onBack={() => setCurrentView(AppView.SETTINGS)} />;
      case AppView.EDIT_VEHICLE: {
        const afterVehicle = locationAccess === 'unknown' ? AppView.LOCATION_PROMPT : AppView.MAP;
        return <EditVehicleView
          user={user}
          onBack={() => { setVehicleOnboarding(false); setCurrentView(vehicleOnboarding ? afterVehicle : AppView.PROFILE); }}
          isOnboarding={vehicleOnboarding}
          onSkip={vehicleOnboarding ? () => { setVehicleOnboarding(false); setCurrentView(afterVehicle); } : undefined}
        />;
      }
      case AppView.LOCATION_PROMPT:
        return <LocationPromptView
          onComplete={(access) => {
            persistAccessChoice(access);
            setLocationAccess(access);
            setCurrentView(AppView.MAP);
          }}
        />;
      default:
        return <CreateAccountView
          onContinue={handleCreateAccount}
          onOpenLegal={document => setViewWithLegalReturn(legalViewFor(document))}
        />;
    }
  };

  const isMapView = currentView === AppView.MAP || currentView === AppView.MESSAGES;

  const screens = (
    <div className="h-full w-full flex flex-col bg-[var(--color-bg)] text-[var(--color-text)] font-sans selection:bg-queen-500 selection:text-white transition-colors duration-300">
      {AppCheckQaPanel && (
        <Suspense fallback={null}>
          <AppCheckQaPanel />
        </Suspense>
      )}
      <main className={`flex-1 min-h-0 relative ${isMapView ? 'overflow-hidden' : 'overflow-y-auto'}`}>
        <ErrorBoundary>
          <Suspense fallback={<LoadingScreen />}>
            {/* Unmounted, not covered: phone sign-in must not go on behind a refusal. */}
            {ageGate === 'open' ? renderView() : ageGate === 'checking' && <LoadingScreen />}
          </Suspense>
        </ErrorBoundary>
      </main>

      {onboardingHandoff.tx && (
        <BrandTransition mode={onboardingHandoff.tx.mode} from={onboardingHandoff.tx.from} run={onboardingHandoff.tx.run}
          cancelling={onboardingHandoff.tx.cancelling} onDone={onboardingHandoff.done} />
      )}

      {/* A new message is already visible while Messages is open (D-05). */}
      {ageGate === 'open' && pushToast && !(pushToast.intent.type === 'messages' && currentView === AppView.MESSAGES) && (
        <ForegroundNotificationToast
          title={pushToast.title}
          body={pushToast.body}
          openLabel={t('notifications.open_action')}
          dismissLabel={t('notifications.dismiss_action')}
          onOpen={() => {
            notificationIntentQueueRef.current?.accept(pushToast.intent);
            setPushToast(null);
          }}
          onDismiss={() => setPushToast(null)}
        />
      )}

      {ageGate === 'open' && accountUnavailable && user && <AccountUnavailableNotice onDismiss={() => setAccountUnavailable(false)} />}

      {ageGate === 'refused' && deletePhase === 'idle' && (
        <AgeRefusal signedIn={!!user} onLogout={handleLogout} onDelete={handleDeleteAccount} />
      )}

      {ageGate === 'open' && user && deletePhase === 'idle' && !hasConfirmedAge() && currentView !== AppView.TERMS_OF_USE && currentView !== AppView.PRIVACY_POLICY && (
        <AgeNotice
          onConfirm={() => { confirmAge(); setAgeAnswered(true); }}
          onLogout={handleLogout}
          onDelete={handleDeleteAccount}
          onOpenTerms={() => setViewWithLegalReturn(AppView.TERMS_OF_USE)}
        />
      )}

      {titleUnlock && (
        <div className="fixed top-20 left-1/2 -translate-x-1/2 z-50 bg-[var(--color-glass)] backdrop-blur-xl border border-yellow-500/30 rounded-2xl px-6 py-4 shadow-2xl text-center pointer-events-none">
          <div className="text-3xl mb-1">👑</div>
          <p className="text-sm font-bold text-[var(--color-text)]">{t('profile.title_unlocked')}</p>
          <p className="text-base font-extrabold text-[var(--color-warning)] mt-0.5">{titleText(titleUnlock)}</p>
        </div>
      )}

      {ageGate === 'open' && logoutAsked && currentView === AppView.SETTINGS && (
        <LogoutSheet
          userId={user?.id ?? null}
          claim={myClaim.claim}
          onCancel={() => setLogoutAsked(false)}
          onReturnToHandoff={id => { setLogoutAsked(false); myClaim.markOpened(); setPendingSpotId(id); setCurrentView(AppView.MAP); }}
          onConfirm={confirmLogout}
        />
      )}
      {deletePhase !== 'idle' && (
        <AccessibleModal
          ariaLabel={t('settings.delete_confirm_title')}
          initialFocusRef={deleteCancelRef}
          onDismiss={deletePhase === 'deleting' ? undefined : handleDeleteModalDismiss}
          overlayClassName="fixed inset-0 z-[300] bg-black/70 flex items-end sm:items-center justify-center p-4"
          panelClassName="bg-[var(--color-bg)] border border-[var(--color-border)] rounded-2xl p-6 max-w-sm w-full"
        >
            {deletePhase === 'confirming' && (
              <>
                <h2 className="text-xl font-bold text-red-500 mb-2">{t('settings.delete_confirm_title')}</h2>
                <p className="text-sm text-[var(--color-text-secondary)] mb-6">{t('settings.delete_confirm_body')}</p>
                <div className="flex gap-3">
                  <button
                    ref={deleteCancelRef}
                    onClick={() => setDeletePhase('idle')}
                    className="flex-1 py-3 rounded-xl border border-[var(--color-border)] text-[var(--color-text)] font-medium"
                  >
                    {t('settings.delete_cancel')}
                  </button>
                  <button
                    onClick={handleDeleteConfirm}
                    className="flex-1 py-3 rounded-xl bg-red-600 text-white font-semibold"
                  >
                    {t('settings.delete_account')}
                  </button>
                </div>
              </>
            )}
            {deletePhase === 'deleting' && (
              <p role="status" className="text-center text-[var(--color-text)] py-4">{t(checkingDeletion ? 'settings.delete_checking' : 'settings.delete_deleting')}</p>
            )}
            {deletePhase === 'failed' && (
              <>
                <p role="alert" className="text-center text-red-500 mb-4">
                  {t(deletionOutcome === 'partial' ? 'settings.delete_partial'
                    : deletionOutcome === 'unknown' ? 'settings.delete_unknown'
                    : 'settings.delete_failed')}
                </p>
                <div className="flex gap-3">
                  <button
                    ref={deleteCancelRef}
                    onClick={() => setDeletePhase('idle')}
                    className="flex-1 py-3 rounded-xl border border-[var(--color-border)] text-[var(--color-text)]"
                  >
                    {t('settings.delete_cancel')}
                  </button>
                  <button
                    onClick={deletionOutcome === 'unknown' ? handleCheckDeletion : handleDeleteConfirm}
                    className="flex-1 py-3 rounded-xl bg-red-600 text-white font-semibold"
                  >
                    {t(deletionOutcome === 'unknown' ? 'settings.delete_check_again' : 'settings.delete_retry')}
                  </button>
                </div>
              </>
            )}
            {deletePhase === 'reauth_entering_phone' && (
              <>
                <h2 className="text-lg font-bold text-[var(--color-text)] mb-1">{t('settings.delete_reauth_title')}</h2>
                <p className="text-sm text-[var(--color-text-secondary)] mb-4">{t('settings.delete_reauth_phone_hint')}</p>
                {reauthError && <p role="alert" className="text-sm text-[var(--color-danger)] mb-4">{reauthError}</p>}
                <p
                  aria-live="assertive"
                  className="w-full mb-4 px-4 py-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text)] text-center tracking-widest select-none"
                >
                  {maskPhoneNumber(auth.currentUser?.phoneNumber ?? '')}
                </p>
                <div className="flex gap-3">
                  <button
                    ref={deleteCancelRef}
                    onClick={() => { clearReauthState(); setDeletePhase('idle'); }}
                    className="flex-1 py-3 rounded-xl border border-[var(--color-border)] text-[var(--color-text)] font-medium"
                  >{t('settings.delete_cancel')}</button>
                  <button
                    onClick={handleReauthSendOtp}
                    className="flex-1 py-3 rounded-xl bg-red-600 text-white font-semibold"
                  >{t('settings.delete_reauth_send_code')}</button>
                </div>
              </>
            )}
            {deletePhase === 'reauth_verifying_otp' && (
              <>
                <h2 className="text-lg font-bold text-[var(--color-text)] mb-1">{t('settings.delete_reauth_title')}</h2>
                <p className="text-sm text-[var(--color-text-secondary)] mb-4">{t('settings.delete_reauth_otp_hint')}</p>
                {reauthError && <p role="alert" className="text-sm text-[var(--color-danger)] mb-4">{reauthError}</p>}
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={reauthOtp}
                  onChange={e => setReauthOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="123456"
                  aria-label={t('settings.delete_reauth_code_label')}
                  autoComplete="one-time-code"
                  className="w-full mb-3 px-4 py-3 rounded-xl border border-[var(--color-border)] bg-transparent text-[var(--color-text)] text-center tracking-widest text-xl placeholder:text-[var(--color-text-secondary)] focus:outline-none focus:border-red-500"
                />
                <div className="flex gap-3 mb-3">
                  <button
                    ref={deleteCancelRef}
                    onClick={() => { clearReauthState(); setDeletePhase('idle'); }}
                    className="flex-1 py-3 rounded-xl border border-[var(--color-border)] text-[var(--color-text)] font-medium"
                  >{t('settings.delete_cancel')}</button>
                  <button
                    onClick={handleReauthVerifyOtp}
                    disabled={reauthOtp.length < 6}
                    className="flex-1 py-3 rounded-xl bg-red-600 disabled:opacity-50 text-white font-semibold"
                  >{t('settings.delete_reauth_verify')}</button>
                </div>
                <button
                  onClick={handleReauthResend}
                  disabled={reauthResendCooldown > 0}
                  className="w-full text-sm text-[var(--color-text-secondary)] disabled:opacity-40"
                >
                  {reauthResendCooldown > 0
                    ? `${t('settings.delete_reauth_resend')} (${reauthResendCooldown}s)`
                    : t('settings.delete_reauth_resend')}
                </button>
              </>
            )}
            {/* Invisible reCAPTCHA anchor — must remain in DOM whenever the modal is open */}
            <div id="reauth-recaptcha-anchor" />
        </AccessibleModal>
      )}
    </div>
  );
  // Around everything: no screen, sheet or notice may stay reachable once an update is required.
  return <UpdateRequiredGate>{screens}</UpdateRequiredGate>;
}
