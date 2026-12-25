/**
 * LOCAL STUB. The scanner stream owns this file and its native implementation; take that version when merging.
 * Every function resolves to null where the phone cannot answer, which callers must show as "unknown".
 */
export type BridgePermission = 'granted' | 'prompt' | 'denied' | 'blocked';
export interface BridgeAppInfo { version: string; build?: string }

export async function openAppSettings(): Promise<boolean | null> { return null; }
export async function getNotificationPermission(): Promise<BridgePermission | null> { return null; }
export async function getLocationPermission(): Promise<BridgePermission | null> { return null; }
export async function getAppInfo(): Promise<BridgeAppInfo | null> { return null; }
