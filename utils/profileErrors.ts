import { parseCooldownDays } from './username';

/**
 * Words for a failed claimUsername / updateDisplayName, chosen by the callable's error code. The server's
 * English sentence is never shown.
 */
export function profileSaveError(error: unknown, field: 'username' | 'name'): { key: string; params?: { days: number } } {
  const { code, message, details } = (error ?? {}) as { code?: string; message?: string; details?: unknown };
  switch (code) {
    case 'functions/already-exists':
      return { key: 'edit_profile.username_taken' };
    case 'functions/failed-precondition': {
      const days = parseCooldownDays(typeof details === 'string' ? details : message ?? '');
      return days === null ? { key: 'edit_profile.save_failed' } : { key: 'name_entry.error_cooldown', params: { days } };
    }
    case 'functions/invalid-argument':
      return { key: field === 'name' ? 'edit_profile.name_rejected' : 'edit_profile.username_rejected' };
    case 'functions/resource-exhausted':
      return { key: 'edit_profile.rate_limited' };
    default:
      return { key: 'edit_profile.save_failed' };
  }
}

const COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * When the username may be changed again, or null when it may be changed now. Mirrors claimUsername:
 * a generated "user_" name has no waiting period.
 */
export function usernameLockedUntil(username: string, changedAtMs: number | null, now = Date.now()): number | null {
  if (!changedAtMs || !username || username.startsWith('user_')) return null;
  const until = changedAtMs + COOLDOWN_MS;
  return until > now ? until : null;
}
