import { describe, expect, it } from 'vitest';
import { markBlockedConversations } from './markBlockedConversations';

const chat = (id: string) => ({ id, otherUser: { id } });

// The approved Messages design (block: "this conversation stays in your inbox,
// read-only") replaces the earlier rule that hid it.
describe('markBlockedConversations', () => {
    it('BU-14: a blocked conversation stays listed, marked closed', () => {
        const list = [chat('partner'), chat('friend')];
        expect(markBlockedConversations(list, ['partner']).map(c => [c.id, c.blockedByMe]))
            .toEqual([['partner', true], ['friend', false]]);
    });

    it('BU-15: removing the partner UID removes the mark', () => {
        const list = [chat('partner'), chat('friend')];
        expect(markBlockedConversations(list, []).map(c => c.blockedByMe)).toEqual([false, false]);
        expect(markBlockedConversations(list, undefined).map(c => c.blockedByMe)).toEqual([false, false]);
    });
});
