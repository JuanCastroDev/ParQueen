// Source contracts for the Onboarding 2.0 integration (same style as StreetParkingView.streetIntel.test.tsx).
// They pin the routing, rollback and privacy rules that App.tsx is too large to render in a unit test.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEVICE_STATE_INVENTORY } from '../../utils/deviceStatePolicy';
import { ONBOARDING_V2_ENABLED } from '../../utils/onboardingFlags';

const root = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n');
const app = read('App.tsx');
const map = read('views/StreetParkingView.tsx');
const database = read('database.ts');

const between = (source: string, startText: string, endText: string): string => {
  const start = source.indexOf(startText);
  const end = source.indexOf(endText, start + startText.length);
  expect(start, startText).toBeGreaterThan(-1);
  expect(end, endText).toBeGreaterThan(start);
  return source.slice(start, end);
};

describe('rollback flag', () => {
  it('is off unless VITE_ONBOARDING_V2=1 is set at build time (legacy onboarding by default)', () => {
    expect(import.meta.env.VITE_ONBOARDING_V2).not.toBe('1');
    expect(ONBOARDING_V2_ENABLED).toBe(false);
    expect(read('utils/onboardingFlags.ts')).toContain("import.meta.env.VITE_ONBOARDING_V2 === '1'");
  });

  it('keeps the legacy OnboardingView and the vehicle step as the flag-off path', () => {
    const onboardingCase = between(app, 'case AppView.ONBOARDING:', 'case AppView.CREATE_ACCOUNT:');
    expect(onboardingCase).toContain('if (ONBOARDING_V2_ENABLED)');
    expect(onboardingCase).toContain('<OnboardingV2View');
    expect(onboardingCase).toContain('return <OnboardingView');
    const nameComplete = between(app, 'const handleNameComplete', 'const handleSaveProfile');
    expect(nameComplete).toContain("httpsCallable(functions, 'claimUsername')({ username })");
    expect(nameComplete).toMatch(/} else {\s+setVehicleOnboarding\(true\);\s+setCurrentView\(AppView\.EDIT_VEHICLE\);/);
  });

  it('loads Onboarding 2.0 lazily so the map engine and story stay out of the first-paint bundle', () => {
    expect(app).toContain("const OnboardingV2View = lazy(() => import('./views/onboarding-v2/OnboardingV2View')");
    expect(app).not.toMatch(/import \{ OnboardingV2View \}/);
    const view = read('views/onboarding-v2/OnboardingV2View.tsx');
    expect(view).not.toMatch(/mapbox|leaflet|StreetParkingView|firebase/);
  });
});

describe('authenticated Android-only founder preview', () => {
  it('requires both an explicit build flag and the native Android runtime', () => {
    const preview = read('utils/onboardingPreview.ts');
    expect(preview).toContain("import.meta.env.VITE_OBV2_PREVIEW === '1'");
    expect(preview).toContain('Capacitor.isNativePlatform()');
    expect(preview).toContain("Capacitor.getPlatform() === 'android'");
    expect(preview).toContain('export const ONBOARDING_V2_ANDROID_PREVIEW_ENABLED: boolean =');
    expect(preview).toContain('ONBOARDING_V2_ENABLED &&');
    expect(app).toContain('onPreviewOnboarding={ONBOARDING_V2_ANDROID_PREVIEW_ENABLED && user?.id ? () => setPreviewOnboarding(true) : undefined}');
    const settings = read('views/SettingsView.tsx');
    expect(settings).toContain('{onPreviewOnboarding && (');
    expect(settings).toContain('data-testid="settings-preview-onboarding"');
  });

  it('plays the real story and transition, then shows Create account inert: no signup, intention, storage or Ping', () => {
    const preview = between(app, 'if (previewOnboarding && ONBOARDING_V2_ANDROID_PREVIEW_ENABLED', '// Visual-only location QA.');
    expect(preview).toContain('<OnboardingV2View');
    expect(preview).toContain("onboardingHandoff.start(prefersReducedMotion() ? 'fade' : 'brand', from, () => {");
    expect(preview).toContain('setPreviewOnboardingAccount(true)');
    // the real Create account screen, inert and with no-op callbacks: nothing can be typed, sent or navigated
    const account = between(preview, '{previewOnboardingAccount ? (', ') : (');
    expect(account).toContain("{...({ inert: '' } as Record<string, string>)} aria-hidden=\"true\"");
    expect(account).toContain('<CreateAccountView onContinue={() => {}} onBack={() => {}} />');
    expect(account).not.toContain('handleCreateAccount');
    expect(preview).toContain('onAccount={() => setPreviewOnboarding(false)}');
    expect(preview).toContain("onClick={() => setPreviewOnboarding(false)}");
    expect(preview).not.toMatch(/PendingIntent|localStorage|setCurrentView|setOnboardingReturn|addDoc|setDoc|httpsCallable|publish/i);
    expect(app).toContain('if (state.previewOnboarding && state.currentView === AppView.SETTINGS)');
  });

  it('Back in the preview mirrors the real flow, and leaving the preview resets it', () => {
    const back = between(app, 'if (state.previewOnboarding && state.currentView === AppView.SETTINGS) {', 'diag(\'back:press\'');
    expect(back).toContain("if (handoff === 'before-swap') return;");
    expect(back).toContain("if (handoff === 'after-swap' || state.previewOnboardingAccount) {");
    expect(back).toContain("if (onboardingAndroidBackRef.current?.handleAndroidBack() === 'handled') return;");
    expect(back).toContain('setPreviewOnboarding(false);');
    const reset = between(app, '// Leaving the founder preview resets it', '}, [previewOnboarding]);');
    expect(reset).toContain('onboardingHandoff.cancel();');
    expect(reset).toContain('setPreviewOnboardingAccount(false);');
  });
});

describe('signup with Onboarding 2.0', () => {
  it('skips the mandatory vehicle step and keeps username ownership on the server', () => {
    const nameComplete = between(app, 'const handleNameComplete', 'const handleSaveProfile');
    const v2 = between(nameComplete, 'if (ONBOARDING_V2_ENABLED) {', '} else {');
    expect(v2).toContain('shouldShowPrimer(locationAccess) ? AppView.LOCATION_PROMPT : AppView.MAP');
    expect(v2).not.toContain('EDIT_VEHICLE');
    expect(nameComplete.indexOf("'claimUsername'")).toBeLessThan(nameComplete.indexOf('ONBOARDING_V2_ENABLED'));
  });

  it('Get Started plays the branded transition and opens the existing phone sign-up at its swap, with no intention', () => {
    const v2 = between(app, 'return <OnboardingV2View', '/>;');
    expect(v2).toContain("initialState={onboardingReturn === 'story' ? 'end' : 'welcome'}");
    // a cancelled hand-off (fading away) gives the story back at once
    expect(v2).toContain('leaving={!!onboardingHandoff.tx && !onboardingHandoff.tx.cancelling}');
    const started = between(v2, 'onGetStarted={from => {', 'onAccount={() => {');
    expect(started).toContain("onboardingHandoff.start(prefersReducedMotion() ? 'fade' : 'brand', from, () => {");
    // a stale intention (e.g. from an older build) is cleared before Create account, so the map opens plainly
    expect(started).toContain('clearPendingIntent();');
    expect(started.indexOf('clearPendingIntent()')).toBeLessThan(started.indexOf('setCurrentView(AppView.CREATE_ACCOUNT)'));
    expect(started).toContain("localStorage.setItem('hasSeenOnboarding', '1');");
    expect(started).toContain("setOnboardingReturn('story');");
    expect(started).toContain('setFocusCreateAccount(true);');
    // no intention is ever chosen or defaulted anywhere in the app
    expect(app).not.toContain('savePendingIntent');
    expect(app).not.toMatch(/onChooseIntent|setOnboardingReturn\('choose'\)/);
  });

  it('the existing-account route crossfades to the same sign-up, clears any stale intention and Back returns to the welcome, not the story', () => {
    const v2 = between(app, 'return <OnboardingV2View', '/>;');
    const account = between(v2, 'onAccount={() => {', 'androidBackRef=');
    expect(account).toContain("onboardingHandoff.start('fade', null, () => {");
    expect(account).toContain('clearPendingIntent();');
    expect(account).toContain("localStorage.setItem('hasSeenOnboarding', '1');");
    expect(account).toContain("setOnboardingReturn('account');");
    // 'account' returns to the welcome: only 'story' opens the completed story
    expect(app).toContain("initialState={onboardingReturn === 'story' ? 'end' : 'welcome'}");
    expect(account).toContain('setCurrentView(AppView.CREATE_ACCOUNT);');
  });

  it('the transition lives at the app navigation level, above every view, and outside the lazy story bundle', () => {
    expect(app).toContain("import { BrandTransition } from './views/onboarding-v2/BrandTransition';");
    expect(app.indexOf('<BrandTransition')).toBeGreaterThan(app.indexOf('</main>'));
    expect(app).toContain('{onboardingHandoff.tx && (');
    const transition = read('views/onboarding-v2/BrandTransition.tsx');
    expect(transition).not.toMatch(/OnboardingV2View|GuidedScene|useGuidedStory/);
    const handoff = read('views/onboarding-v2/useOnboardingHandoff.ts');
    expect(handoff).not.toMatch(/OnboardingV2View|GuidedScene|useGuidedStory|PendingIntent|localStorage/);
  });

  it('Create account is preloaded before the swap and receives focus once it is shown', () => {
    expect(app).toContain("if (ONBOARDING_V2_ENABLED && (currentView === AppView.ONBOARDING || previewOnboarding)) void import('./views/CreateAccountView');");
    expect(app).toContain("document.getElementById('create-account-heading')");
    expect(read('views/CreateAccountView.tsx')).toMatch(/<h1[^>]*id="create-account-heading"[^>]*tabIndex=\{-1\}/);
  });

  it('Android Back stops a running transition: before the swap nothing moved; after it, back to where it started', () => {
    const back = between(app, '// Onboarding 2.0 hand-off running: Back stops it.', 'diag(\'back:press\'');
    expect(back).toContain('if (state.currentView === AppView.ONBOARDING || state.currentView === AppView.CREATE_ACCOUNT) {');
    expect(back).toContain("if (handoff === 'before-swap') return;");
    expect(back).toMatch(/if \(handoff === 'after-swap' && state\.onboardingReturn !== null\) \{\s+setCurrentView\(AppView\.ONBOARDING\);/);
  });

  it('the phone screen offers Back only when it was reached from onboarding, and words a returning driver as logging in', () => {
    const create = between(app, 'case AppView.CREATE_ACCOUNT:', 'case AppView.VERIFY_PHONE:');
    expect(create).toContain("onBack={ONBOARDING_V2_ENABLED && onboardingReturn !== null ? () => setCurrentView(AppView.ONBOARDING) : undefined}");
    expect(create).toContain("existingAccount={onboardingReturn === 'account'}");
    expect(app).toContain("returnToOnboarding: ONBOARDING_V2_ENABLED && state.onboardingReturn !== null");
  });
});

describe('intention consumption on the map', () => {
  it('binds to the signed-in account and is taken only on MAP, after deep links', () => {
    const effects = between(app, '// Onboarding 2.0 intention: local navigation context only', 'const queue = createNotificationIntentQueue(');
    expect(effects).toContain('bindPendingIntent(uid)');
    expect(effects).toContain("if (!uid || currentView !== AppView.MAP) return;");
    expect(effects).toMatch(/if \(pendingSpotId \|\| pendingMyCarOpen\) \{\s+clearPendingIntent\(\);/);
    expect(effects).toContain('takePendingIntent(uid)');
    expect(effects).toContain('setMapOnboardingIntent(null)');
  });

  it('a valid actionable notification clears the intention; a generic one does not', () => {
    const ping = between(app, 'openPing: spotId => {', 'openMyCar:');
    expect(ping).toContain('clearPendingIntent()');
    expect(ping).toContain('setMapOnboardingIntent(null)');
    const car = between(app, 'openMyCar: () => {', 'openNotifications:');
    expect(car).toContain('clearPendingIntent()');
    const generic = between(app, 'openNotifications: () => {', '});');
    expect(generic).not.toContain('clearPendingIntent');
  });

  it('the map receives the intention only with no pending deep link', () => {
    expect(app).toContain('onboardingIntent={ONBOARDING_V2_ENABLED && !pendingSpotId && !pendingMyCarOpen ? mapOnboardingIntent : null}');
    expect(app).toContain('suppressAutoTour={ONBOARDING_V2_ENABLED}');
  });

  it("'leave' opens the existing Ping composer through the primary action and never publishes", () => {
    const effect = between(map, 'if (!onboardingIntent || !mapReady || !user?.id) return;', 'onOnboardingIntentHandled?.();');
    expect(effect).toContain("if (onboardingIntent === 'leave') handlePrimaryMapAction();");
    expect(effect).toContain("else if (onboardingIntent === 'explore') setExploreChipVisible(true);");
    expect(effect).toContain('if (selectedItem || stackGroup || isSpotModalOpen) return;');
    expect(effect).not.toMatch(/addDoc|setDoc|updateDoc|httpsCallable|publish|createSpot|reportSpot/i);
    const primary = between(map, 'const handlePrimaryMapAction = () => {', '// Replaces the floating');
    expect(primary).toContain('setSpotModalOpen(true)');
    expect(primary).not.toMatch(/addDoc|setDoc|httpsCallable/);
  });

  it("'explore' only offers the tour; the first-run tour no longer starts by itself", () => {
    const chip = between(map, '{exploreChipVisible && !showTour && !vehicleHintVisible && mapPrimaryNavigationVisible && (', '{showTour && <AppTour');
    expect(chip).toContain('setShowTour(true)');
    expect(chip).toContain("t('map.explore_chip_dismiss')");
    expect(map).toMatch(/if \(suppressAutoTour\) return;/);
  });
});

describe('D22 vehicle-details suggestion', () => {
  it('reads the counter from the server before publishing, only for new Pings under the flag', () => {
    const save = between(map, 'const handleSaveSpot = async', 'const onSaveError');
    expect(save).toContain('const isNewPublication = !selectedItem;');
    expect(save).toContain("getDocFromServer(doc(db, 'users', user.id))");
    expect(save.indexOf('getDocFromServer')).toBeLessThan(save.indexOf('const onSaveSuccess'));
    expect(save).toContain('.catch(() => null)');
  });

  it('shows only from the success path and never blocks or alters the Ping', () => {
    const successAll = between(map, 'const onSaveSuccess = () => {', 'const onSaveError');
    expect(successAll).toContain('if (ONBOARDING_V2_ENABLED && isNewPublication)');
    const success = between(successAll, 'if (ONBOARDING_V2_ENABLED && isNewPublication)', '};');
    expect(success).toContain('markVehicleHintShown()');
    expect(success).not.toMatch(/await|setDoc|updateDoc|commitPingCreate/);
    const card = between(map, '{vehicleHintVisible && mapPrimaryNavigationVisible && (', '{exploreChipVisible');
    expect(card).toContain('role="status"');
    expect(card).toContain('setView(AppView.EDIT_VEHICLE)');
    expect(card).toContain("t('map.vehicle_hint_dismiss')");
  });
});

describe('Guided Final design fidelity (approved prototype, docs/previews/onboarding-concepts)', () => {
  const view = read('views/onboarding-v2/OnboardingV2View.tsx');
  const css = read('views/onboarding-v2/onboardingV2.css');
  const guidedCss = read('views/onboarding-v2/onboardingGuided.css');
  const welcome = read('views/onboarding-v2/WelcomeScreen.tsx');
  const scene = read('views/onboarding-v2/GuidedScene.tsx');
  const transitionCss = read('views/onboarding-v2/brandTransition.css');

  it('the welcome has no leftover carousel progress dots and keeps the existing-account route', () => {
    expect(welcome).not.toContain('h-[8px] w-8'); expect(welcome).not.toContain('[0, 1, 2].map');
    expect(welcome).toContain('obv2-get-started');
    expect(welcome).toContain('obv2-welcome-account');
  });

  it('the guided styles layer on the shared onboarding styles; the intention chooser is gone', () => {
    expect(view).toContain("import './onboardingV2.css';");
    expect(view).toContain("import './onboardingGuided.css';");
    expect(guidedCss).not.toMatch(/ph-choose|p-choose|\.opt\b/);
    expect(view).not.toMatch(/intent_|onChooseIntent|choose_heading/);
  });

  it('the welcome dissolves into the first story frame; under Get Started the words step back, the button gives and the street drifts towards the Ping', () => {
    expect(css).toContain('.pq-obv2-host > .obv2-welcome.leaving > * { opacity: 0 !important; animation: none !important;');
    expect(guidedCss).toContain('.pq-obv2.gf.gf-leaving :is(.rf-eyebrow, .rf-msg) { opacity: 0; transition: opacity var(--tx-press-dur, 160ms)');
    expect(guidedCss).toContain('.pq-obv2.gf.gf-leaving .rf-cta { transform: none; animation: gf-press');
    expect(guidedCss).toContain('.pq-obv2.gf.complete.gf-leaving:not(.rm) {');
    expect(guidedCss).toContain('transform-origin: var(--gf-drift-x, 50%) var(--gf-drift-y, 40%);');
    expect(view).toContain('...STORY_TX_VARS');
    // the invisible measuring copy never animates the hand-off (its uncomposited transitions re-rasterised the street on the S20)
    expect(guidedCss).toContain('.pq-obv2.gf.complete .obv2-measure :is(.rf-eyebrow, .rf-msg, .rf-actions, .rf-cta) { transition: none; animation: none; }');
    expect(guidedCss).toContain('.pq-obv2-host.gf-returning { animation: gf-return 220ms ease both; }');
  });

  it('the story panel keeps the tallest moment height in both languages, so nothing jumps', () => {
    expect(guidedCss).toContain('min-height: var(--cap-h, 0px)');
    expect(view).toContain("'--cap-h'");
    expect(view).toContain("(['en', 'es'] as const).flatMap");
  });

  it('the street continues below its frame and the camera never shows past the art', () => {
    expect(scene).toContain("import envForeArt from '../../assets/onboarding-v2/env-fore.webp';");
    expect(css).toContain('.pq-obv2 .art > .layer-fore { top: 600px; bottom: auto; height: 300px; }');
    expect(read('views/onboarding-v2/onboardingV2Layout.ts')).toContain('export const ART_BOTTOM = SCENE_HEIGHT + 300;');
    expect(read('views/onboarding-v2/guidedCamera.ts')).toContain('const ty = clamp(want, H - ART_BOTTOM * k, 0);');
    const fore = read('assets/onboarding-v2/env-fore.svg');
    expect(fore.startsWith('<svg')).toBe(true); expect(fore).toContain('viewBox="0 600 390 300"');
  });

  it('the street is shown as bitmaps of the source art, sized for the closest shot, so zooming never re-rasterises it', () => {
    expect(scene).toContain("import envArt from '../../assets/onboarding-v2/env.webp';");
    // VP8L/VP8 canvas size from the RIFF header: width x height must keep the 390 x 600 and 390 x 300 aspect of the SVGs
    const size = (file: string) => {
      const b = readFileSync(join(root, 'assets/onboarding-v2', file));
      expect(b.toString('ascii', 0, 4) + b.toString('ascii', 8, 12)).toBe('RIFFWEBP');
      const chunk = b.toString('ascii', 12, 16);
      if (chunk === 'VP8X') return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
      if (chunk === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
      const bits = b.readUInt32LE(21); return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)];
    };
    expect(size('env.webp')).toEqual([2520, 3877]);
    expect(size('env-fore.webp')).toEqual([2520, 1938]);
    // opportunity is the closest shot (1.75x of the phone-width fit), and 2520 px covers it on a 360 px wide DPR-4 phone
    expect(read('views/onboarding-v2/guidedCamera.ts')).toContain("'r-opportunity': { rect: [40, 350, 214, 496], maxZoom: 1.75");
    expect(read('scripts/render-onboarding-street.mjs')).toContain('const STREET_BITMAP_WIDTH = 2520;');
  });

  it('the transition bloom, wave and glow are drawn inside their boxes (closest-side), so no light is ever clipped', () => {
    expect(transitionCss.match(/radial-gradient\(circle closest-side/g)).toHaveLength(3);
  });
});

describe('sign-out and deletion', () => {
  it('logout clears the intention with all account state, keeping only device preferences', () => {
    const logout = between(database, 'export const logoutUser', 'await signOut(auth);');
    expect(logout).toContain("clearDeviceState('logout')");
    const keptOnLogout = DEVICE_STATE_INVENTORY.filter(entry => entry.keepOn.includes('logout')).map(entry => entry.key);
    expect(keptOnLogout).toEqual(expect.arrayContaining(['parqueen_lang', 'hasSeenOnboarding']));
    expect(keptOnLogout).not.toContain('parqueen_onboarding_intent_v1');
  });

  it('account deletion keeps only theme and language, so the intention is removed', () => {
    const clear = between(app, 'const clearLocalAccountState = () => {', '};');
    expect(clear).toContain("clearDeviceState('deletion')");
    expect(DEVICE_STATE_INVENTORY.filter(entry => entry.store === 'local' && entry.keepOn.includes('deletion')).map(entry => entry.key))
      .toEqual(['theme', 'parqueen_lang']);
  });
});
