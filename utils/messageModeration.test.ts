import { describe, expect, it } from 'vitest';
import corpus from '../functions/test-fixtures/messageModerationCorpus.json';
import { classifyMessage } from './messageModeration';

describe('client message moderation mirror (WP-53)', () => {
  it('agrees with the shared corpus', () => {
    expect(corpus.allowed.filter(text => classifyMessage(text) !== null)).toEqual([]);
    expect(corpus.abuse.filter(text => classifyMessage(text) !== 'abuse')).toEqual([]);
    expect(corpus.contact.filter(text => classifyMessage(text) !== 'contact')).toEqual([]);
  });
});
