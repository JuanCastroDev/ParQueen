'use strict';

const { deletionStatus } = require('./deletionStatus');

describe('deletionStatus', () => {
  it.each([
    ['no job', null, 'not_started', []],
    ['accepted, nothing removed', { state: 'running', steps: {} }, 'not_started', []],
    ['first step failed', { state: 'failed', steps: { userLocations: 'error' } }, 'not_started', []],
    ['stopped part way', { state: 'failed', steps: { userLocations: 'done', chats: 'error' } }, 'partial', ['userLocations']],
    ['finished', { state: 'completed', steps: { userDoc: 'done', authUser: 'done' } }, 'complete', ['authUser', 'userDoc']],
  ])('%s', (_label, job, status, stepsDone) => {
    expect(deletionStatus(job)).toEqual({ status, stepsDone });
  });
});
