import { test, expect, type Page } from '@playwright/test';

// The answer to "is this build still supported?" can arrive while something is open. From then on the update screen
// must be the only thing that can be tapped, focused or read out. Real App, real browser. The account is made up,
// nothing outside this computer is reached, and the answer comes when the test gives it.
const FAKES: Record<string, string> = {
  '/utils/appVersionGate.ts': `
    export const isBelowMinimum = () => false;
    export const isUpdateRequired = () => new Promise(resolve => { (window.answers ??= []).push(resolve); });`,
  '/utils/browserCredentials.ts': `
    export const getMapboxToken = () => 'pk.e2e';`,
  '/node_modules/.vite/deps/firebase_auth.js': `
    const driver = { uid: 'e2e', phoneNumber: null, getIdToken: async () => '', getIdTokenResult: async () => ({ claims: {} }) };
    export const onAuthStateChanged = (_auth, next) => { setTimeout(() => next(driver)); return () => {}; };
    export const signOut = async () => { window.signedOut = true; };`,
  '/node_modules/.vite/deps/firebase_firestore.js': `
    const metadata = { fromCache: false, hasPendingWrites: false };
    const snapshot = ref => ref.type === 'document'
      ? { id: ref.id, metadata, exists: () => ref.path === 'users/e2e', data: () => (ref.path === 'users/e2e' ? { name: 'Test Driver', username: 'testdriver' } : undefined) }
      : { metadata, docs: [], empty: true, size: 0, forEach() {}, docChanges: () => [] };
    export const getDoc = async ref => snapshot(ref);
    export const getDocs = async ref => snapshot(ref);
    export const onSnapshot = (ref, ...rest) => { setTimeout(() => rest.find(x => typeof x === 'function')(snapshot(ref))); return () => {}; };
    const nothing = async () => {};
    export { nothing as setDoc, nothing as updateDoc, nothing as addDoc, nothing as deleteDoc };`,
};

async function openApp(page: Page) {
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const fake = url.searchParams.has('original') ? undefined : FAKES[url.pathname];
    if (!fake) return route.continue();
    url.searchParams.set('original', '');
    // A name declared here wins over the same name from the original.
    return route.fulfill({ contentType: 'text/javascript', body: `export * from ${JSON.stringify(url.pathname + url.search)};${fake}` });
  });
  await page.addInitScript(() => {
    localStorage.setItem('parqueen_age_18_confirmed_v1', '1');
    localStorage.setItem('locationAccessChoice', 'denied');
  });
  await page.goto('/');
}

test.use({ hasTouch: true });

for (const [open, title] of [['Log out', 'Log out of ParQueen?'], ['Delete account', 'Delete your account?']]) {
  test(`an update that becomes required while "${title}" is open leaves nothing else to tap, focus or read`, async ({ page }) => {
    await openApp(page);
    await page.getByRole('button', { name: 'Profile' }).click();
    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByRole('button', { name: new RegExp(`^${open}`) }).click();
    const action = page.getByRole('dialog', { name: title }).getByRole('button', { name: open });
    await expect(action).toBeVisible();
    const { x, y, width, height } = (await action.boundingBox())!;

    await page.evaluate(() => { (window as any).answers.forEach((give: (required: boolean) => void) => give(true)); });
    const screen = page.getByRole('alertdialog', { name: 'Update ParQueen' });
    await expect(screen).toBeFocused();

    // Accessibility: a screen reader finds the update screen and nothing else.
    expect(await page.locator('body').ariaSnapshot()).toBe([
      '- alertdialog "Update ParQueen":',
      '  - heading "Update ParQueen" [level=1]',
      '  - paragraph: This version is no longer supported. Install the latest ParQueen from where you got the app, then open it again.',
    ].join('\n'));
    // Keyboard: nothing to reach, and no way out.
    for (const key of ['Tab', 'Shift+Tab', 'Escape', 'Enter', 'Space']) {
      await page.keyboard.press(key);
      await expect(screen).toBeFocused();
    }
    // Touch: the button's old place belongs to the update screen, and no control is left anywhere.
    await page.touchscreen.tap(x + width / 2, y + height / 2);
    expect(await page.evaluate(([left, top]) => document.elementFromPoint(left, top)?.closest('[role="alertdialog"]')?.id !== undefined, [x + width / 2, y + height / 2])).toBe(true);
    await expect(page.locator('button, a[href], input, select, textarea, [tabindex="0"], [role="dialog"]')).toHaveCount(0);
    await expect(screen).toBeVisible();
    expect(await page.evaluate(() => (window as any).signedOut)).toBeUndefined();
  });
}
