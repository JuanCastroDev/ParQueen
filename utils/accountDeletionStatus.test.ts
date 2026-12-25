import { describe, expect, it } from 'vitest';
import {
  DeletionIncompleteError,
  assertDeletionComplete,
  checkDeletionOutcome,
  deletionStatusFromError,
  deletionStatusFromJob,
} from './accountDeletionStatus';

describe('account deletion status', () => {
  it("accepts today's answers and the new complete status", () => {
    for (const data of [{ success: true }, { alreadyCompleted: true }, { status: 'complete', stepsDone: ['chats'] }, null]) {
      expect(() => assertDeletionComplete(data)).not.toThrow();
    }
  });

  it('refuses to treat an unfinished deletion as done', () => {
    expect(() => assertDeletionComplete({ status: 'partial', stepsDone: ['chats'] })).toThrow(DeletionIncompleteError);
    expect(deletionStatusFromError(new DeletionIncompleteError('partial'))).toBe('partial');
    expect(deletionStatusFromError({ code: 'functions/internal', details: { status: 'not_started' } })).toBe('not_started');
    expect(deletionStatusFromError({ code: 'functions/internal' })).toBeNull();
  });

  it.each([
    [null, 'not_started'],
    [{ state: 'completed', steps: {} }, 'complete'],
    [{ state: 'failed', steps: {} }, 'not_started'],
    [{ state: 'failed', steps: { chats: 'done', avatar: 'error' } }, 'partial'],
    [{ state: 'running', steps: { chats: 'done' } }, 'unknown'],
    [{ status: 'complete', stepsDone: [] }, 'complete'],
    [{ status: 'partial', state: 'failed', stepsDone: ['chats'] }, 'partial'],
  ])('reads the job record %j as %s', (job, outcome) => {
    expect(deletionStatusFromJob(job)).toBe(outcome);
  });

  it('checks the account first: a missing account means the deletion finished', async () => {
    const gone = Object.assign(new Error(), { code: 'auth/user-token-expired' });
    await expect(checkDeletionOutcome({ reloadAccount: () => Promise.reject(gone), readJob: async () => null })).resolves.toBe('complete');
  });

  it('never guesses when it cannot reach the server', async () => {
    const offline = Object.assign(new Error(), { code: 'auth/network-request-failed' });
    await expect(checkDeletionOutcome({ reloadAccount: () => Promise.reject(offline), readJob: async () => null })).resolves.toBe('unknown');
    await expect(checkDeletionOutcome({ reloadAccount: async () => {}, readJob: () => Promise.reject(new Error('offline')) })).resolves.toBe('unknown');
  });
});
