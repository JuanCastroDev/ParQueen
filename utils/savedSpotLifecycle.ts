import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { subscribeSavedSpotExpiry } from './savedSpot';

/** Capacitor `resume` listener for subscribeSavedSpotExpiry; a no-op on the web. */
export function addNativeResumeListener(listener: () => void): () => void {
  if (!Capacitor.isNativePlatform()) return () => {};
  let removed = false;
  let handle: { remove: () => Promise<void> } | undefined;
  void CapacitorApp.addListener('resume', listener)
    .then(h => { if (removed) void h.remove(); else handle = h; })
    .catch(() => { /* listener unavailable: visibilitychange still runs the check */ });
  return () => { removed = true; if (handle) void handle.remove(); };
}

/** Purges a stale saved spot now and on every return to the foreground (web and native). */
export function watchSavedSpotExpiry(onCheck?: (now: number) => void): () => void {
  return subscribeSavedSpotExpiry(onCheck, addNativeResumeListener);
}
