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

    it('gives the push plugin the FCM token and still gives phone sign-in the APNs token', () => {
        expect(appDelegate).toContain('setAPNSToken(deviceToken, type: .unknown)');
        expect(appDelegate).toContain('Messaging.messaging().apnsToken = deviceToken');
        expect(appDelegate).toContain('name: .capacitorDidRegisterForRemoteNotifications, object: token');
        expect(appDelegate).toContain('name: .capacitorDidFailToRegisterForRemoteNotifications, object: error');
    });

    it('clears the icon badge when the app is opened', () => {
        expect(read('ios/App/App/SceneDelegate.swift')).toContain('setBadgeCount(0)');
    });
});
