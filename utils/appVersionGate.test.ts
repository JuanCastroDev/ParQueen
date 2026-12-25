import { beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../i18n/en';
import es from '../i18n/es';

const state = vi.hoisted(() => ({ native: true, platform: 'android', build: '3', data: undefined as any, fail: false, reads: [] as string[] }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => state.native, getPlatform: () => state.platform } }));
vi.mock('@capacitor/app', () => ({ App: { getInfo: async () => ({ build: state.build }) } }));
vi.mock('firebase/firestore', () => ({
    doc: (_db: unknown, ...path: string[]) => path.join('/'),
    getDoc: async (path: string) => {
        state.reads.push(path);
        if (state.fail) throw new Error('offline');
        return { data: () => state.data };
    },
}));

const { isBelowMinimum, isUpdateRequired } = await import('./appVersionGate');

describe('minimum supported version (what an old app shows, not a security check)', () => {
    beforeEach(() => Object.assign(state, { native: true, platform: 'android', build: '3', data: { minAndroidBuild: 4, minIosBuild: 20 }, fail: false, reads: [] }));

    it('asks only a build older than the minimum for its platform', async () => {
        expect(await isUpdateRequired()).toBe(true);
        state.build = '4';
        expect(await isUpdateRequired()).toBe(false);
        Object.assign(state, { platform: 'ios', build: '14' });
        expect(await isUpdateRequired()).toBe(true);
        expect(state.reads).toContain('appConfig/client');
    });

    it('never locks anyone out when it cannot tell', async () => {
        state.fail = true;
        expect(await isUpdateRequired()).toBe(false);
        Object.assign(state, { fail: false, data: undefined });
        expect(await isUpdateRequired()).toBe(false);
        for (const [build, minimum] of [['x', 4], [3, '4'], [3, 0], [3, 2.5]]) expect(isBelowMinimum(Number(build), minimum)).toBe(false);
    });

    it('never asks the web app', async () => {
        state.native = false;
        expect(await isUpdateRequired()).toBe(false);
        expect(state.reads).toEqual([]);
    });

    it('has its copy in both languages', () => {
        for (const key of ['update_required.title', 'update_required.body'] as const) {
            expect(en[key]).toBeTruthy();
            expect(es[key]).toBeTruthy();
        }
    });
});
