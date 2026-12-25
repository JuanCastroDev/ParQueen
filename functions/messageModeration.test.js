'use strict';

const fs = require('fs');
const path = require('path');
const { classifyMessage } = require('./messageModeration');
const { moderateMessageServer, checkBannedWords } = require('./moderation');
const corpus = require('./test-fixtures/messageModerationCorpus.json');

const misses = (texts, expected) => texts.filter(text => classifyMessage(text) !== expected);

describe('message moderation corpus (WP-53)', () => {
  it('lets ordinary parking messages through, in English and Spanish', () => {
    expect(misses(corpus.allowed, null)).toEqual([]);
  });

  it('still refuses insults, slurs, threats and sexual content, also when disguised', () => {
    expect(misses(corpus.abuse, 'abuse')).toEqual([]);
  });

  it('still refuses phone numbers, emails, links and moving to another app', () => {
    expect(misses(corpus.contact, 'contact')).toEqual([]);
  });

  it('sendMessage keeps its stored reasons', () => {
    expect(moderateMessageServer('On my way')).toEqual({ allowed: true, reason: null });
    expect(moderateMessageServer('fuck you')).toEqual({ allowed: false, reason: 'inappropriate_content' });
    expect(moderateMessageServer('212-555-0199')).toEqual({ allowed: false, reason: 'contact_info' });
  });

  it('usernames keep the stricter compact match', () => {
    expect(checkBannedWords('this_hit')).toBe(true);
    expect(checkBannedWords('f_u_c_k_99')).toBe(true);
  });

  it('stays fast on a long hostile message', () => {
    const started = Date.now();
    for (const unit of ['a.', '1 ', 'one ', 'aaaa-', 'x@', '((((', 'f u c ']) classifyMessage(unit.repeat(1000).slice(0, 1000));
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('the client mirror holds the same word lists and patterns', () => {
    const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8').replace(/\r\n/g, '\n');
    const lists = source => source.slice(source.indexOf('// Refused wherever'), source.indexOf('const LEET')) + source.slice(source.indexOf('const NUMBER_WORDS'), source.indexOf('function hasContactDetails'));
    expect(lists(read('../utils/messageModeration.ts'))).toBe(lists(read('messageModeration.js')));
  });
});
