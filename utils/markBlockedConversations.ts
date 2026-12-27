/**
 * Messages design (Treatment A, block): a conversation with someone the driver
 * blocked stays in their inbox, read-only. It is marked here so the view closes
 * it at once, before the server has stamped restrictedAt on it.
 */
export function markBlockedConversations<T extends { otherUser: { id: string } }>(
    conversations: T[],
    blockedUsers: readonly string[] | undefined,
): Array<T & { blockedByMe: boolean }> {
    const blocked = blockedUsers ?? [];
    return conversations.map(conv => ({ ...conv, blockedByMe: blocked.includes(conv.otherUser.id) }));
}
