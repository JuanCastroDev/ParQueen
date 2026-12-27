import { describe, expect, it } from 'vitest';
import { profileSaveError, usernameLockedUntil } from './profileErrors';

const DAY = 24 * 60 * 60 * 1000;

describe('profileSaveError', () => {
  it('chooses words by the error code, never the server sentence', () => {
    expect(profileSaveError({ code: 'functions/already-exists' }, 'username').key).toBe('edit_profile.username_taken');
    expect(profileSaveError({ code: 'functions/invalid-argument', message: 'x' }, 'name').key).toBe('edit_profile.name_rejected');
    expect(profileSaveError({ code: 'functions/invalid-argument' }, 'username').key).toBe('edit_profile.username_rejected');
    expect(profileSaveError({ code: 'functions/failed-precondition', message: 'You can change your username again in 27 days.' }, 'username'))
      .toEqual({ key: 'name_entry.error_cooldown', params: { days: 27 } });
    expect(profileSaveError({ code: 'functions/resource-exhausted' }, 'name').key).toBe('edit_profile.rate_limited');
    expect(profileSaveError(new Error('boom'), 'name').key).toBe('edit_profile.save_failed');
  });
});

describe('usernameLockedUntil', () => {
  const now = Date.UTC(2027, 0, 31);
  it('locks for 30 days after a chosen name, like the server', () => {
    expect(usernameLockedUntil('dana', now - 5 * DAY, now)).toBe(now + 25 * DAY);
    expect(usernameLockedUntil('dana', now - 31 * DAY, now)).toBeNull();
  });
  it('never locks a generated or never-changed name', () => {
    expect(usernameLockedUntil('user_abc', now - DAY, now)).toBeNull();
    expect(usernameLockedUntil('dana', null, now)).toBeNull();
  });
});
