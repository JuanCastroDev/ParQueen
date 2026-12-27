import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(path.resolve(__dirname, '..', file), 'utf8');

/** Source wiring only. Delivery needs an APNs key in Firebase and a real iPhone. */
describe('iOS push wiring', () => {
    const appDelegate = read('ios/App/App/AppDelegate.swift');

    it('links Firebase Messaging into the app target', () => {
        const project = read('ios/App/App.xcodeproj/project.pbxproj');
        expect(project).toContain('FirebaseMessaging in Frameworks */,');
        expect(project).toContain('productName = FirebaseMessaging;');
    });

    it('defines every object in the project file exactly once', () => {
        // A reused ID makes Xcode unable to open the project.
        const ids = [...read('ios/App/App.xcodeproj/project.pbxproj').matchAll(/^\t\t([0-9A-F]{24}) \/\* .*? \*\/ = \{/gm)].map(match => match[1]);
        expect(ids.length).toBeGreaterThan(30);
        expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
    });

    it('gives the push plugin the FCM token and still gives phone sign-in the APNs token', () => {
        expect(appDelegate).toContain('setAPNSToken(deviceToken, type: .unknown)');
        expect(appDelegate).toContain('Messaging.messaging().apnsToken = deviceToken');
        expect(appDelegate).toContain('name: .capacitorDidRegisterForRemoteNotifications, object: token');
        expect(appDelegate).toContain('name: .capacitorDidFailToRegisterForRemoteNotifications, object: error');
    });

    // Capacitor's unregister() keeps the Firebase token on iPhone (it deletes it on Android).
    it('lets the app delete the Firebase token when another account takes over the phone', () => {
        const plugin = read('ios/App/App/DeviceSettingsPlugin.swift');
        expect(plugin).toContain('CAPPluginMethod(name: "resetPushToken"');
        expect(plugin).toContain('Messaging.messaging().deleteToken');
        expect(read('utils/nativeBridge.ts')).toContain('DeviceSettings.resetPushToken()');
        expect(read('utils/notificationRegistration.ts')).toContain('discardToken: resetNativePushToken');
    });

    it('clears the icon badge when the app is opened', () => {
        expect(read('ios/App/App/SceneDelegate.swift')).toContain('setBadgeCount(0)');
    });
});
