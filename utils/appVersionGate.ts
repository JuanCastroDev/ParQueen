/**
 * Is this installed app older than the oldest build still supported?
 *
 * appConfig/client holds minAndroidBuild and minIosBuild; while it is missing,
 * nothing is asked of anyone. This only chooses what an honest old app shows. It
 * protects nothing: firestore.rules and the functions decide what any client may
 * do. The web app updates on reload, so it is never asked.
 */
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebase';

const positive = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

export const isBelowMinimum = (build: unknown, minimum: unknown): boolean =>
    positive(build) && positive(minimum) && build < minimum;

/** False whenever it cannot tell: a failed read must never lock a driver out. */
export async function isUpdateRequired(): Promise<boolean> {
    if (!Capacitor.isNativePlatform() || !db) return false;
    try {
        const [info, config] = await Promise.all([App.getInfo(), getDoc(doc(db, 'appConfig', 'client'))]);
        const minimum = config.data()?.[Capacitor.getPlatform() === 'ios' ? 'minIosBuild' : 'minAndroidBuild'];
        return isBelowMinimum(Number(info.build), minimum);
    } catch {
        return false;
    }
}
