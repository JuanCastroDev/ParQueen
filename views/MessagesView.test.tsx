import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// This vitest environment (environment: 'node') has no DOM/window/localStorage
// globals at all — i18n's resolveInitialLang() reads localStorage at import time.
vi.hoisted(() => {
    const store = new Map<string, string>();
    (globalThis as any).localStorage = {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => { store.set(k, String(v)); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => { store.clear(); },
    };
});

vi.mock('../firebase', () => ({ db: {} }));
// WP-01 / Messages D-04: MessagesView must never reach the AI service module.
// Any access to it from this view fails the test outright.
const { geminiServiceAccess } = vi.hoisted(() => ({ geminiServiceAccess: [] as string[] }));
vi.mock('../services/geminiService', () => new Proxy({}, {
    get: (_target, prop) => {
        if (typeof prop === 'string' && prop !== 'then' && prop !== '__esModule') geminiServiceAccess.push(prop);
        return undefined;
    },
}));
vi.mock('../utils/messageModeration', () => ({ classifyMessage: () => null }));
interface CallableCall { name: string; payload: any }
let callableCalls: CallableCall[] = [];
// When null, every callable invocation resolves immediately with a generic
// success shape. Set to a function for a specific test to control
// resolution/rejection/pending timing (e.g. proving double-click safety, or
// error-path UX).
let callableImpl: ((name: string, payload: any) => Promise<any>) | null = null;

vi.mock('firebase/functions', () => ({
    getFunctions: () => ({}),
    httpsCallable: (_functions: any, name: string) => async (payload: any) => {
        callableCalls.push({ name, payload });
        if (callableImpl) return callableImpl(name, payload);
        return { data: { success: true } };
    },
}));
vi.mock('firebase/app', () => ({ getApp: () => ({}) }));

interface UserDocCall {
    uid: string;
    resolve: (exists: boolean, data?: any) => void;
    reject: (err: unknown) => void;
}
let userDocCalls: UserDocCall[] = [];
let userDocCollections: string[] = [];
let chatGetDocCalls: string[][] = [];
let chatsOnNext: ((snap: any) => void) | null = null;
let chatsUnsubCount = 0;

let chatsOnError: ((err: unknown) => void) | null = null;
interface MessagesSnapshotCall {
    constraints: any[];
    onNext: (snap: any) => void;
    onError?: (err: unknown) => void;
}
// getDocFromServer answers: whether the server holds a message / which blocks it lists.
let serverDoc: (path: string[]) => Promise<any> = async () => ({ exists: () => false, data: () => undefined });
let messagesSnapshotCalls: MessagesSnapshotCall[] = [];
let messagesUnsubCount = 0;

interface OlderPageCall {
    constraints: any[];
    resolve: (docs: any[]) => void;
    reject: (err: unknown) => void;
}
let olderPageCalls: OlderPageCall[] = [];
// When null, every older-page getDocs call auto-resolves immediately with
// this doc array (default: empty). Set to null to take manual control.
let olderPageAutoDocs: any[] | null = [];

interface ChatSetDocCall {
    path: string[];
    data: any;
    resolve: () => void;
    reject: (err: unknown) => void;
}
let chatSetDocCalls: ChatSetDocCall[] = [];
let chatSetDocAuto: 'succeed' | 'permission-denied' | 'pending' = 'succeed';
// 'missing' matches Rules for a parent that was not created (including a
// mutual-block denial). 'exists' is an already-created shell.
let chatGetDocAuto: 'missing' | 'exists' | 'squatted' = 'missing';

// The Ping a conversation was opened from (spots/{id}), read only to pick the
// approved local quick replies.
interface SpotSnapshotCall {
    path: string[];
    options: any;
    onNext: (snap: any) => void;
    onError?: (err: unknown) => void;
    unsubscribed: boolean;
}
let spotSnapshotCalls: SpotSnapshotCall[] = [];

vi.mock('firebase/firestore', () => ({
    collection: (_db: any, ...path: string[]) => ({ __col: path }),
    doc: (_db: any, ...path: string[]) => ({ __doc: path }),
    query: (base: any, ...constraints: any[]) => ({ ...base, __constraints: constraints }),
    where: (field: string, op: string, value: any) => ({ __kind: 'where', field, op, value }),
    orderBy: (field: string, dir?: string) => ({ __kind: 'orderBy', field, dir }),
    limit: (n: number) => ({ __kind: 'limit', n }),
    startAfter: (cursor: any) => ({ __kind: 'startAfter', cursor }),
    onSnapshot: (q: any, ...args: any[]) => {
        if (Array.isArray(q.__doc) && q.__doc[0] === 'spots') {
            const [options, onNext, onError] = typeof args[0] === 'function' ? [undefined, args[0], args[1]] : args;
            const call: SpotSnapshotCall = { path: q.__doc, options, onNext, onError, unsubscribed: false };
            spotSnapshotCalls.push(call);
            return () => { call.unsubscribed = true; };
        }
        // The view asks for metadata changes: (query, options, next, error).
        const [onNext, onError] = typeof args[0] === 'function' ? args : args.slice(1);
        if (Array.isArray(q.__col) && q.__col.length === 1 && q.__col[0] === 'chats') {
            chatsOnNext = onNext;
            chatsOnError = onError;
            return () => { chatsUnsubCount++; };
        }
        if (Array.isArray(q.__col) && q.__col.length === 3 && q.__col[0] === 'chats' && q.__col[2] === 'messages') {
            messagesSnapshotCalls.push({ constraints: q.__constraints, onNext, onError });
            return () => { messagesUnsubCount++; };
        }
        onNext({ docs: [] });
        return () => {};
    },
    getDoc: (ref: any) => new Promise((resolve, reject) => {
        const path: string[] = ref.__doc;
        if (path[0] === 'chats') {
            // A missing parent (or any non-participant read) is
            // permission-denied. initChat probes only after a create
            // collision, to tell "already exists" from a real denial.
            chatGetDocCalls.push(path);
            if (chatGetDocAuto === 'exists' || chatGetDocAuto === 'squatted') {
                // 'squatted' models X-1: a readable shell at the canonical
                // ID whose stored participants are not this pair.
                const participants = chatGetDocAuto === 'squatted' ? ['mallory', 'me'] : ['me', 'alice'];
                resolve({ exists: () => true, data: () => ({ participants }) });
                return;
            }
            reject(Object.assign(new Error('Missing or insufficient permissions'), { code: 'permission-denied' }));
            return;
        }
        const uid = path[1];
        userDocCollections.push(path[0]);
        userDocCalls.push({
            uid,
            resolve: (exists: boolean, data?: any) => resolve({ exists: () => exists, data: () => data }),
            reject,
        });
    }),
    getDocs: (q: any) => new Promise((resolve, reject) => {
        const call: OlderPageCall = {
            constraints: q.__constraints,
            resolve: (docs: any[]) => resolve({ docs }),
            reject,
        };
        olderPageCalls.push(call);
        if (olderPageAutoDocs !== null) call.resolve(olderPageAutoDocs);
    }),
    addDoc: async () => ({ id: 'x' }),
    setDoc: (ref: any, data: any) => new Promise<void>((resolve, reject) => {
        const call: ChatSetDocCall = {
            path: ref.__doc,
            data,
            resolve,
            reject,
        };
        chatSetDocCalls.push(call);
        if (chatSetDocAuto === 'succeed') resolve();
        else if (chatSetDocAuto === 'permission-denied') {
            reject(Object.assign(new Error('Missing or insufficient permissions'), { code: 'permission-denied' }));
        }
        // 'pending' — the test resolves/rejects explicitly.
    }),
    writeBatch: () => ({ delete: () => {}, commit: async () => {} }),
    getDocFromServer: (ref: any) => serverDoc(ref.__doc),
    arrayUnion: (...values: unknown[]) => ({ __arrayUnion: values }),
    updateDoc: async () => {},
    serverTimestamp: () => ({ __serverTimestamp: true }),
}));

const { reportCriticalActionFailure } = vi.hoisted(() => ({ reportCriticalActionFailure: vi.fn() }));
vi.mock('../utils/errorReporting', () => ({ reportCriticalActionFailure }));

import { MessagesView, formatThreadTime, formatDayLabel, groupThread } from './MessagesView';
import { t, setLang } from '../i18n';

const T0 = Date.parse('2026-08-27T12:00:00.000Z');

function tsAt(ms: number) {
    return { toDate: () => new Date(ms) };
}

function chatDoc(id: string, participants: string[], opts: {
    lastMessage?: string; lastMessageTimestampMs?: number; relatedSpotTitle?: string; lastSenderId?: string;
    kind?: 'ping';
} = {}) {
    return {
        id,
        data: () => ({
            participants,
            lastMessage: opts.lastMessage ?? 'hey',
            lastMessageTimestamp: tsAt(opts.lastMessageTimestampMs ?? T0),
            relatedSpotTitle: opts.relatedSpotTitle ?? '',
            lastSenderId: opts.lastSenderId ?? 'other',
            ...(opts.kind ? { kind: opts.kind, pingId: `ping-of-${id}` } : {}),
        }),
    };
}

// Shared mock for every ref in the tree — messagesEndRef only ever calls
// scrollIntoView() on it, messagesContainerRef only ever reads/writes
// scrollTop/scrollHeight on it. Using one object for both is safe because
// the two operations never interact.
let scrollMock: { scrollIntoView: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn>; scrollTop: number; scrollHeight: number };
function resetScrollMock() {
    scrollMock = { scrollIntoView: vi.fn(), focus: vi.fn(), scrollTop: 0, scrollHeight: 0 };
}
function createNodeMock() {
    return scrollMock;
}

async function renderMessages(props: Partial<React.ComponentProps<typeof MessagesView>> = {}) {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
        renderer = TestRenderer.create(React.createElement(MessagesView, {
            user: { id: 'me', blockedUsers: [] },
            activeChatContext: null,
            onBack: () => {},
            ...props,
        }), { createNodeMock });
    });
    return renderer!;
}

function emitChats(docs: any[]) {
    act(() => { chatsOnNext!({ docs }); });
}

function messageDoc(id: string, opts: { senderId: string; text: string; ms: number }) {
    return {
        id,
        data: () => ({ senderId: opts.senderId, text: opts.text, timestamp: tsAt(opts.ms) }),
    };
}

/** Emits a messages-listener snapshot with explicit docChanges — docsNewestFirst
 * represents the full current result set (only read by the component on the
 * very first snapshot, to capture the historical pagination cursor). */
function emitMessages(callIndex: number, docsNewestFirst: any[], changes: Array<{ type: 'added' | 'modified' | 'removed'; doc: any }>) {
    const call = messagesSnapshotCalls[callIndex];
    act(() => { call.onNext({ docs: docsNewestFirst, docChanges: () => changes }); });
}

describe('MessagesView — mobile primary navigation boundary', () => {
    it('shows the four-tab navigation in the inbox and hides it inside a conversation', async () => {
        const renderer = await renderMessages({ setView: vi.fn(), unreadMessagesCount: 2, pendingUpdatesCount: 3 });
        const nav = renderer.root.findByProps({ 'aria-label': 'Primary navigation' });
        expect(nav.findByProps({ 'aria-label': 'Messages, 2 unread' }).props['aria-current']).toBe('page');
        expect(nav.findByProps({ 'aria-label': 'Nearby Activity, 3 new' })).toBeDefined();

        emitChats([chatDoc('chat-a', ['me', 'other'])]);
        await act(async () => { await Promise.resolve(); });
        const conversation = renderer.root.findAllByType('button')
            .find(button => button.props.className?.includes('text-left'));
        expect(conversation).toBeDefined();
        act(() => conversation!.props.onClick());

        expect(renderer.root.findAllByProps({ 'aria-label': 'Primary navigation' })).toHaveLength(0);
        expect(renderer.root.findAll(node => typeof node.props.className === 'string' && node.props.className.includes('mobile-safe-top'))).toHaveLength(1);
        act(() => renderer.unmount());
    });
});

function added(docs: any[]) { return docs.map(doc => ({ type: 'added' as const, doc })); }

function messageBubbleTexts(renderer: TestRenderer.ReactTestRenderer): string[] {
    return renderer.root.findAll(
        n => n.type === 'p' && n.props.className === 'pq-bubble-text',
    ).map(n => String(n.props.children));
}

function loadEarlierButton(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root.findAll(n => n.type === 'button' && n.props['aria-label'] === 'Load earlier messages')[0];
}
function loadEarlierVisible(renderer: TestRenderer.ReactTestRenderer): boolean {
    return loadEarlierButton(renderer) !== undefined;
}
function clickLoadEarlier(renderer: TestRenderer.ReactTestRenderer) {
    act(() => { loadEarlierButton(renderer).props.onClick(); });
}

function conversationNames(renderer: TestRenderer.ReactTestRenderer): string[] {
    return renderer.root.findAll(
        n => n.type === 'span' && typeof n.props.className === 'string' && n.props.className.includes('pq-thread-name'),
    ).map(n => String(n.props.children));
}

async function flush(ticks = 8) {
    for (let i = 0; i < ticks; i++) await Promise.resolve();
}

function clickButtonWithText(renderer: TestRenderer.ReactTestRenderer, text: string) {
    const btn = renderer.root.findAll(n => n.type === 'button' && n.props.children === text)[0];
    act(() => { btn.props.onClick(); });
}

function clickButtonWithAriaLabel(renderer: TestRenderer.ReactTestRenderer, label: string) {
    const btn = renderer.root.findAll(n => n.type === 'button' && n.props['aria-label'] === label)[0];
    act(() => { btn.props.onClick(); });
}

function conversationRowButtons(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root.findAll(
        n => n.type === 'button' && n.props['data-thread'] !== undefined,
    );
}
function openFirstConversation(renderer: TestRenderer.ReactTestRenderer) {
    act(() => { conversationRowButtons(renderer)[0].props.onClick(); });
}
function openConversationAt(renderer: TestRenderer.ReactTestRenderer, index: number) {
    act(() => { conversationRowButtons(renderer)[index].props.onClick(); });
}
function goBackToInbox(renderer: TestRenderer.ReactTestRenderer) {
    const btn = renderer.root.findAll(n => n.type === 'button' && n.props['aria-label'] === 'Back to inbox')[0];
    act(() => { btn.props.onClick(); });
}

function sendStates(renderer: TestRenderer.ReactTestRenderer): string[] {
    return renderer.root.findAll(n => n.type === 'div' && n.props['data-send-state'] !== undefined)
        .map(n => n.props['data-send-state']);
}
// Buttons under an unsent or unconfirmed message: an icon followed by the label.
function clickSendAction(renderer: TestRenderer.ReactTestRenderer, key: string) {
    const btn = renderer.root.findAll(n => n.type === 'button' && n.props.className === 'pq-send-action'
        && [n.props.children].flat().includes(t(key)))[0];
    btn.props.onClick();
}

function openDeleteConfirm(renderer: TestRenderer.ReactTestRenderer) {
    clickButtonWithAriaLabel(renderer, 'More options');
    clickButtonWithText(renderer, 'Delete Chat');
}

function isInConversationDetail(renderer: TestRenderer.ReactTestRenderer): boolean {
    return renderer.root.findAll(n => n.type === 'button' && n.props['aria-label'] === 'More options').length > 0;
}

function deleteConfirmDialogVisible(renderer: TestRenderer.ReactTestRenderer): boolean {
    return renderer.root.findAll(n => n.type === 'button' && n.props.children === 'Delete').length > 0;
}

function getMessageInput(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root.findByProps({ placeholder: t('messages.type_placeholder') });
}
function getSendButton(renderer: TestRenderer.ReactTestRenderer) {
    return getMessageInput(renderer).parent!.findByType('button');
}
const scopedReadKey = (userId: string, chatId: string) =>
    `lastReadChat_${JSON.stringify([userId, chatId])}`;
function typeDraft(renderer: TestRenderer.ReactTestRenderer, text: string) {
    act(() => { getMessageInput(renderer).props.onChange({ target: { value: text } }); });
}
async function typeAndSend(renderer: TestRenderer.ReactTestRenderer, text: string) {
    typeDraft(renderer, text);
    await act(async () => {
        getSendButton(renderer).props.onClick();
        await flush();
    });
}

describe('MessagesView — chat draft isolation and async send safety', () => {
    beforeEach(() => {
        localStorage.clear();
        userDocCalls = [];
        chatsOnNext = null;
        chatsUnsubCount = 0;
        callableCalls = [];
        callableImpl = null;
        messagesSnapshotCalls = [];
        messagesUnsubCount = 0;
        olderPageCalls = [];
        olderPageAutoDocs = [];
        reportCriticalActionFailure.mockClear();
        resetScrollMock();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    async function renderTwoConversations() {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('chat-a', ['me', 'alice'], { lastMessageTimestampMs: T0 + 1000 }),
            chatDoc('chat-b', ['me', 'bob'], { lastMessageTimestampMs: T0 }),
        ]);
        await act(async () => { await flush(); });
        return renderer;
    }

    it('keeps drafts isolated per conversation and restores them only in their original thread', async () => {
        const renderer = await renderTwoConversations();
        openConversationAt(renderer, 0);
        typeDraft(renderer, 'draft for A');

        goBackToInbox(renderer);
        openConversationAt(renderer, 1);
        expect(getMessageInput(renderer).props.value).toBe('');
        typeDraft(renderer, 'draft for B');

        goBackToInbox(renderer);
        openConversationAt(renderer, 0);
        expect(getMessageInput(renderer).props.value).toBe('draft for A');
        goBackToInbox(renderer);
        openConversationAt(renderer, 1);
        expect(getMessageInput(renderer).props.value).toBe('draft for B');
        act(() => renderer.unmount());
    });

    it('discards every prior-account draft when the authenticated identity changes', async () => {
        const renderer = await renderTwoConversations();
        openConversationAt(renderer, 0);
        typeDraft(renderer, 'private draft from account A');

        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'other-account', blockedUsers: [] },
                activeChatContext: null,
                onBack: () => {},
            }));
            await flush();
        });
        emitChats([chatDoc('other_charlie', ['other-account', 'charlie'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        expect(getMessageInput(renderer).props.value).toBe('');

        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'me', blockedUsers: [] },
                activeChatContext: null,
                onBack: () => {},
            }));
            await flush();
        });
        emitChats([chatDoc('chat-a', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        expect(getMessageInput(renderer).props.value).toBe('');
        act(() => renderer.unmount());
    });

    it('clears a successful send only when the submitted draft is still current', async () => {
        let resolveSend!: () => void;
        callableImpl = () => new Promise(resolve => { resolveSend = () => resolve({ data: { success: true } }); });
        const renderer = await renderTwoConversations();
        openConversationAt(renderer, 0);
        typeDraft(renderer, 'submitted text');
        act(() => { getSendButton(renderer).props.onClick(); });
        typeDraft(renderer, 'newer text');

        await act(async () => { resolveSend(); await flush(); });
        expect(getMessageInput(renderer).props.value).toBe('newer text');
        act(() => renderer.unmount());
    });

    it('allows independent conversation sends and ignores out-of-order stale completions', async () => {
        const pending = new Map<string, { resolve: () => void }>();
        callableImpl = (_name, payload) => new Promise(resolve => {
            pending.set(payload.chatId, { resolve: () => resolve({ data: { success: true } }) });
        });
        const renderer = await renderTwoConversations();

        openConversationAt(renderer, 0);
        typeDraft(renderer, 'send A');
        act(() => { getSendButton(renderer).props.onClick(); });
        goBackToInbox(renderer);
        openConversationAt(renderer, 1);
        typeDraft(renderer, 'send B');
        act(() => { getSendButton(renderer).props.onClick(); });
        expect(callableCalls.map(call => call.payload.chatId)).toEqual(['chat-a', 'chat-b']);

        typeDraft(renderer, 'newer B draft');
        await act(async () => { pending.get('chat-a')!.resolve(); await flush(); });
        expect(getMessageInput(renderer).props.value).toBe('newer B draft');
        await act(async () => { pending.get('chat-b')!.resolve(); await flush(); });
        expect(getMessageInput(renderer).props.value).toBe('newer B draft');

        goBackToInbox(renderer);
        openConversationAt(renderer, 0);
        expect(getMessageInput(renderer).props.value).toBe('');
        act(() => renderer.unmount());
    });

    it('retains retryable text after a failed send and hides stale failure feedback after switching threads', async () => {
        let rejectSend!: (error: unknown) => void;
        callableImpl = () => new Promise((_resolve, reject) => { rejectSend = reject; });
        const renderer = await renderTwoConversations();
        openConversationAt(renderer, 0);
        typeDraft(renderer, 'retry me');
        act(() => { getSendButton(renderer).props.onClick(); });

        goBackToInbox(renderer);
        openConversationAt(renderer, 1);
        typeDraft(renderer, 'draft B');
        await act(async () => {
            rejectSend(Object.assign(new Error('slow down'), { code: 'functions/resource-exhausted' }));
            await flush();
        });
        expect(getMessageInput(renderer).props.value).toBe('draft B');
        expect(renderer.root.findAll(n => n.props.role === 'alert')).toHaveLength(0);

        goBackToInbox(renderer);
        openConversationAt(renderer, 0);
        expect(getMessageInput(renderer).props.value).toBe('retry me');
        act(() => renderer.unmount());
    });

    it('uses the same active conversation for Enter and Send, and an incoming message adds no AI reply', async () => {
        const renderer = await renderTwoConversations();
        openConversationAt(renderer, 1);

        typeDraft(renderer, 'from Enter');
        await act(async () => {
            getMessageInput(renderer).props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false } });
            await flush();
        });
        typeDraft(renderer, 'from button');
        await act(async () => { getSendButton(renderer).props.onClick(); await flush(); });

        const incoming = messageDoc('incoming-b', { senderId: 'bob', text: 'Question?', ms: T0 + 2000 });
        emitMessages(0, [incoming], added([incoming]));
        await act(async () => { await flush(); });

        expect(callableCalls.filter(call => call.name === 'sendMessage').map(call => call.payload)).toEqual([
            expect.objectContaining({ chatId: 'chat-b', text: 'from Enter' }),
            expect.objectContaining({ chatId: 'chat-b', text: 'from button' }),
        ]);
        expect(callableCalls.map(call => call.name)).toEqual(['sendMessage', 'sendMessage']);
        act(() => renderer.unmount());
    });

    it('blocks a synchronous double activation while the first send is pending', async () => {
        let resolveSend!: () => void;
        callableImpl = () => new Promise(resolve => { resolveSend = () => resolve({ data: { success: true } }); });
        const renderer = await renderTwoConversations();
        openConversationAt(renderer, 0);
        typeDraft(renderer, 'once only');
        const send = getSendButton(renderer);

        act(() => {
            send.props.onClick();
            send.props.onClick();
        });
        expect(callableCalls.filter(call => call.name === 'sendMessage')).toHaveLength(1);
        await act(async () => { resolveSend(); await flush(); });
        expect(getMessageInput(renderer).props.value).toBe('');
        act(() => renderer.unmount());
    });

    it.each(['resolve', 'reject'] as const)(
        'keeps a newer same-key send pending when a stale request %ss after an account round trip',
        async staleCompletion => {
            const pending: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
            callableImpl = () => new Promise((resolve, reject) => {
                pending.push({
                    resolve: () => resolve({ data: { success: true } }),
                    reject,
                });
            });
            const renderer = await renderMessages();
            emitChats([chatDoc('chat-x', ['me', 'alice'])]);
            await act(async () => { await flush(); });
            openFirstConversation(renderer);
            typeDraft(renderer, 'send one');
            act(() => { getSendButton(renderer).props.onClick(); });

            await act(async () => {
                renderer.update(React.createElement(MessagesView, {
                    user: { id: 'account-b', blockedUsers: [] },
                    activeChatContext: null,
                    onBack: () => {},
                }));
                await flush();
            });
            emitChats([chatDoc('chat-b', ['account-b', 'bob'])]);
            await act(async () => { await flush(); });

            await act(async () => {
                renderer.update(React.createElement(MessagesView, {
                    user: { id: 'me', blockedUsers: [] },
                    activeChatContext: null,
                    onBack: () => {},
                }));
                await flush();
            });
            emitChats([chatDoc('chat-x', ['me', 'alice'])]);
            await act(async () => { await flush(); });
            openFirstConversation(renderer);
            typeDraft(renderer, 'send two');
            act(() => { getSendButton(renderer).props.onClick(); });
            expect(callableCalls.filter(call => call.name === 'sendMessage')).toHaveLength(2);
            expect(getSendButton(renderer).props.disabled).toBe(true);

            await act(async () => {
                if (staleCompletion === 'resolve') pending[0].resolve();
                else pending[0].reject(Object.assign(new Error('stale failure'), { code: 'functions/internal' }));
                await flush();
            });
            expect(getSendButton(renderer).props.disabled).toBe(true);
            act(() => { getSendButton(renderer).props.onClick(); });
            expect(callableCalls.filter(call => call.name === 'sendMessage')).toHaveLength(2);

            typeDraft(renderer, 'newer text while send two is pending');
            expect(getSendButton(renderer).props.disabled).toBe(true);
            await act(async () => { pending[1].resolve(); await flush(); });
            expect(getSendButton(renderer).props.disabled).toBe(false);
            act(() => renderer.unmount());
        },
    );

    it('keeps inbox read state isolated when two accounts encounter the same chat id', async () => {
        localStorage.setItem(scopedReadKey('me', 'chat-x'), String(T0 + 1));
        localStorage.setItem('lastReadChat_chat-x', String(T0 + 1));
        const renderer = await renderMessages();
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        expect(conversationRowButtons(renderer)[0].props.className).not.toContain('pq-thread--unread');

        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'account-b', blockedUsers: [] },
                activeChatContext: null,
                onBack: () => {},
            }));
            await flush();
        });
        emitChats([chatDoc('chat-x', ['account-b', 'alice'])]);
        await act(async () => { await flush(); });
        expect(conversationRowButtons(renderer)[0].props.className).toContain('pq-thread--unread');
        openFirstConversation(renderer);
        expect(localStorage.getItem(scopedReadKey('account-b', 'chat-x'))).not.toBeNull();

        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'me', blockedUsers: [] },
                activeChatContext: null,
                onBack: () => {},
            }));
            await flush();
        });
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        expect(conversationRowButtons(renderer)[0].props.className).not.toContain('pq-thread--unread');
        act(() => renderer.unmount());
    });

    it('ignores stale failure feedback after an account-session round trip', async () => {
        const pending: Array<{ reject: (error: unknown) => void }> = [];
        callableImpl = () => new Promise((_resolve, reject) => { pending.push({ reject }); });
        const renderer = await renderMessages();
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        typeDraft(renderer, 'old request');
        act(() => { getSendButton(renderer).props.onClick(); });

        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'account-b', blockedUsers: [] }, activeChatContext: null, onBack: () => {},
            }));
            await flush();
        });
        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'me', blockedUsers: [] }, activeChatContext: null, onBack: () => {},
            }));
            await flush();
        });
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        typeDraft(renderer, 'current request');
        act(() => { getSendButton(renderer).props.onClick(); });
        await act(async () => {
            pending[1].reject(Object.assign(new Error('current rate limit'), { code: 'functions/resource-exhausted' }));
            await flush();
        });
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.rate_limited'))).toHaveLength(1);

        await act(async () => {
            pending[0].reject(Object.assign(new Error('old moderation message'), { code: 'functions/invalid-argument' }));
            await flush();
        });
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.rate_limited'))).toHaveLength(1);
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === 'old moderation message')).toHaveLength(0);
        act(() => renderer.unmount());
    });

    it('does not restore a failed-send toast after an account-session round trip reopens the same chat', async () => {
        vi.useFakeTimers();
        callableImpl = async () => { throw Object.assign(new Error('internal'), { code: 'functions/internal' }); };
        const renderer = await renderMessages();
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        await typeAndSend(renderer, 'retry me');
        expect(sendStates(renderer)).toEqual(['unknown']);

        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'account-b', blockedUsers: [] }, activeChatContext: null, onBack: () => {},
            }));
            await flush();
        });
        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'me', blockedUsers: [] }, activeChatContext: null, onBack: () => {},
            }));
            await flush();
        });
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);

        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_send_failed'))).toHaveLength(0);
        // F-06: signing out removed that account's unconfirmed send from the device.
        expect(sendStates(renderer)).toEqual([]);
        act(() => renderer.unmount());
    });

    it('clears a context-free block toast when the authenticated account changes', async () => {
        vi.useFakeTimers();
        const renderer = await renderMessages();
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        clickButtonWithAriaLabel(renderer, t('messages.menu_aria'));
        await act(async () => { clickButtonWithText(renderer, t('messages.block_user')); });
        await act(async () => {
            clickButtonWithText(renderer, t('messages.block_confirm'));
            await flush();
        });
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_blocked'))).toHaveLength(1);

        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'account-b', blockedUsers: [] }, activeChatContext: null, onBack: () => {},
            }));
            await flush();
        });

        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_blocked'))).toHaveLength(0);
        act(() => renderer.unmount());
    });

    it('does not let a prior-account toast timeout clear newer account feedback', async () => {
        vi.useFakeTimers();
        callableImpl = async () => { throw Object.assign(new Error('internal'), { code: 'functions/internal' }); };
        const renderer = await renderMessages();
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        await typeAndSend(renderer, 'old failure');

        act(() => { vi.advanceTimersByTime(1000); });
        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'account-b', blockedUsers: [] }, activeChatContext: null, onBack: () => {},
            }));
            await flush();
        });
        emitChats([chatDoc('chat-b', ['account-b', 'bob'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        clickButtonWithAriaLabel(renderer, t('messages.menu_aria'));
        await act(async () => { clickButtonWithText(renderer, t('messages.block_user')); });
        await act(async () => {
            clickButtonWithText(renderer, t('messages.block_confirm'));
            await flush();
        });
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_blocked'))).toHaveLength(1);

        act(() => { vi.advanceTimersByTime(2000); });
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_blocked'))).toHaveLength(1);
        act(() => renderer.unmount());
    });

    it('ignores stale success effects after an account-session round trip but applies current success', async () => {
        const pending: Array<{ resolve: () => void }> = [];
        callableImpl = () => new Promise(resolve => {
            pending.push({ resolve: () => resolve({ data: { success: true } }) });
        });
        const renderer = await renderMessages();
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        typeDraft(renderer, 'old request');
        act(() => { getSendButton(renderer).props.onClick(); });

        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'account-b', blockedUsers: [] }, activeChatContext: null, onBack: () => {},
            }));
            await flush();
        });
        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'me', blockedUsers: [] }, activeChatContext: null, onBack: () => {},
            }));
            await flush();
        });
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        const incoming = messageDoc('current-incoming', { senderId: 'alice', text: 'Question?', ms: T0 + 2000 });
        emitMessages(messagesSnapshotCalls.length - 1, [incoming], added([incoming]));
        await act(async () => { await flush(); });

        localStorage.setItem(scopedReadKey('me', 'chat-x'), 'current-session-marker');
        localStorage.setItem('lastReadChat_chat-x', 'legacy-marker');
        await act(async () => { pending[0].resolve(); await flush(); });
        expect(localStorage.getItem(scopedReadKey('me', 'chat-x'))).toBe('current-session-marker');
        expect(localStorage.getItem('lastReadChat_chat-x')).toBe('legacy-marker');

        localStorage.removeItem(scopedReadKey('me', 'chat-x'));
        typeDraft(renderer, 'current request');
        act(() => { getSendButton(renderer).props.onClick(); });
        await act(async () => { pending[1].resolve(); await flush(); });
        expect(getMessageInput(renderer).props.value).toBe('');
        expect(localStorage.getItem(scopedReadKey('me', 'chat-x'))).not.toBeNull();
        expect(localStorage.getItem('lastReadChat_chat-x')).toBe('legacy-marker');
        act(() => renderer.unmount());
    });

    it('does not write a read marker when a send completes after unmount', async () => {
        let resolveSend!: () => void;
        callableImpl = () => new Promise(resolve => {
            resolveSend = () => resolve({ data: { success: true } });
        });
        const renderer = await renderMessages();
        emitChats([chatDoc('chat-x', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        typeDraft(renderer, 'pending during unmount');
        act(() => { getSendButton(renderer).props.onClick(); });
        localStorage.removeItem(scopedReadKey('me', 'chat-x'));

        act(() => renderer.unmount());
        await act(async () => { resolveSend(); await flush(); });
        expect(localStorage.getItem(scopedReadKey('me', 'chat-x'))).toBeNull();
    });
});

describe('MessagesView — partner profile hydration', () => {
    beforeEach(() => {
        userDocCalls = [];
        chatsOnNext = null;
        chatsUnsubCount = 0;
        callableCalls = [];
        callableImpl = null;
        messagesSnapshotCalls = [];
        messagesUnsubCount = 0;
        olderPageCalls = [];
        olderPageAutoDocs = [];
        resetScrollMock();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('one missing partner triggers exactly one getDoc', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        expect(userDocCalls.length).toBe(1);
        expect(userDocCollections.at(-1)).toBe('publicProfiles');
        expect(userDocCalls[0].uid).toBe('alice');
        act(() => renderer.unmount());
    });

    it('multiple missing partners all begin their getDoc without waiting for earlier ones to resolve', async () => {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('me_alice', ['me', 'alice']),
            chatDoc('me_bob', ['me', 'bob']),
            chatDoc('me_carol', ['me', 'carol']),
        ]);
        await act(async () => { await flush(); });
        // All three getDoc calls must have been issued even though none has
        // resolved yet — proves concurrency, not a serial await-per-uid loop.
        expect(userDocCalls.map(c => c.uid).sort()).toEqual(['alice', 'bob', 'carol']);
        act(() => renderer.unmount());
    });

    it('successful profiles populate name and avatar correctly, associated with the right UID despite out-of-order completion', async () => {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('me_alice', ['me', 'alice']),
            chatDoc('me_bob', ['me', 'bob']),
        ]);
        await act(async () => { await flush(); });
        const bobCall = userDocCalls.find(c => c.uid === 'bob')!;
        const aliceCall = userDocCalls.find(c => c.uid === 'alice')!;

        // Resolve bob (issued second) before alice (issued first).
        await act(async () => {
            bobCall.resolve(true, { displayName: 'Bob', avatarUrl: 'bob.png' });
            await flush();
        });
        await act(async () => {
            aliceCall.resolve(true, { displayName: 'Alice', avatarUrl: 'alice.png' });
            await flush();
        });

        const names = conversationNames(renderer);
        expect(names).toContain('Alice');
        expect(names).toContain('Bob');
        act(() => renderer.unmount());
    });

    it('duplicate partner UID across two conversations results in exactly one getDoc', async () => {
        const renderer = await renderMessages();
        // Same otherUser id can't naturally arise twice under the current
        // sorted-pair chat-id schema, but the dedup must hold regardless of
        // how missingUserIds was assembled.
        emitChats([
            chatDoc('me_alice', ['me', 'alice']),
            chatDoc('alice_me_dup', ['me', 'alice']),
        ]);
        await act(async () => { await flush(); });
        expect(userDocCalls.filter(c => c.uid === 'alice').length).toBe(1);
        act(() => renderer.unmount());
    });

    it('an already-cached partner triggers zero new getDoc on a later snapshot', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => {
            userDocCalls[0].resolve(true, { displayName: 'Alice', avatarUrl: null });
            await flush();
        });
        expect(userDocCalls.length).toBe(1);

        // A later chats snapshot (e.g. lastMessage changed) must not refetch
        // the already-cached partner.
        emitChats([chatDoc('me_alice', ['me', 'alice'], { lastMessage: 'updated' })]);
        await act(async () => { await flush(); });
        expect(userDocCalls.length).toBe(1);
        act(() => renderer.unmount());
    });

    it('a mixture of cached and missing partners only fetches the missing one', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => {
            userDocCalls[0].resolve(true, { displayName: 'Alice', avatarUrl: null });
            await flush();
        });
        expect(userDocCalls.length).toBe(1);

        emitChats([
            chatDoc('me_alice', ['me', 'alice']),
            chatDoc('me_bob', ['me', 'bob']),
        ]);
        await act(async () => { await flush(); });
        expect(userDocCalls.length).toBe(2);
        expect(userDocCalls[1].uid).toBe('bob');
        act(() => renderer.unmount());
    });

    it('a missing user document (exists() === false) is not cached — current fallback ("Anonymous") preserved', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_ghost', ['me', 'ghost'])]);
        await act(async () => {
            userDocCalls[0].resolve(false);
            await flush();
        });
        const names = conversationNames(renderer);
        expect(names).toEqual(['Anonymous']);
        act(() => renderer.unmount());
    });

    it('one getDoc rejection does not prevent other partner profiles from loading — current per-item error semantics preserved', async () => {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('me_alice', ['me', 'alice']),
            chatDoc('me_bob', ['me', 'bob']),
        ]);
        await act(async () => { await flush(); });
        const aliceCall = userDocCalls.find(c => c.uid === 'alice')!;
        const bobCall = userDocCalls.find(c => c.uid === 'bob')!;

        await act(async () => {
            aliceCall.reject(new Error('boom'));
            bobCall.resolve(true, { displayName: 'Bob', avatarUrl: null });
            await flush();
        });

        const names = conversationNames(renderer);
        expect(names).toContain('Bob');
        expect(names).toContain('Anonymous'); // alice falls back, unaffected by bob
        act(() => renderer.unmount());
    });

    it('overlapping hydration generations do not corrupt newer state — a slow first-generation fetch resolving late does not erase a second generation\'s newly-cached partner', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        const aliceCallGen1 = userDocCalls[0];

        // A second chats snapshot arrives (e.g. a new conversation with bob)
        // before alice's generation-1 fetch has resolved.
        emitChats([
            chatDoc('me_alice', ['me', 'alice']),
            chatDoc('me_bob', ['me', 'bob']),
        ]);
        // Generation 2 fetched BOTH alice and bob (alice was still missing
        // when generation 2 started) — Promise.all applies a generation's
        // results together once every fetch in it settles, so both of
        // generation 2's calls must resolve before its update lands.
        const bobCall = userDocCalls.find((c, i) => c.uid === 'bob' && i > 0)!;
        const aliceCallGen2 = userDocCalls.find((c, i) => c.uid === 'alice' && i > 0)!;

        await act(async () => {
            bobCall.resolve(true, { displayName: 'Bob', avatarUrl: null });
            aliceCallGen2.resolve(true, { displayName: 'Alice', avatarUrl: null });
            await flush();
        });
        expect(conversationNames(renderer)).toContain('Bob');
        expect(conversationNames(renderer)).toContain('Alice');

        // Generation 1's own alice fetch is now stale — it resolves after
        // generation 2 already applied its results. Its functional-update
        // merge must not erase bob (a naive "replace the whole cache from a
        // snapshot captured at generation-1 start" implementation would).
        await act(async () => {
            aliceCallGen1.resolve(true, { displayName: 'Alice', avatarUrl: null });
            await flush();
        });
        const names = conversationNames(renderer);
        expect(names).toContain('Alice');
        expect(names).toContain('Bob');
        act(() => renderer.unmount());
    });

    it('unmounting before profile fetches resolve causes no post-unmount state update or error', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        const call = userDocCalls[0];
        act(() => renderer.unmount());
        await act(async () => {
            expect(() => call.resolve(true, { displayName: 'Alice', avatarUrl: null })).not.toThrow();
            await flush();
        });
    });

    it('conversation list rendering, sort order, and related-spot copy are unchanged', async () => {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('me_alice', ['me', 'alice'], { lastMessageTimestampMs: T0 - 2000 }),
            chatDoc('me_bob', ['me', 'bob'], { lastMessageTimestampMs: T0 - 1000, relatedSpotTitle: 'W 34th St', kind: 'ping' }),
        ]);
        await act(async () => {
            userDocCalls.forEach(c => c.resolve(true, { displayName: c.uid === 'alice' ? 'Alice' : 'Bob', avatarUrl: null }));
            await flush();
        });
        expect(conversationNames(renderer)).toEqual(['Bob', 'Alice']); // desc by lastMessageTimestamp
        const spotBadges = renderer.root.findAll(n => n.type === 'span' && String(n.props.children) === 'W 34th St');
        expect(spotBadges.length).toBe(1);
        act(() => renderer.unmount());
    });

    // Only the server writes a per-Ping chat. In a two-person chat the subtitle is whatever the
    // other app wrote when it created the chat, so it is never shown.
    it('shows the server-written subtitle of a per-Ping chat, never one a client wrote', async () => {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('me_alice', ['me', 'alice'], { lastMessageTimestampMs: T0 - 1000, relatedSpotTitle: 'CLIENT WRITTEN TEXT' }),
            chatDoc('ping_me_bob', ['me', 'bob'], { lastMessageTimestampMs: T0 - 2000, relatedSpotTitle: 'W 34th St', kind: 'ping' }),
        ]);
        await act(async () => { await flush(); });
        expect(JSON.stringify(renderer.toJSON())).toContain('W 34th St');
        expect(JSON.stringify(renderer.toJSON())).not.toContain('CLIENT WRITTEN TEXT');

        openFirstConversation(renderer);
        await act(async () => { await flush(); });
        expect(JSON.stringify(renderer.toJSON())).not.toContain('CLIENT WRITTEN TEXT');
        act(() => renderer.unmount());
    });

    it('drops a client-written subtitle from the offline copy an earlier build saved', async () => {
        const saved = (id: string, extra: Record<string, unknown>) => ({
            id, participants: ['me', 'alice'], otherUserId: 'alice', lastMessage: 'hey', at: T0, ...extra,
        });
        localStorage.setItem('pq_messages_v1_me', JSON.stringify({
            savedAt: T0,
            list: [
                saved('me_alice', { relatedSpotTitle: 'CLIENT WRITTEN TEXT' }),
                saved('ping_me_alice', { kind: 'ping', pingId: 'p1', relatedSpotTitle: 'W 34th St' }),
            ],
        }));
        vi.stubGlobal('navigator', { onLine: false });
        try {
            const renderer = await renderMessages();
            await act(async () => { await flush(); });
            expect(JSON.stringify(renderer.toJSON())).toContain('W 34th St');
            expect(JSON.stringify(renderer.toJSON())).not.toContain('CLIENT WRITTEN TEXT');
            act(() => renderer.unmount());
        } finally {
            vi.unstubAllGlobals();
            localStorage.removeItem('pq_messages_v1_me');
        }
    });

    it('source contract: profile hydration issues concurrent (Promise.all) getDoc calls, not a sequential for-await loop', () => {
        const fs = require('fs');
        const source = fs.readFileSync(new URL('./MessagesView.tsx', import.meta.url), 'utf8');
        expect(source).toMatch(/Promise\.all/);
    });
});

describe('MessagesView — delete conversation via server-mediated callable', () => {
    beforeEach(() => {
        userDocCalls = [];
        chatsOnNext = null;
        chatsUnsubCount = 0;
        callableCalls = [];
        callableImpl = null;
        messagesSnapshotCalls = [];
        messagesUnsubCount = 0;
        olderPageCalls = [];
        olderPageAutoDocs = [];
        resetScrollMock();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    async function renderInsideAConversation() {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        return renderer;
    }

    it('clicking "Delete Chat" opens the confirmation dialog', async () => {
        const renderer = await renderInsideAConversation();
        openDeleteConfirm(renderer);
        expect(deleteConfirmDialogVisible(renderer)).toBe(true);
        act(() => renderer.unmount());
    });

    it('confirming invokes the deleteChat callable exactly once, with the exact selected chatId as payload', async () => {
        const renderer = await renderInsideAConversation();
        openDeleteConfirm(renderer);
        await act(async () => {
            clickButtonWithText(renderer, 'Delete');
            await flush();
        });
        expect(callableCalls.length).toBe(1);
        expect(callableCalls[0].name).toBe('deleteChat');
        expect(callableCalls[0].payload).toEqual({ chatId: 'me_alice' });
        act(() => renderer.unmount());
    });

    it('source contract: conversation deletion no longer enumerates or batch-deletes messages client-side — it is a single callable request, independent of message count', () => {
        const fs = require('fs');
        const source = fs.readFileSync(new URL('./MessagesView.tsx', import.meta.url), 'utf8');
        const fnStart = source.indexOf('const doDeleteChat');
        const fnEnd = source.indexOf('\n  };', fnStart);
        const body = source.slice(fnStart, fnEnd);
        expect(body).not.toMatch(/getDocs/);
        expect(body).not.toMatch(/writeBatch/);
        expect(body).not.toMatch(/batch\.delete/);
        expect(body).toMatch(/deleteChat/);
    });

    it('a successful deletion clears the active conversation, returning to the list view', async () => {
        const renderer = await renderInsideAConversation();
        expect(isInConversationDetail(renderer)).toBe(true);
        openDeleteConfirm(renderer);
        await act(async () => {
            clickButtonWithText(renderer, 'Delete');
            await flush();
        });
        expect(isInConversationDetail(renderer)).toBe(false);
        act(() => renderer.unmount());
    });

    it('a rejected deleteChat call preserves the existing failure UX — stays in the conversation, confirm dialog closes, controls usable again for retry', async () => {
        callableImpl = async () => { throw Object.assign(new Error('nope'), { code: 'permission-denied' }); };
        const renderer = await renderInsideAConversation();
        openDeleteConfirm(renderer);
        await act(async () => {
            clickButtonWithText(renderer, 'Delete');
            await flush();
        });
        expect(isInConversationDetail(renderer)).toBe(true);
        expect(deleteConfirmDialogVisible(renderer)).toBe(false);
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === 'Failed to delete conversation.').length).toBe(1);

        // Controls usable again — can reopen the confirm dialog and retry.
        openDeleteConfirm(renderer);
        expect(deleteConfirmDialogVisible(renderer)).toBe(true);
        act(() => renderer.unmount());
    });

    it('a double-click on the confirm Delete button while the first request is still pending issues exactly one callable request', async () => {
        let releasePending: (() => void) | null = null;
        callableImpl = () => new Promise((resolve) => { releasePending = () => resolve({ data: { success: true } }); });

        const renderer = await renderInsideAConversation();
        openDeleteConfirm(renderer);

        const deleteBtn = () => renderer.root.findAll(n => n.type === 'button' && n.props.children === 'Delete')[0];
        act(() => { deleteBtn().props.onClick(); }); // first click — now pending
        // Visually disabled while pending...
        expect(deleteBtn().props.disabled).toBe(true);
        // ...and the code-level guard (not just the DOM disabled attribute,
        // which react-test-renderer doesn't itself enforce) rejects a second
        // click's onClick invoked directly while the first is still pending.
        act(() => { deleteBtn().props.onClick(); });

        expect(callableCalls.length).toBe(1);

        await act(async () => {
            releasePending!();
            await flush();
        });
        expect(callableCalls.length).toBe(1);
        act(() => renderer.unmount());
    });
});

describe('MessagesView — bounded message history pagination', () => {
    beforeEach(() => {
        userDocCalls = [];
        chatsOnNext = null;
        chatsUnsubCount = 0;
        callableCalls = [];
        callableImpl = null;
        messagesSnapshotCalls = [];
        messagesUnsubCount = 0;
        olderPageCalls = [];
        olderPageAutoDocs = [];
        resetScrollMock();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    async function openConversationLive() {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        return renderer;
    }

    function msg(id: string, ms: number, senderId: string = 'alice') {
        return messageDoc(id, { senderId, text: id, ms });
    }

    // ─── Query shape ─────────────────────────────────────────────────────

    it('the live messages listener queries orderBy(timestamp desc) + limit(30), not the old unbounded ascending query', async () => {
        const renderer = await openConversationLive();
        expect(messagesSnapshotCalls.length).toBe(1);
        const constraints = messagesSnapshotCalls[0].constraints;
        expect(constraints.some((c: any) => c.__kind === 'orderBy' && c.field === 'timestamp' && c.dir === 'desc')).toBe(true);
        expect(constraints.some((c: any) => c.__kind === 'limit' && c.n === 30)).toBe(true);
        expect(constraints.some((c: any) => c.__kind === 'orderBy' && c.dir === 'asc')).toBe(false);
        act(() => renderer.unmount());
    });

    it('the initial snapshot is displayed in chronological ascending order regardless of the descending fetch order', async () => {
        const renderer = await openConversationLive();
        emitMessages(0, [msg('m3', T0 + 2000), msg('m2', T0 + 1000), msg('m1', T0)], added([msg('m1', T0), msg('m2', T0 + 1000), msg('m3', T0 + 2000)]));
        expect(messageBubbleTexts(renderer)).toEqual(['m1', 'm2', 'm3']);
        act(() => renderer.unmount());
    });

    it('fewer than 30 initial messages shows no Load earlier control', async () => {
        const renderer = await openConversationLive();
        const docs = [msg('m2', T0 + 1000), msg('m1', T0)];
        emitMessages(0, docs, added(docs));
        expect(loadEarlierVisible(renderer)).toBe(false);
        act(() => renderer.unmount());
    });

    it('exactly 30 initial messages makes the Load earlier control available', async () => {
        const renderer = await openConversationLive();
        const docs = Array.from({ length: 30 }, (_, i) => msg(`m${29 - i}`, T0 + (29 - i) * 1000)); // newest-first
        emitMessages(0, docs, added(docs));
        expect(loadEarlierVisible(renderer)).toBe(true);
        act(() => renderer.unmount());
    });

    // ─── Pagination ──────────────────────────────────────────────────────

    it('Load earlier issues a getDocs query with orderBy(timestamp desc) + startAfter(the actual oldest DocumentSnapshot) + limit(30)', async () => {
        const renderer = await openConversationLive();
        const oldest = msg('m1', T0);
        const docs = Array.from({ length: 30 }, (_, i) => (i === 29 ? oldest : msg(`m${29 - i}`, T0 + (29 - i) * 1000)));
        olderPageAutoDocs = null;
        emitMessages(0, docs, added(docs));

        clickLoadEarlier(renderer);
        expect(olderPageCalls.length).toBe(1);
        const constraints = olderPageCalls[0].constraints;
        expect(constraints.some((c: any) => c.__kind === 'orderBy' && c.field === 'timestamp' && c.dir === 'desc')).toBe(true);
        expect(constraints.some((c: any) => c.__kind === 'startAfter' && c.cursor === oldest)).toBe(true);
        expect(constraints.some((c: any) => c.__kind === 'limit' && c.n === 30)).toBe(true);
        act(() => renderer.unmount());
    });

    it('live window eviction never removes an already-loaded message — repeated evictions keep gapless retained history (K=3 conceptual walkthrough exactly as specified)', async () => {
        const renderer = await openConversationLive();

        // Initial live window (conceptually K=3): messages 1,2,3.
        const m1 = msg('m1', T0 - 3000), m2 = msg('m2', T0 - 2000), m3 = msg('m3', T0 - 1000);
        emitMessages(0, [m3, m2, m1], added([m1, m2, m3]));
        expect(messageBubbleTexts(renderer)).toEqual(['m1', 'm2', 'm3']);

        // Message 4 arrives — live query becomes 2,3,4 and emits removed(1).
        const m4 = msg('m4', T0);
        emitMessages(0, [m4, m3, m2], [{ type: 'added', doc: m4 }, { type: 'removed', doc: m1 }]);
        expect(messageBubbleTexts(renderer)).toEqual(['m1', 'm2', 'm3', 'm4']); // NOT ['m2','m3','m4']

        // The historical pagination cursor must still point at m1 (the
        // oldest of the ORIGINAL initial page) — never moved forward by
        // the eviction above. Older-page merge/dedup/cursor-advance
        // mechanics themselves are proven separately (with the real
        // MESSAGE_PAGE_SIZE=30 threshold, since hasMoreOlder only becomes
        // true at exactly 30 initial documents) by the dedicated
        // query-shape and retry tests above.

        // Message 5 arrives afterward — live query shifts again (evicting 2).
        const m5 = msg('m5', T0 + 1000);
        emitMessages(0, [m5, m4, m3], [{ type: 'added', doc: m5 }, { type: 'removed', doc: m2 }]);
        expect(messageBubbleTexts(renderer)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']); // still all five, gapless

        act(() => renderer.unmount());
    });

    it('fewer than 30 documents returned by an older page sets hasMoreOlder to false', async () => {
        const renderer = await openConversationLive();
        const docs = Array.from({ length: 30 }, (_, i) => msg(`m${29 - i}`, T0 + (29 - i) * 1000));
        olderPageAutoDocs = null;
        emitMessages(0, docs, added(docs));
        clickLoadEarlier(renderer);
        await act(async () => {
            olderPageCalls[0].resolve([msg('older1', T0 - 1000)]);
            await flush();
        });
        expect(loadEarlierVisible(renderer)).toBe(false);
        act(() => renderer.unmount());
    });

    it('an older-page failure preserves already-loaded messages and cursor, and retry remains possible', async () => {
        const renderer = await openConversationLive();
        const docs = Array.from({ length: 30 }, (_, i) => msg(`m${29 - i}`, T0 + (29 - i) * 1000));
        olderPageAutoDocs = null;
        emitMessages(0, docs, added(docs));
        const beforeTexts = messageBubbleTexts(renderer);

        clickLoadEarlier(renderer);
        await act(async () => {
            olderPageCalls[0].reject(new Error('boom'));
            await flush();
        });
        expect(messageBubbleTexts(renderer)).toEqual(beforeTexts); // unchanged
        expect(loadEarlierVisible(renderer)).toBe(true); // still available — retry possible
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === 'Failed to load earlier messages.').length).toBe(1);

        // Retry succeeds normally.
        await act(async () => {
            clickLoadEarlier(renderer);
            olderPageCalls[1].resolve([msg('older1', T0 - 5000)]);
            await flush();
        });
        expect(messageBubbleTexts(renderer)).toContain('older1');
        act(() => renderer.unmount());
    });

    it('a second Load earlier click while the first is still pending issues only one older-page request', async () => {
        const renderer = await openConversationLive();
        const docs = Array.from({ length: 30 }, (_, i) => msg(`m${29 - i}`, T0 + (29 - i) * 1000));
        olderPageAutoDocs = null;
        emitMessages(0, docs, added(docs));

        olderPageAutoDocs = null;
        clickLoadEarlier(renderer); // first click — now pending
        expect(loadEarlierButton(renderer).props.disabled).toBe(true);
        // Code-level guard, invoked directly (react-test-renderer doesn't
        // itself enforce the disabled attribute).
        act(() => { loadEarlierButton(renderer)?.props.onClick(); });

        expect(olderPageCalls.length).toBe(1);
        await act(async () => {
            olderPageCalls[0].resolve([]);
            await flush();
        });
        expect(olderPageCalls.length).toBe(1);
        act(() => renderer.unmount());
    });

    // ─── modified events ─────────────────────────────────────────────────

    it('a modified change type updates the retained message content by ID', async () => {
        const renderer = await openConversationLive();
        const m1 = msg('m1', T0);
        emitMessages(0, [m1], added([m1]));
        expect(messageBubbleTexts(renderer)).toEqual(['m1']);

        const m1Edited = messageDoc('m1', { senderId: 'alice', text: 'm1-edited', ms: T0 });
        emitMessages(0, [m1Edited], [{ type: 'modified', doc: m1Edited }]);
        expect(messageBubbleTexts(renderer)).toEqual(['m1-edited']);
        act(() => renderer.unmount());
    });

    // ─── Whole-chat deletion ─────────────────────────────────────────────

    it('message removed events alone do not exit the conversation or clear retained history — only the chats listener disappearing does', async () => {
        const renderer = await openConversationLive();
        const m1 = msg('m1', T0);
        emitMessages(0, [m1], added([m1]));
        expect(isInConversationDetail(renderer)).toBe(true);

        // Server-mediated whole-chat deletion in progress: the messages
        // listener can emit removed() for real, already-loaded messages
        // before the conversations listener reports the parent chat gone.
        emitMessages(0, [], [{ type: 'removed', doc: m1 }]);
        expect(isInConversationDetail(renderer)).toBe(true);
        expect(messageBubbleTexts(renderer)).toEqual(['m1']); // NOT cleared

        // Now the chats listener reports the chat itself is gone.
        emitChats([]);
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(false);
        act(() => renderer.unmount());
    });

    it('after whole-chat deletion exits the view, opening a different conversation starts with clean pagination state (no leaked history)', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        const m1 = msg('m1', T0);
        emitMessages(0, [m1], added([m1]));
        expect(messageBubbleTexts(renderer)).toEqual(['m1']);

        emitChats([]); // alice's chat is gone
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(false);

        emitChats([chatDoc('me_bob', ['me', 'bob'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        expect(messageBubbleTexts(renderer)).toEqual([]); // clean slate, not leaking alice's m1
        act(() => renderer.unmount());
    });

    // ─── Races ───────────────────────────────────────────────────────────

    it('switching conversations unsubscribes the previous messages listener, and a late callback from it cannot affect the newly active conversation', async () => {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('me_alice', ['me', 'alice'], { lastMessageTimestampMs: T0 - 1000 }),
            chatDoc('me_bob', ['me', 'bob'], { lastMessageTimestampMs: T0 }),
        ]);
        await act(async () => { await flush(); });

        openConversationAt(renderer, 0); // bob (newest lastMessageTimestamp, sorts first)
        const bobMsgCall = messagesSnapshotCalls[0];
        expect(messagesUnsubCount).toBe(0);

        goBackToInbox(renderer);
        openConversationAt(renderer, 1); // alice
        expect(messagesUnsubCount).toBe(1); // bob's listener torn down on switch
        const mAlice = msg('a1', T0, 'alice');
        emitMessages(1, [mAlice], added([mAlice]));
        expect(messageBubbleTexts(renderer)).toEqual(['a1']);

        // A late callback from bob's already-unsubscribed listener must not
        // corrupt alice's display.
        const mBobLate = msg('b-late', T0 + 5000, 'bob');
        act(() => { bobMsgCall.onNext({ docs: [mBobLate], docChanges: () => added([mBobLate]) }); });
        expect(messageBubbleTexts(renderer)).toEqual(['a1']);

        act(() => renderer.unmount());
    });

    it('a late-resolving older-page request from a previous conversation does not mutate the newly active conversation\'s messages', async () => {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('me_alice', ['me', 'alice'], { lastMessageTimestampMs: T0 - 1000 }),
            chatDoc('me_bob', ['me', 'bob'], { lastMessageTimestampMs: T0 }),
        ]);
        await act(async () => { await flush(); });

        openConversationAt(renderer, 0); // bob
        const docsB = Array.from({ length: 30 }, (_, i) => msg(`b${29 - i}`, T0 + (29 - i) * 1000, 'bob'));
        olderPageAutoDocs = null;
        emitMessages(0, docsB, added(docsB));
        clickLoadEarlier(renderer); // pending older-page request for bob
        const pendingBob = olderPageCalls[0];

        goBackToInbox(renderer);
        openConversationAt(renderer, 1); // alice
        const mAlice = msg('a1', T0, 'alice');
        emitMessages(1, [mAlice], added([mAlice]));
        expect(messageBubbleTexts(renderer)).toEqual(['a1']);

        // Bob's stale page resolves late — must not corrupt alice's display.
        await act(async () => {
            pendingBob.resolve([msg('late-bob', T0 - 100000, 'bob')]);
            await flush();
        });
        expect(messageBubbleTexts(renderer)).toEqual(['a1']);
        act(() => renderer.unmount());
    });

    it('unmounting while an older-page request is in flight causes no error or post-unmount state update', async () => {
        const renderer = await openConversationLive();
        const docs = Array.from({ length: 30 }, (_, i) => msg(`m${29 - i}`, T0 + (29 - i) * 1000));
        olderPageAutoDocs = null;
        emitMessages(0, docs, added(docs));
        clickLoadEarlier(renderer);
        const pending = olderPageCalls[0];
        act(() => renderer.unmount());
        await act(async () => {
            expect(() => pending.resolve([msg('late', T0 - 100000)])).not.toThrow();
            await flush();
        });
    });

    // ─── Scroll ──────────────────────────────────────────────────────────

    it('initial open scrolls to the newest message', async () => {
        const renderer = await openConversationLive();
        const m1 = msg('m1', T0);
        emitMessages(0, [m1], added([m1]));
        expect(scrollMock.scrollIntoView).toHaveBeenCalled();
        act(() => renderer.unmount());
    });

    it('a new live message preserves the existing auto-scroll-to-bottom behavior', async () => {
        const renderer = await openConversationLive();
        const m1 = msg('m1', T0);
        emitMessages(0, [m1], added([m1]));
        scrollMock.scrollIntoView.mockClear();
        const m2 = msg('m2', T0 + 1000);
        emitMessages(0, [m2, m1], added([m2]));
        expect(scrollMock.scrollIntoView).toHaveBeenCalled();
        act(() => renderer.unmount());
    });

    it('Load earlier does NOT trigger scroll-to-bottom (preserves the user\'s reading position)', async () => {
        const renderer = await openConversationLive();
        const docs = Array.from({ length: 30 }, (_, i) => msg(`m${29 - i}`, T0 + (29 - i) * 1000));
        olderPageAutoDocs = null;
        emitMessages(0, docs, added(docs));
        scrollMock.scrollIntoView.mockClear();

        clickLoadEarlier(renderer);
        await act(async () => {
            olderPageCalls[0].resolve([msg('older1', T0 - 5000)]);
            await flush();
        });
        expect(scrollMock.scrollIntoView).not.toHaveBeenCalled();
        act(() => renderer.unmount());
    });

    it('does not auto-scroll to bottom while the composer is focused (keeps the Android keyboard)', async () => {
        const renderer = await openConversationLive();
        const m1 = msg('m1', T0);
        emitMessages(0, [m1], added([m1]));
        scrollMock.scrollIntoView.mockClear();
        act(() => { getMessageInput(renderer).props.onFocus(); });
        const m2 = msg('m2', T0 + 1000);
        emitMessages(0, [m2, m1], added([m2]));
        expect(scrollMock.scrollIntoView).not.toHaveBeenCalled();
        act(() => { getMessageInput(renderer).props.onBlur(); });
        const m3 = msg('m3', T0 + 2000);
        emitMessages(0, [m3, m2, m1], added([m3]));
        expect(scrollMock.scrollIntoView).toHaveBeenCalled();
        act(() => renderer.unmount());
    });

    // ─── Empty chat ──────────────────────────────────────────────────────

    it('an empty conversation shows no Load earlier control and normal empty rendering, unaffected by pagination', async () => {
        const renderer = await openConversationLive();
        emitMessages(0, [], []);
        expect(loadEarlierVisible(renderer)).toBe(false);
        expect(messageBubbleTexts(renderer)).toEqual([]);
        act(() => renderer.unmount());
    });

    // ─── Scroll-restore formula (pure function) ─────────────────────────

    it('computeRestoredScrollTop preserves the visual anchor: prevScrollTop + (newHeight - prevHeight)', async () => {
        const { computeRestoredScrollTop } = await import('./MessagesView');
        expect(computeRestoredScrollTop(100, 500, 800)).toBe(400);
        expect(computeRestoredScrollTop(0, 200, 200)).toBe(0);
    });
});

describe('MessagesView — critical-action failure reporting', () => {
    beforeEach(() => {
        localStorage.clear();
        userDocCalls = [];
        chatsOnNext = null;
        chatsUnsubCount = 0;
        callableCalls = [];
        callableImpl = null;
        messagesSnapshotCalls = [];
        messagesUnsubCount = 0;
        olderPageCalls = [];
        olderPageAutoDocs = [];
        reportCriticalActionFailure.mockClear();
        resetScrollMock();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    async function renderInsideAConversation() {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        return renderer;
    }

    // ─── deleteChat ──────────────────────────────────────────────────────

    it('a rejected deleteChat call reports chat_delete exactly once, with no chat id or message content', async () => {
        const err = Object.assign(new Error('nope'), { code: 'permission-denied' });
        callableImpl = async () => { throw err; };
        const renderer = await renderInsideAConversation();
        openDeleteConfirm(renderer);
        await act(async () => {
            clickButtonWithText(renderer, 'Delete');
            await flush();
        });
        expect(reportCriticalActionFailure).toHaveBeenCalledTimes(1);
        const [action, error, context] = reportCriticalActionFailure.mock.calls[0];
        expect(action).toBe('chat_delete');
        expect(error).toBe(err);
        expect(context).toBeUndefined();
        act(() => renderer.unmount());
    });

    it('a successful deleteChat reports zero failures', async () => {
        const renderer = await renderInsideAConversation();
        openDeleteConfirm(renderer);
        await act(async () => {
            clickButtonWithText(renderer, 'Delete');
            await flush();
        });
        expect(reportCriticalActionFailure).not.toHaveBeenCalled();
        act(() => renderer.unmount());
    });

    // ─── sendMessage ─────────────────────────────────────────────────────

    it('a genuinely unexpected sendMessage failure reports message_send exactly once, with only a safe error code — never message text', async () => {
        const err = Object.assign(new Error('internal'), { code: 'internal' });
        callableImpl = async () => { throw err; };
        const renderer = await renderInsideAConversation();

        await typeAndSend(renderer, 'a private message with secret content');

        expect(reportCriticalActionFailure).toHaveBeenCalledTimes(1);
        const [action, error, context] = reportCriticalActionFailure.mock.calls[0];
        expect(action).toBe('message_send');
        expect(error).toBe(err);
        expect(context).toEqual({ errorCode: 'internal' });
        act(() => renderer.unmount());
    });

    it('does NOT report an expected moderation rejection (functions/invalid-argument) — normal, already-diagnosed control flow', async () => {
        callableImpl = async () => { throw Object.assign(new Error('blocked'), { code: 'functions/invalid-argument' }); };
        const renderer = await renderInsideAConversation();

        await typeAndSend(renderer, 'hello');

        expect(reportCriticalActionFailure).not.toHaveBeenCalled();
        act(() => renderer.unmount());
    });

    it('does NOT report an expected rate-limit rejection (functions/resource-exhausted)', async () => {
        callableImpl = async () => { throw Object.assign(new Error('slow down'), { code: 'functions/resource-exhausted' }); };
        const renderer = await renderInsideAConversation();

        await typeAndSend(renderer, 'hello');

        expect(reportCriticalActionFailure).not.toHaveBeenCalled();
        act(() => renderer.unmount());
    });

    it('a successful send reports zero failures', async () => {
        const renderer = await renderInsideAConversation();

        await typeAndSend(renderer, 'hello');

        expect(reportCriticalActionFailure).not.toHaveBeenCalled();
        act(() => renderer.unmount());
    });

    it('a block left unconfirmed by an earlier visit keeps messaging paused and offers to check or repeat it', async () => {
        localStorage.setItem('pq_messages_v1_me', JSON.stringify({ pendingBlocks: ['alice'] }));
        const renderer = await renderInsideAConversation();
        expect(renderer.root.findAllByType('textarea')).toHaveLength(0);
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.block_unconfirmed'))).toHaveLength(1);

        serverDoc = async () => ({ exists: () => true, data: () => ({ blockedUsers: ['alice'] }) });
        await act(async () => { clickSendAction(renderer, 'messages.check_again'); await flush(); });
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.block_unconfirmed'))).toHaveLength(0);
        serverDoc = async () => ({ exists: () => false, data: () => undefined });
        act(() => renderer.unmount());
    });

    it('a send with no answer is shown as unconfirmed, keeps its text, and is never called failed', async () => {
        callableImpl = async () => { throw Object.assign(new Error('internal'), { code: 'internal' }); };
        const renderer = await renderInsideAConversation();

        await typeAndSend(renderer, 'hello');

        expect(sendStates(renderer)).toEqual(['unknown']);
        expect(messageBubbleTexts(renderer)).toEqual(['hello']);
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_send_failed'))).toHaveLength(0);
        // An offline callable says only "internal"; that word is never shown to the driver.
        expect(renderer.root.findAll(n => typeof n.type === 'string' && [n.props.children].flat().includes('internal'))).toHaveLength(0);
        expect(getMessageInput(renderer).props.value).toBe('');
        act(() => renderer.unmount());
    });

    it('a refused send is marked not sent; Retry reuses the same message id and Edit returns the text', async () => {
        callableImpl = async () => { throw Object.assign(new Error('nope'), { code: 'functions/permission-denied' }); };
        const renderer = await renderInsideAConversation();
        await typeAndSend(renderer, 'hello');
        expect(sendStates(renderer)).toEqual(['failed']);

        await act(async () => { clickSendAction(renderer, 'messages.retry'); await flush(); });
        const ids = callableCalls.filter(c => c.name === 'sendMessage').map(c => c.payload.clientRequestId);
        expect(ids).toHaveLength(2);
        expect(ids[1]).toBe(ids[0]);

        await act(async () => { clickSendAction(renderer, 'messages.edit'); await flush(); });
        expect(getMessageInput(renderer).props.value).toBe('hello');
        expect(sendStates(renderer)).toEqual([]);
        act(() => renderer.unmount());
    });

    it('Check again asks the server: held means sent, missing allows a retry, no answer stays unconfirmed', async () => {
        callableImpl = async () => { throw Object.assign(new Error('timeout'), { code: 'functions/deadline-exceeded' }); };
        const renderer = await renderInsideAConversation();
        await typeAndSend(renderer, 'hello');
        const id = callableCalls.find(c => c.name === 'sendMessage')!.payload.clientRequestId;

        serverDoc = async () => { throw new Error('offline'); };
        await act(async () => { clickSendAction(renderer, 'messages.check_again'); await flush(); });
        expect(sendStates(renderer)).toEqual(['unknown']);

        const asked: string[][] = [];
        serverDoc = async (path) => { asked.push(path); return { exists: () => true }; };
        await act(async () => { clickSendAction(renderer, 'messages.check_again'); await flush(); });
        expect(asked).toEqual([['chats', 'me_alice', 'messages', id]]);
        expect(sendStates(renderer)).toEqual([]);
        // Asking never sends.
        expect(callableCalls.filter(c => c.name === 'sendMessage')).toHaveLength(1);
        serverDoc = async () => ({ exists: () => false, data: () => undefined });
        act(() => renderer.unmount());
    });
});

describe('MessagesView — presentation helpers', () => {
    const now = new Date(2026, 8, 10, 15, 0); // local time, Thu Sep 10 2026

    it('formatThreadTime: time today, "Yesterday", weekday this week, date beyond', () => {
        expect(formatThreadTime(new Date(2026, 8, 10, 9, 5), now, 'en-US', 'Yesterday')).toMatch(/9:05/);
        expect(formatThreadTime(new Date(2026, 8, 9, 23, 50), now, 'en-US', 'Yesterday')).toBe('Yesterday');
        const threeDays = new Date(2026, 8, 7, 12, 0);
        expect(formatThreadTime(threeDays, now, 'en-US', 'Yesterday')).toBe(threeDays.toLocaleDateString('en-US', { weekday: 'short' }));
        expect(formatThreadTime(new Date(2026, 7, 21, 12, 0), now, 'en-US', 'Yesterday')).toBe('Aug 21');
    });

    it('formatDayLabel: Today / Yesterday, and a year only when it differs', () => {
        expect(formatDayLabel(new Date(2026, 8, 10, 1, 0), now, 'en-US', 'Today', 'Yesterday')).toBe('Today');
        expect(formatDayLabel(new Date(2026, 8, 9, 1, 0), now, 'en-US', 'Today', 'Yesterday')).toBe('Yesterday');
        expect(formatDayLabel(new Date(2025, 11, 30, 1, 0), now, 'en-US', 'Today', 'Yesterday')).toMatch(/2025/);
    });

    it('groupThread: same side within 5 min on one day is one burst; a side change, gap or new day starts another', () => {
        const at = (h: number, m: number, d = 10) => new Date(2026, 8, d, h, m);
        const g = groupThread([
            { isMe: false, timestamp: at(9, 0) },
            { isMe: false, timestamp: at(9, 3) },
            { isMe: true, timestamp: at(9, 4) },
            { isMe: true, timestamp: at(9, 20) },
            { isMe: true, timestamp: at(9, 21, 11) },
        ]);
        expect(g.map(x => [x.startsGroup, x.endsGroup])).toEqual([
            [true, false], [false, true], [true, true], [true, true], [true, true],
        ]);
        expect(g.map(x => x.newDay)).toEqual([true, false, false, false, true]);
    });
});

describe('MessagesView — refined presentation', () => {
    beforeEach(() => {
        localStorage.clear();
        userDocCalls = [];
        chatsOnNext = null;
        callableCalls = [];
        callableImpl = null;
        messagesSnapshotCalls = [];
        olderPageCalls = [];
        olderPageAutoDocs = [];
        resetScrollMock();
    });

    const textOf = (n: any): string => typeof n === 'string' ? n : (n?.children ?? []).map(textOf).join('');

    async function inbox(docs: any[]) {
        const renderer = await renderMessages();
        emitChats(docs);
        await act(async () => { await flush(); });
        return renderer;
    }

    it('the inbox has exactly one h1', async () => {
        const renderer = await inbox([chatDoc('me_alice', ['me', 'alice'])]);
        const h1s = renderer.root.findAllByType('h1');
        expect(h1s).toHaveLength(1);
        expect(textOf(h1s[0])).toBe(t('messages.title'));
        act(() => renderer.unmount());
    });

    it('an unread thread is marked without a made-up message count', async () => {
        const renderer = await inbox([chatDoc('me_alice', ['me', 'alice'])]);
        const row = conversationRowButtons(renderer)[0];
        expect(row.props.className).toContain('pq-thread--unread');
        expect(textOf(row)).toContain(t('messages.unread_sr'));
        // The old badge always read "1", whatever the real count was.
        expect(row.findAll(n => n.type === 'span' && n.props.children === 1 || n.props.children === '1')).toHaveLength(0);
        act(() => renderer.unmount());
    });

    it('only claims "all caught up" when nothing is unread', async () => {
        const unread = await inbox([chatDoc('me_alice', ['me', 'alice'])]);
        expect(textOf(unread.toJSON())).not.toContain(t('messages.all_caught_up'));
        act(() => unread.unmount());

        localStorage.setItem(scopedReadKey('me', 'me_alice'), String(T0 + 1));
        const read = await inbox([chatDoc('me_alice', ['me', 'alice'])]);
        expect(textOf(read.toJSON())).toContain(t('messages.all_caught_up'));
        act(() => read.unmount());
    });

    it('prefixes the preview with "You:" when the last message was mine', async () => {
        const renderer = await inbox([chatDoc('me_alice', ['me', 'alice'], { lastMessage: 'On my way', lastSenderId: 'me' })]);
        expect(textOf(conversationRowButtons(renderer)[0])).toContain(t('messages.you_prefix') + 'On my way');
        act(() => renderer.unmount());
    });

    it('the conversation has one h1, a labelled Send control, and a loading state until the first snapshot', async () => {
        const renderer = await inbox([chatDoc('me_alice', ['me', 'alice'])]);
        openFirstConversation(renderer);
        expect(renderer.root.findAllByType('h1')).toHaveLength(1);
        expect(getSendButton(renderer).props['aria-label']).toBe(t('messages.send_aria'));
        expect(textOf(renderer.toJSON())).toContain(t('messages.loading'));

        emitMessages(0, [], []);
        const text = textOf(renderer.toJSON());
        expect(text).not.toContain(t('messages.loading'));
        expect(text).toContain(t('messages.thread_empty_title'));
        act(() => renderer.unmount());
    });

    it('a failed send reads as an error, not a success', async () => {
        callableImpl = async () => { throw Object.assign(new Error('internal'), { code: 'internal' }); };
        const renderer = await inbox([chatDoc('me_alice', ['me', 'alice'])]);
        openFirstConversation(renderer);
        await typeAndSend(renderer, 'hello');
        const state = renderer.root.find(n => n.type === 'div' && n.props['data-send-state'] === 'unknown');
        expect(textOf(state)).toContain(t('messages.unconfirmed'));
        act(() => renderer.unmount());
    });

    it('a burst of messages shows one timestamp, at its end', async () => {
        const renderer = await inbox([chatDoc('me_alice', ['me', 'alice'])]);
        openFirstConversation(renderer);
        const docs = [
            messageDoc('a1', { senderId: 'alice', text: 'one', ms: T0 }),
            messageDoc('a2', { senderId: 'alice', text: 'two', ms: T0 + 60_000 }),
            messageDoc('m1', { senderId: 'me', text: 'three', ms: T0 + 120_000 }),
        ];
        emitMessages(0, docs.slice().reverse(), added(docs));
        expect(messageBubbleTexts(renderer)).toEqual(['one', 'two', 'three']);
        expect(renderer.root.findAllByType('time')).toHaveLength(2);
        expect(textOf(renderer.toJSON())).not.toContain(t('messages.thread_empty_title'));
        act(() => renderer.unmount());
    });
});

describe('MessagesView — Ping chat-shell init (no read-before-create)', () => {
    const pingContext = { userId: 'alice', context: 'Spot pinged by Alice' };
    const pingChatId = 'alice_me';

    beforeEach(() => {
        userDocCalls = [];
        chatGetDocCalls = [];
        chatsOnNext = null;
        chatsUnsubCount = 0;
        callableCalls = [];
        callableImpl = null;
        messagesSnapshotCalls = [];
        messagesUnsubCount = 0;
        olderPageCalls = [];
        olderPageAutoDocs = [];
        chatSetDocCalls = [];
        chatSetDocAuto = 'succeed';
        chatGetDocAuto = 'missing';
        reportCriticalActionFailure.mockClear();
        resetScrollMock();
    });
    afterEach(() => {
        chatSetDocAuto = 'succeed';
        chatGetDocAuto = 'missing';
        vi.useRealTimers();
    });

    it('opening a brand-new chat from a Ping creates the shell without getDoc and then opens the thread', async () => {
        const renderer = await renderMessages({ activeChatContext: pingContext });
        await act(async () => { await flush(); });

        expect(chatGetDocCalls).toEqual([]);
        expect(chatSetDocCalls).toHaveLength(1);
        expect(chatSetDocCalls[0].path).toEqual(['chats', pingChatId]);
        expect(chatSetDocCalls[0].data).toEqual({
            id: pingChatId,
            participants: ['me', 'alice'],
            relatedSpotTitle: 'Spot pinged by Alice',
        });

        emitChats([chatDoc(pingChatId, ['me', 'alice'], { relatedSpotTitle: 'Spot pinged by Alice' })]);
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(true);
        expect(messagesSnapshotCalls.length).toBeGreaterThanOrEqual(1);
        act(() => renderer.unmount());
    });

    it('opening an existing chat from the inbox does not probe or rewrite the parent chat', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);

        expect(chatGetDocCalls).toEqual([]);
        expect(chatSetDocCalls).toEqual([]);
        expect(messagesSnapshotCalls.length).toBe(1);
        expect(isInConversationDetail(renderer)).toBe(true);
        act(() => renderer.unmount());
    });

    it('re-opening an existing chat from a Ping treats the create-once update denial as already-exists', async () => {
        chatSetDocAuto = 'permission-denied';
        chatGetDocAuto = 'exists';
        const renderer = await renderMessages({ activeChatContext: pingContext });
        await act(async () => { await flush(); });

        expect(chatGetDocCalls).toEqual([['chats', pingChatId]]);
        expect(chatSetDocCalls).toHaveLength(1);
        expect(reportCriticalActionFailure).not.toHaveBeenCalled();

        emitChats([chatDoc(pingChatId, ['me', 'alice'], { relatedSpotTitle: 'Spot pinged by Alice' })]);
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(true);
        expect(messagesSnapshotCalls.length).toBeGreaterThanOrEqual(1);
        act(() => renderer.unmount());
    });

    it('does not attach a messages listener against a nonexistent parent chat', async () => {
        chatSetDocAuto = 'pending';
        const renderer = await renderMessages({ activeChatContext: pingContext });
        await act(async () => { await flush(); });

        expect(chatSetDocCalls).toHaveLength(1);
        expect(chatSetDocCalls[0].path).toEqual(['chats', pingChatId]);
        expect(messagesSnapshotCalls).toHaveLength(0);
        expect(isInConversationDetail(renderer)).toBe(false);
        expect(chatGetDocCalls).toEqual([]);

        await act(async () => {
            chatSetDocCalls[0].resolve();
            await flush();
        });
        // Parent now exists; listener may attach. Still no existence getDoc.
        expect(chatGetDocCalls).toEqual([]);
        expect(messagesSnapshotCalls.length).toBe(1);
        expect(isInConversationDetail(renderer)).toBe(true);
        expect(() => getMessageInput(renderer)).not.toThrow();
        act(() => renderer.unmount());
    });

    it('an unexpected shell-create failure does not attach a messages listener or open the thread', async () => {
        chatSetDocAuto = 'pending';
        const renderer = await renderMessages({ activeChatContext: pingContext });
        await act(async () => { await flush(); });
        const err = Object.assign(new Error('offline'), { code: 'unavailable' });
        await act(async () => {
            chatSetDocCalls[0].reject(err);
            await flush();
        });
        expect(messagesSnapshotCalls).toHaveLength(0);
        expect(isInConversationDetail(renderer)).toBe(false);
        expect(reportCriticalActionFailure).toHaveBeenCalledTimes(1);
        expect(reportCriticalActionFailure.mock.calls[0][0]).toBe('chat_init');
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_open_failed')).length).toBe(1);
        act(() => renderer.unmount());
    });

    it('a create denial for a shell that is not readable does not open a thread', async () => {
        chatSetDocAuto = 'permission-denied';
        chatGetDocAuto = 'missing';
        const renderer = await renderMessages({ activeChatContext: pingContext });
        await act(async () => { await flush(); });

        expect(chatSetDocCalls).toHaveLength(1);
        expect(chatGetDocCalls).toEqual([['chats', pingChatId]]);
        expect(messagesSnapshotCalls).toHaveLength(0);
        expect(isInConversationDetail(renderer)).toBe(false);
        expect(reportCriticalActionFailure).toHaveBeenCalledTimes(1);
        expect(reportCriticalActionFailure.mock.calls[0][0]).toBe('chat_init');
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_open_failed')).length).toBe(1);
        act(() => renderer.unmount());
    });

    it('X-1: a readable shell at the canonical ID holding another user ([mallory, me]) is NOT opened', async () => {
        chatSetDocAuto = 'permission-denied';
        chatGetDocAuto = 'squatted';
        const renderer = await renderMessages({ activeChatContext: pingContext });
        await act(async () => { await flush(); });

        expect(chatGetDocCalls).toEqual([['chats', pingChatId]]);
        expect(messagesSnapshotCalls).toHaveLength(0);
        expect(isInConversationDetail(renderer)).toBe(false);
        expect(reportCriticalActionFailure).toHaveBeenCalledTimes(1);
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.toast_open_failed')).length).toBe(1);
        act(() => renderer.unmount());
    });

    it('X-1: an inbox-listed shell at the canonical ID with mismatched participants is NOT opened from a Ping', async () => {
        const renderer = await renderMessages();
        emitChats([chatDoc(pingChatId, ['mallory', 'me'])]);
        await act(async () => { await flush(); });
        act(() => renderer.update(React.createElement(MessagesView, {
            user: { id: 'me', blockedUsers: [] },
            activeChatContext: pingContext,
            onBack: () => {},
        })));
        await act(async () => { await flush(); });

        expect(chatSetDocCalls).toHaveLength(0);
        expect(messagesSnapshotCalls).toHaveLength(0);
        expect(isInConversationDetail(renderer)).toBe(false);
        expect(reportCriticalActionFailure).toHaveBeenCalledTimes(1);
        act(() => renderer.unmount());
    });

    it('X-1: a self-chat Ping context never writes a shell or opens a thread', async () => {
        const renderer = await renderMessages({ activeChatContext: { userId: 'me', context: 'Self' } });
        await act(async () => { await flush(); });
        expect(chatSetDocCalls).toHaveLength(0);
        expect(chatGetDocCalls).toEqual([]);
        expect(isInConversationDetail(renderer)).toBe(false);
        expect(reportCriticalActionFailure).toHaveBeenCalledTimes(1);
        act(() => renderer.unmount());
    });

    it('source contract: Ping init does not read the chat before create, and probes only after a collision', () => {
        const fs = require('fs');
        const source = fs.readFileSync(new URL('./MessagesView.tsx', import.meta.url), 'utf8');
        const initStart = source.indexOf('const initChat = async () => {');
        const initEnd = source.indexOf('initChat();', initStart);
        const init = source.slice(initStart, initEnd);
        expect(init).not.toMatch(/getDocs\(/);
        expect(init).toMatch(/ensureChatShell/);
        const setAt = init.indexOf('setDoc(');
        const getAt = init.indexOf('getDoc(');
        expect(setAt).toBeGreaterThan(-1);
        expect(getAt).toBeGreaterThan(setAt);
        expect(source).not.toMatch(/activeChatContext && user \? \[user\.id, activeChatContext\.userId\]\.sort\(\)\.join/);
        const listener = source.slice(source.indexOf('Listen to the newest MESSAGE_PAGE_SIZE'));
        expect(listener).toMatch(/if \(!activeConversationId \|\| !user \|\| !db\)/);
        expect(source).not.toMatch(/if \(activeConversationId && activeConversation\)/);
        expect(source).toMatch(/if \(composerFocusedRef\.current\) return/);
    });

    it('opens the thread and keeps the composer mounted before the chats snapshot includes the new shell', async () => {
        const renderer = await renderMessages({ activeChatContext: pingContext });
        await act(async () => { await flush(); });

        expect(isInConversationDetail(renderer)).toBe(true);
        expect(() => getMessageInput(renderer)).not.toThrow();

        emitChats([chatDoc(pingChatId, ['me', 'alice'], { relatedSpotTitle: 'Spot pinged by Alice' })]);
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(true);
        expect(() => getMessageInput(renderer)).not.toThrow();
        act(() => renderer.unmount());
    });
});

// ─── WP-01 · Messages D-04: no automatic AI processing; local quick replies ───
// All message content below is fictional. Every callable invocation is
// intercepted by the firebase/functions mock (callableCalls), so these tests
// prove which network calls the view makes, not just what it renders.
describe('MessagesView — WP-01 no automatic AI processing and local quick replies', () => {
    const SECRET = 'Fictional private note 7Q: blue sedan by the hydrant';
    const pingChatId = 'alice_me';
    const pingContext = () => ({ userId: 'alice', context: 'Spot pinged by Alice' });

    const consoleSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    beforeEach(() => {
        localStorage.clear();
        setLang('en');
        userDocCalls = [];
        chatGetDocCalls = [];
        chatsOnNext = null;
        chatsUnsubCount = 0;
        callableCalls = [];
        callableImpl = null;
        messagesSnapshotCalls = [];
        messagesUnsubCount = 0;
        olderPageCalls = [];
        olderPageAutoDocs = [];
        chatSetDocCalls = [];
        chatSetDocAuto = 'succeed';
        chatGetDocAuto = 'missing';
        spotSnapshotCalls = [];
        geminiServiceAccess.length = 0;
        reportCriticalActionFailure.mockClear();
        resetScrollMock();
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            consoleSpies.push(vi.spyOn(console, method).mockImplementation(() => {}));
        }
    });
    afterEach(() => {
        setLang('en');
        // 14: nothing this view logged or reported carries message content.
        const logged = JSON.stringify(consoleSpies.map(spy => spy.mock.calls), (_k, v) => (v instanceof Error ? v.message : v));
        expect(logged).not.toContain(SECRET);
        expect(JSON.stringify(reportCriticalActionFailure.mock.calls)).not.toContain(SECRET);
        consoleSpies.splice(0).forEach(spy => spy.mockRestore());
        vi.useRealTimers();
    });

    // Opening from a Ping calls openConversation (D-01); "nothing was sent" means nothing beyond that.
    const beyondOpening = () => callableCalls.filter(call => call.name !== 'openConversation');
    const aiCalls = () => callableCalls.filter(call => call.name !== 'sendMessage' && call.name !== 'deleteChat' && call.name !== 'openConversation');
    function expectNoAiProcessing() {
        expect(aiCalls()).toEqual([]);
        expect(callableCalls.some(call => call.name === 'generateSmartReplies')).toBe(false);
        expect(JSON.stringify(callableCalls.filter(call => call.name !== 'sendMessage'))).not.toContain(SECRET);
        expect(geminiServiceAccess).toEqual([]);
    }

    function incoming(id: string, ms: number, text = SECRET, senderId = 'alice') {
        return messageDoc(id, { senderId, text, ms });
    }
    function quickReplyGroup(renderer: TestRenderer.ReactTestRenderer) {
        return renderer.root.findAll(n => n.type === 'div' && n.props.role === 'group' && n.props['aria-label'] === t('messages.quick_replies_aria'))[0];
    }
    function quickReplies(renderer: TestRenderer.ReactTestRenderer): string[] {
        const group = quickReplyGroup(renderer);
        return group ? group.findAllByType('button').map(b => String(b.props.children)) : [];
    }
    function tapQuickReply(renderer: TestRenderer.ReactTestRenderer, text: string) {
        const btn = quickReplyGroup(renderer).findAllByType('button').find(b => b.props.children === text)!;
        act(() => { btn.props.onClick(); });
    }

    const now = () => Date.now();
    function spotSnap(data: any | null, fromCache = false) {
        return { exists: () => data !== null, data: () => data, metadata: { fromCache } };
    }
    function emitPing(data: any | null, fromCache = false, callIndex = spotSnapshotCalls.length - 1) {
        act(() => { spotSnapshotCalls[callIndex].onNext(spotSnap(data, fromCache)); });
    }
    const livePing = (overrides: any = {}) => ({
        finderId: 'alice', status: 'available', interestedUserId: null, pingMode: 'now', claimState: null,
        reportedAt: now() - 5 * 60_000, expiresAt: now() + 25 * 60_000, ...overrides,
    });

    /** Opens the thread from a Ping, as the map's Message button does, with history loaded. */
    async function openFromPing(pingId: string | null = 'ping-1', history: any[] = []) {
        const renderer = await renderMessages({ activeChatContext: pingContext(), contextPingId: pingId });
        await act(async () => { await flush(); });
        emitChats([chatDoc(pingChatId, ['me', 'alice'], { relatedSpotTitle: 'Spot pinged by Alice' })]);
        await act(async () => { await flush(); });
        emitMessages(messagesSnapshotCalls.length - 1, [...history].reverse(), added(history));
        await act(async () => { await flush(); });
        return renderer;
    }

    // ── Automatic invocation paths (1–6) ──

    it('1 · receiving new messages never invokes an AI service', async () => {
        const renderer = await openFromPing();
        emitPing(livePing());
        for (let i = 0; i < 3; i++) {
            const m = incoming(`in-${i}`, T0 + i * 1000, `${SECRET} #${i}`);
            emitMessages(0, [m], added([m]));
            await act(async () => { await flush(); });
        }
        expect(messageBubbleTexts(renderer)).toHaveLength(3);
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    it('2 · opening a conversation, from a Ping or from the inbox, never invokes an AI service', async () => {
        const fromPing = await openFromPing('ping-1', [incoming('h1', T0)]);
        expect(isInConversationDetail(fromPing)).toBe(true);
        act(() => fromPing.unmount());

        messagesSnapshotCalls = [];
        const fromInbox = await renderMessages();
        emitChats([chatDoc('me_bob', ['me', 'bob'], { lastMessage: SECRET })]);
        await act(async () => { await flush(); });
        openFirstConversation(fromInbox);
        emitMessages(0, [incoming('b1', T0, SECRET, 'bob')], added([incoming('b1', T0, SECRET, 'bob')]));
        await act(async () => { await flush(); });
        expect(messageBubbleTexts(fromInbox)).toEqual([SECRET]);
        expectNoAiProcessing();
        act(() => fromInbox.unmount());
    });

    it('3 · loading historical messages never invokes an AI service', async () => {
        const page = Array.from({ length: 30 }, (_, i) => incoming(`p${29 - i}`, T0 + (29 - i) * 1000)); // newest-first
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        emitMessages(0, page, added([...page].reverse()));
        olderPageAutoDocs = [incoming('old-2', T0 - 2000), incoming('old-1', T0 - 3000)];
        await act(async () => { clickLoadEarlier(renderer); await flush(); });
        expect(olderPageCalls).toHaveLength(1);
        expect(messageBubbleTexts(renderer)).toHaveLength(32);
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    it('4 · re-rendering never invokes an AI service', async () => {
        const renderer = await openFromPing('ping-1', [incoming('h1', T0)]);
        emitPing(livePing());
        const props = { user: { id: 'me', blockedUsers: [] }, activeChatContext: pingContext(), contextPingId: 'ping-1', onBack: () => {} };
        for (let i = 0; i < 5; i++) {
            await act(async () => { renderer.update(React.createElement(MessagesView, { ...props })); await flush(); });
        }
        // The same snapshot delivered again (a listener re-emit) is also inert.
        emitMessages(0, [incoming('h1', T0)], [{ type: 'modified', doc: incoming('h1', T0) }]);
        await act(async () => { await flush(); });
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    it('5 · switching conversations never invokes an AI service', async () => {
        const renderer = await renderMessages();
        emitChats([
            chatDoc('me_alice', ['me', 'alice'], { lastMessageTimestampMs: T0 + 1000 }),
            chatDoc('me_bob', ['me', 'bob'], { lastMessageTimestampMs: T0 }),
        ]);
        await act(async () => { await flush(); });
        for (let round = 0; round < 2; round++) {
            for (const index of [0, 1]) {
                openConversationAt(renderer, index);
                const m = incoming(`r${round}-${index}`, T0 + round * 10 + index, SECRET, index === 0 ? 'alice' : 'bob');
                emitMessages(messagesSnapshotCalls.length - 1, [m], added([m]));
                await act(async () => { await flush(); });
                goBackToInbox(renderer);
            }
        }
        expect(messagesSnapshotCalls.length).toBe(4);
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    it('6 · reconnects, listener re-subscriptions and send retries never invoke an AI service', async () => {
        let failNext = true;
        callableImpl = async (name) => {
            if (name === 'sendMessage' && failNext) {
                failNext = false;
                throw Object.assign(new Error('network'), { code: 'functions/unavailable' });
            }
            return { data: { success: true } };
        };
        const renderer = await renderMessages();
        emitChats([chatDoc('me_alice', ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        const first = incoming('c1', T0);
        emitMessages(0, [first], added([first]));
        await act(async () => { await flush(); });

        // Reconnect: leave and re-enter, which re-attaches the realtime listener and replays history.
        goBackToInbox(renderer);
        openFirstConversation(renderer);
        emitMessages(messagesSnapshotCalls.length - 1, [first], added([first]));
        await act(async () => { await flush(); });
        // The conversations list re-emits after a reconnect.
        emitChats([chatDoc('me_alice', ['me', 'alice'], { lastMessage: SECRET })]);
        await act(async () => { await flush(); });

        // A failed send, then a manual retry.
        await typeAndSend(renderer, 'Fictional reply one');
        await act(async () => { clickSendAction(renderer, 'messages.check_again'); await flush(); });
        await act(async () => { clickSendAction(renderer, 'messages.retry'); await flush(); });
        expect(beyondOpening().map(call => call.name)).toEqual(['sendMessage', 'sendMessage']);
        expect(beyondOpening()[1].payload.clientRequestId).toBe(beyondOpening()[0].payload.clientRequestId);
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    // ── Approved local quick replies (7–12) ──

    it('7 · shows the approved replies for each supported stage, and none without a known stage', async () => {
        const cases: Array<[string, any, string[]]> = [
            ['before', livePing(), ['Is the spot still available?', 'When are you leaving?', 'Which car?']],
            ['claim', livePing({ status: 'interested', interestedUserId: 'me', claimState: 'heading' }), ['On my way!', "I'm nearby.", 'Which car?']],
            ['arrived', livePing({ status: 'interested', interestedUserId: 'me', claimState: 'arrived_pending_outcome' }), ['Which car?', 'Thanks!']],
        ];
        for (const [, data, expected] of cases) {
            spotSnapshotCalls = [];
            messagesSnapshotCalls = [];
            const renderer = await openFromPing();
            expect(spotSnapshotCalls).toHaveLength(1);
            expect(spotSnapshotCalls[0].path).toEqual(['spots', 'ping-1']);
            expect(spotSnapshotCalls[0].options).toEqual({ includeMetadataChanges: true });
            expect(quickReplies(renderer)).toEqual([]); // nothing before the Ping is known
            emitPing(data);
            expect(quickReplies(renderer)).toEqual(expected);
            act(() => renderer.unmount());
            expect(spotSnapshotCalls[0].unsubscribed).toBe(true);
        }

        // Reserved for later: uses the Ping's own leave time, not anything from the messages.
        spotSnapshotCalls = [];
        messagesSnapshotCalls = [];
        const leave = new Date(now() + 40 * 60_000);
        const reserved = await openFromPing();
        emitPing(livePing({ status: 'interested', interestedUserId: 'me', pingMode: 'later', claimState: 'committed', reportedAt: leave.getTime(), expiresAt: leave.getTime() + 30 * 60_000 }));
        const time = leave.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
        expect(quickReplies(reserved)).toEqual([`Still leaving at ${time}?`, 'See you then!', 'Which car?']);
        act(() => reserved.unmount());

        // Inbox-opened threads have no Ping (conversations are per pair): no replies, no Ping read.
        spotSnapshotCalls = [];
        messagesSnapshotCalls = [];
        const inbox = await renderMessages();
        emitChats([chatDoc(pingChatId, ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(inbox);
        emitMessages(0, [], []);
        await act(async () => { await flush(); });
        expect(spotSnapshotCalls).toEqual([]);
        expect(quickReplies(inbox)).toEqual([]);
        act(() => inbox.unmount());

        // Opened from a Ping without an id (an older entry point): no replies.
        spotSnapshotCalls = [];
        messagesSnapshotCalls = [];
        const noId = await openFromPing(null);
        expect(spotSnapshotCalls).toEqual([]);
        expect(quickReplies(noId)).toEqual([]);
        act(() => noId.unmount());
        expectNoAiProcessing();
    });

    it('7 · the sharer sees share replies, then share-claimed replies once this driver claims', async () => {
        const renderer = await openFromPing();
        emitPing(livePing({ finderId: 'me' }));
        expect(quickReplies(renderer)).toEqual(['Leaving soon.', "I'm still here.", 'Thanks!']);
        emitPing(livePing({ finderId: 'me', status: 'interested', interestedUserId: 'alice', claimState: 'heading' }));
        expect(quickReplies(renderer)).toEqual(["I'm still here.", 'Which car?', 'Thanks!']);
        // Ended Ping (deleted), stale cache, or an unreadable Ping: replies disappear.
        emitPing(null);
        expect(quickReplies(renderer)).toEqual([]);
        emitPing(livePing({ finderId: 'me' }), true);
        expect(quickReplies(renderer)).toEqual([]);
        emitPing(livePing({ finderId: 'me' }));
        expect(quickReplies(renderer)).toHaveLength(3);
        act(() => { spotSnapshotCalls[0].onError!(Object.assign(new Error('denied'), { code: 'permission-denied' })); });
        expect(quickReplies(renderer)).toEqual([]);
        act(() => renderer.unmount());
    });

    it('8, 9 · a tap fills the empty box and focuses it; nothing is sent until Send', async () => {
        const renderer = await openFromPing();
        emitPing(livePing({ status: 'interested', interestedUserId: 'me', claimState: 'heading' }));
        expect(getMessageInput(renderer).props.value).toBe('');
        tapQuickReply(renderer, 'On my way!');
        await act(async () => { await flush(); });
        expect(getMessageInput(renderer).props.value).toBe('On my way!');
        expect(scrollMock.focus).toHaveBeenCalled();
        expect(beyondOpening()).toEqual([]);
        // q-filled / q-typing: with text in the box the replies step aside, so nothing can overwrite it.
        expect(quickReplyGroup(renderer)).toBeUndefined();
        typeDraft(renderer, 'On my way! Blue car');
        expect(quickReplyGroup(renderer)).toBeUndefined();
        expect(beyondOpening()).toEqual([]);
        act(() => renderer.unmount());
    });

    it('8 · replies are hidden while the driver types and return when the box is empty', async () => {
        const renderer = await openFromPing();
        emitPing(livePing());
        typeDraft(renderer, 'Is it the');
        expect(quickReplyGroup(renderer)).toBeUndefined();
        typeDraft(renderer, '');
        expect(quickReplies(renderer)).toHaveLength(3);
        act(() => renderer.unmount());
    });

    it('10 · manual composition and sending still work, including after a quick reply', async () => {
        const renderer = await openFromPing();
        emitPing(livePing());
        await typeAndSend(renderer, 'Fictional manual message');
        tapQuickReply(renderer, 'Which car?');
        await act(async () => { getSendButton(renderer).props.onClick(); await flush(); });
        expect(beyondOpening().map(call => call.name)).toEqual(['sendMessage', 'sendMessage']);
        expect(beyondOpening().map(call => call.payload)).toEqual([
            expect.objectContaining({ chatId: pingChatId, text: 'Fictional manual message' }),
            expect.objectContaining({ chatId: pingChatId, text: 'Which car?' }),
        ]);
        expect(getMessageInput(renderer).props.value).toBe('');
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    it('11 · Spanish shows the approved Spanish replies and fills the box in Spanish', async () => {
        setLang('es');
        const renderer = await openFromPing();
        emitPing(livePing());
        expect(quickReplyGroup(renderer).props['aria-label']).toBe('Respuestas rápidas. Al tocar una se escribe en el cuadro; no se envía hasta que toques Enviar.');
        expect(quickReplies(renderer)).toEqual(['¿Sigue disponible el lugar?', '¿A qué hora te vas?', '¿Cuál es tu carro?']);
        tapQuickReply(renderer, '¿Cuál es tu carro?');
        expect(getMessageInput(renderer).props.value).toBe('¿Cuál es tu carro?');
        expect(beyondOpening()).toEqual([]);
        act(() => renderer.unmount());
    });

    it('12 · existing send restrictions still apply, and replies hide while a failure is shown', async () => {
        callableImpl = async (name) => {
            if (name === 'sendMessage') throw Object.assign(new Error('Messages cannot include contact details.'), { code: 'functions/invalid-argument' });
            return { data: { success: true } };
        };
        const renderer = await openFromPing();
        emitPing(livePing());
        tapQuickReply(renderer, 'Which car?');
        await act(async () => { getSendButton(renderer).props.onClick(); await flush(); });
        // Server-side moderation still refuses; the draft is kept and the failure shows.
        expect(beyondOpening().map(call => call.name)).toEqual(['sendMessage']);
        expect(getMessageInput(renderer).props.value).toBe('Which car?');
        expect(renderer.root.findAll(n => n.props.role === 'alert')).toHaveLength(1);
        typeDraft(renderer, '');
        expect(quickReplyGroup(renderer)).toBeUndefined(); // failure visible: no replies

        // Rate limit: same banner path, same rule.
        callableImpl = async () => { throw Object.assign(new Error('slow'), { code: 'functions/resource-exhausted' }); };
        typeDraft(renderer, 'Fictional second try');
        await act(async () => { getSendButton(renderer).props.onClick(); await flush(); });
        typeDraft(renderer, '');
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.rate_limited'))).toHaveLength(1);
        expect(quickReplyGroup(renderer)).toBeUndefined();

        // Empty or whitespace text is never sent, from the box or anywhere else.
        typeDraft(renderer, '   ');
        expect(getSendButton(renderer).props.disabled).toBe(true);
        expect(beyondOpening().map(call => call.name)).toEqual(['sendMessage', 'sendMessage']);
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    it('12 · replies wait for the conversation to load and never appear for a pair that is not this Ping’s', async () => {
        // Ping shared by someone else entirely: the thread with alice gets no replies.
        const renderer = await openFromPing();
        emitPing(livePing({ finderId: 'carol' }));
        expect(quickReplies(renderer)).toEqual([]);
        act(() => renderer.unmount());

        // Before the first messages snapshot lands, nothing is offered.
        spotSnapshotCalls = [];
        messagesSnapshotCalls = [];
        const loading = await renderMessages({ activeChatContext: pingContext(), contextPingId: 'ping-1' });
        await act(async () => { await flush(); });
        emitChats([chatDoc(pingChatId, ['me', 'alice'])]);
        await act(async () => { await flush(); });
        emitPing(livePing());
        expect(quickReplies(loading)).toEqual([]);
        emitMessages(messagesSnapshotCalls.length - 1, [], []);
        await act(async () => { await flush(); });
        expect(quickReplies(loading)).toHaveLength(3);
        act(() => loading.unmount());
    });

    // ── Temporary Ping bridge boundaries (until WP-50) ──

    it('bridge · no Ping read without an explicit Ping from the entry point, never inferred from the other driver', async () => {
        // A Ping id without a Ping-opened chat context (e.g. an inbox entry) is ignored.
        const renderer = await renderMessages({ contextPingId: 'ping-1' });
        emitChats([chatDoc(pingChatId, ['me', 'alice'])]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        emitMessages(0, [], []);
        await act(async () => { await flush(); });
        expect(spotSnapshotCalls).toEqual([]);
        expect(quickReplies(renderer)).toEqual([]);
        act(() => renderer.unmount());
    });

    it('bridge · reads only spots/{the explicit Ping}, keeps no location, and hides replies for an invalid Ping', async () => {
        const renderer = await openFromPing('ping-1');
        expect(spotSnapshotCalls.map(call => call.path)).toEqual([['spots', 'ping-1']]);
        emitPing(livePing({ lat: 40.81, lng: -73.95, address: 'Fictional Address 1', finderName: 'Fictional Name' }));
        expect(quickReplies(renderer)).toHaveLength(3);
        expect(JSON.stringify(renderer.toJSON())).not.toMatch(/Fictional Address 1|40\.81|-73\.95|Fictional Name/);
        emitPing(livePing({ status: 'paused' }));
        expect(quickReplies(renderer)).toEqual([]);
        emitPing(livePing({ expiresAt: undefined }));
        expect(quickReplies(renderer)).toEqual([]);
        emitPing(livePing({ expiresAt: now() - 1000 }));
        expect(quickReplies(renderer)).toEqual([]);
        act(() => renderer.unmount());
    });

    it('bridge · a new Ping context unsubscribes the old one, and the old listener can no longer populate the thread', async () => {
        const renderer = await openFromPing('ping-1');
        emitPing(livePing(), false, 0);
        expect(quickReplies(renderer)).toEqual(['Is the spot still available?', 'When are you leaving?', 'Which car?']);
        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'me', blockedUsers: [] }, activeChatContext: pingContext(), contextPingId: 'ping-2', onBack: () => {},
            }));
            await flush();
        });
        expect(spotSnapshotCalls[0].unsubscribed).toBe(true);
        expect(spotSnapshotCalls[1].path).toEqual(['spots', 'ping-2']);
        expect(quickReplies(renderer)).toEqual([]); // nothing until ping-2 is known
        // A late result from the old Ping's listener is ignored.
        emitPing(livePing({ status: 'interested', interestedUserId: 'me', claimState: 'arrived_pending_outcome' }), false, 0);
        expect(quickReplies(renderer)).toEqual([]);
        emitPing(livePing({ status: 'interested', interestedUserId: 'me', claimState: 'heading' }), false, 1);
        expect(quickReplies(renderer)).toEqual(['On my way!', "I'm nearby.", 'Which car?']);
        act(() => renderer.unmount());
        expect(spotSnapshotCalls[1].unsubscribed).toBe(true);
    });

    it('bridge · switching account (sign-out then another sign-in) unsubscribes, and a late result shows nothing', async () => {
        // App leaves Messages on sign-out (unmount; covered below). An account
        // change while Messages stays mounted must also drop the old context.
        const renderer = await openFromPing('ping-1');
        emitPing(livePing(), false, 0);
        expect(quickReplies(renderer)).toHaveLength(3);
        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'account-b', blockedUsers: [] }, activeChatContext: pingContext(), contextPingId: 'ping-1', onBack: () => {},
            }));
            await flush();
        });
        expect(spotSnapshotCalls[0].unsubscribed).toBe(true);
        // Let account-b's own thread with alice fully load first.
        emitChats([chatDoc('account-b_alice', ['account-b', 'alice'])]);
        await act(async () => { await flush(); });
        emitMessages(messagesSnapshotCalls.length - 1, [], []);
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(true);
        // The previous account's listener delivers late: it must not populate this thread.
        emitPing(livePing({ status: 'interested', interestedUserId: 'account-b', claimState: 'arrived_pending_outcome' }), false, 0);
        expect(quickReplyGroup(renderer)).toBeUndefined();
        // Only account-b's own read of the explicit Ping counts.
        expect(spotSnapshotCalls).toHaveLength(2);
        emitPing(livePing(), false, 1);
        expect(quickReplies(renderer)).toEqual(['Is the spot still available?', 'When are you leaving?', 'Which car?']);
        expect(callableCalls.filter(call => call.name === 'sendMessage')).toEqual([]);
        act(() => renderer.unmount());
    });

    it('bridge · leaving Messages unsubscribes; a result arriving afterwards is ignored', async () => {
        const renderer = await openFromPing('ping-1');
        act(() => renderer.unmount());
        expect(spotSnapshotCalls[0].unsubscribed).toBe(true);
        expect(() => emitPing(livePing(), false, 0)).not.toThrow();
        expect(() => act(() => { spotSnapshotCalls[0].onError!(new Error('late')); })).not.toThrow();
    });

    it('bridge · a far-off Ping time never overflows the re-check timer (no render loop)', async () => {
        const renderer = await openFromPing('ping-1');
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
        emitPing(livePing({ pingMode: 'later', reportedAt: now() + 40 * 24 * 60 * 60_000, expiresAt: now() + 41 * 24 * 60 * 60_000 }));
        await act(async () => { await flush(); });
        const delays = timeoutSpy.mock.calls.map(call => Number(call[1] ?? 0));
        timeoutSpy.mockRestore();
        expect(delays.length).toBeGreaterThan(0);
        expect(delays.length).toBeLessThan(10);
        expect(Math.max(...delays)).toBeLessThanOrEqual(60 * 60_000);
        expect(quickReplies(renderer)).toHaveLength(3); // still "before": a later Ping can be claimed
        act(() => renderer.unmount());
    });

    // ── Scope correction: the Ping belongs only to the thread opened from it ──

    /** The same pair reopened from the inbox, with its history loaded. */
    async function reopenFromInbox(renderer: TestRenderer.ReactTestRenderer, index = 0) {
        openConversationAt(renderer, index);
        emitMessages(messagesSnapshotCalls.length - 1, [], []);
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(true);
    }
    async function expectPingReleased(renderer: TestRenderer.ReactTestRenderer) {
        // No new Ping read, the original listener is closed, and a late delivery
        // from it (a claim by this driver) populates nothing.
        expect(spotSnapshotCalls).toHaveLength(1);
        expect(spotSnapshotCalls[0].unsubscribed).toBe(true);
        emitPing(livePing({ status: 'interested', interestedUserId: 'me', claimState: 'heading' }), false, 0);
        act(() => { spotSnapshotCalls[0].onError!(Object.assign(new Error('late'), { code: 'unavailable' })); });
        await act(async () => { await flush(); });
        expect(quickReplyGroup(renderer)).toBeUndefined();
        // Ordinary manual messaging still works in the reopened thread.
        await typeAndSend(renderer, 'Fictional: manual note');
        expect(callableCalls.filter(c => c.name === 'sendMessage')).toHaveLength(1);
        expectNoAiProcessing();
    }
    async function typeAndSend(renderer: TestRenderer.ReactTestRenderer, text: string) {
        const input = getMessageInput(renderer);
        act(() => { input.props.onChange({ target: { value: text } }); });
        await act(async () => { clickButtonWithAriaLabel(renderer, t('messages.send_aria')); await flush(); });
    }
    async function openFromPingWithReplies() {
        const renderer = await openFromPing('ping-1', [incoming('h1', T0)]);
        emitPing(livePing());
        await act(async () => { await flush(); });
        expect(quickReplies(renderer)).toEqual(['Is the spot still available?', 'When are you leaving?', 'Which car?']);
        return renderer;
    }

    it('scope · remote removal: the same pair reopened from the inbox inherits no Ping', async () => {
        const renderer = await openFromPingWithReplies();
        emitChats([]); // the other driver removed the conversation
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(false);
        emitChats([chatDoc(pingChatId, ['me', 'alice'])]); // they write again: same pair, same chat id
        await act(async () => { await flush(); });
        await reopenFromInbox(renderer);
        await expectPingReleased(renderer);
        act(() => renderer.unmount());
    });

    it('scope · local deletion: the same pair reopened from the inbox inherits no Ping', async () => {
        const renderer = await openFromPingWithReplies();
        openDeleteConfirm(renderer);
        await act(async () => { clickButtonWithText(renderer, 'Delete'); await flush(); });
        expect(callableCalls.filter(c => c.name === 'deleteChat')).toHaveLength(1);
        expect(isInConversationDetail(renderer)).toBe(false);
        emitChats([chatDoc(pingChatId, ['me', 'alice'])]);
        await act(async () => { await flush(); });
        await reopenFromInbox(renderer);
        await expectPingReleased(renderer);
        act(() => renderer.unmount());
    });

    it('scope · blocking: the same pair reopened later from the inbox inherits no Ping', async () => {
        const renderer = await openFromPingWithReplies();
        clickButtonWithAriaLabel(renderer, t('messages.menu_aria'));
        await act(async () => { clickButtonWithText(renderer, t('messages.block_user')); });
        await act(async () => { clickButtonWithText(renderer, t('messages.block_confirm')); await flush(); });
        expect(isInConversationDetail(renderer)).toBe(false);
        // Unblocked again (the mock keeps blockedUsers empty), the thread is in the inbox.
        emitChats([chatDoc(pingChatId, ['me', 'alice'])]);
        await act(async () => { await flush(); });
        await reopenFromInbox(renderer);
        await expectPingReleased(renderer);
        act(() => renderer.unmount());
    });

    it('scope · switching to another conversation and back keeps the Ping released; a new Ping tap starts afresh', async () => {
        const renderer = await openFromPingWithReplies();
        emitChats([]);
        await act(async () => { await flush(); });
        emitChats([
            chatDoc(pingChatId, ['me', 'alice'], { lastMessageTimestampMs: T0 + 2000 }),
            chatDoc('bob_me', ['me', 'bob'], { lastMessageTimestampMs: T0 + 1000 }),
        ]);
        await act(async () => { await flush(); });
        await reopenFromInbox(renderer, 1); // Bob
        expect(quickReplyGroup(renderer)).toBeUndefined();
        emitChats([chatDoc(pingChatId, ['me', 'alice'], { lastMessageTimestampMs: T0 + 2000 })]); // Bob's thread removed
        await act(async () => { await flush(); });
        expect(isInConversationDetail(renderer)).toBe(false);
        await reopenFromInbox(renderer, 0); // back to Alice
        expect(spotSnapshotCalls).toHaveLength(1);
        expect(quickReplyGroup(renderer)).toBeUndefined();
        // A new explicit Ping tap is a new entry: it reads that Ping and shows its stage.
        await act(async () => {
            renderer.update(React.createElement(MessagesView, {
                user: { id: 'me', blockedUsers: [] }, activeChatContext: pingContext(), contextPingId: 'ping-1', onBack: () => {},
            }));
            await flush();
        });
        expect(spotSnapshotCalls).toHaveLength(2);
        emitPing(livePing({ status: 'interested', interestedUserId: 'me', claimState: 'heading' }), false, 1);
        expect(quickReplies(renderer)).toEqual(['On my way!', "I'm nearby.", 'Which car?']);
        expectNoAiProcessing();
        expect(callableCalls.filter(c => c.name === 'sendMessage')).toEqual([]);
        act(() => renderer.unmount());
    });

    it('scope · an account change releases the Ping entry, also when the first account returns', async () => {
        const ctx = pingContext();
        const renderer = await renderMessages({ activeChatContext: ctx, contextPingId: 'ping-1' });
        await act(async () => { await flush(); });
        emitChats([chatDoc(pingChatId, ['me', 'alice'])]);
        await act(async () => { await flush(); });
        emitMessages(messagesSnapshotCalls.length - 1, [], []);
        await act(async () => { await flush(); });
        emitPing(livePing(), false, 0);
        expect(quickReplies(renderer)).toHaveLength(3);
        for (const id of ['account-b', 'me']) {
            await act(async () => {
                renderer.update(React.createElement(MessagesView, {
                    user: { id, blockedUsers: [] }, activeChatContext: ctx, contextPingId: 'ping-1', onBack: () => {},
                }));
                await flush();
            });
            emitChats([chatDoc([id, 'alice'].sort().join('_'), [id, 'alice'])]);
            await act(async () => { await flush(); });
            if (isInConversationDetail(renderer)) emitMessages(messagesSnapshotCalls.length - 1, [], []);
            await act(async () => { await flush(); });
            emitPing(livePing({ status: 'interested', interestedUserId: id, claimState: 'heading' }), false, 0);
            expect(quickReplyGroup(renderer)).toBeUndefined();
        }
        expect(spotSnapshotCalls).toHaveLength(1);
        expect(spotSnapshotCalls[0].unsubscribed).toBe(true);
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    it('scope · a contradictory Ping state in the thread shows no replies, and a valid one still does', async () => {
        const renderer = await openFromPingWithReplies();
        for (const bad of [
            livePing({ interestedUserId: 'me' }), // available, but names this driver
            livePing({ status: 'interested', interestedUserId: null, claimState: 'heading' }),
            livePing({ status: 'interested', interestedUserId: 'me', claimState: 'weird' }),
            livePing({ claimState: 'arrived_pending_outcome', interestedUserId: 'me' }), // arrival without a claim
            livePing({ pingMode: 'later', reportedAt: now() + 60 * 60_000, expiresAt: now() + 30 * 60_000 }),
        ]) {
            emitPing(bad);
            expect(quickReplyGroup(renderer)).toBeUndefined();
        }
        emitPing(livePing({ status: 'interested', interestedUserId: 'me', claimState: 'arrived_pending_outcome' }));
        expect(quickReplies(renderer)).toEqual(['Which car?', 'Thanks!']);
        expectNoAiProcessing();
        act(() => renderer.unmount());
    });

    it('14 · no new persistence holds message content', async () => {
        const renderer = await openFromPing('ping-1', [incoming('h1', T0)]);
        emitPing(livePing());
        tapQuickReply(renderer, 'Which car?');
        const stored: string[] = [];
        for (const key of ['lastReadChat_' + JSON.stringify(['me', pingChatId])]) stored.push(String(localStorage.getItem(key)));
        expect(stored.join('')).not.toContain(SECRET);
        act(() => renderer.unmount());
    });
});

describe('MessagesView — safety: block, restriction and report', () => {
    async function openThread(extra: Record<string, any> = {}) {
        const renderer = await renderMessages();
        const base = chatDoc('alice_me', ['me', 'alice']);
        emitChats([{ id: base.id, data: () => ({ ...base.data(), ...extra }) }]);
        await act(async () => { await flush(); });
        openFirstConversation(renderer);
        const doc = messageDoc('m1', { senderId: 'alice', text: 'rude words', ms: T0 });
        emitMessages(messagesSnapshotCalls.length - 1, [doc], [{ type: 'added', doc }]);
        return renderer;
    }
    const openReport = async (renderer: TestRenderer.ReactTestRenderer) => {
        clickButtonWithAriaLabel(renderer, t('messages.menu_aria'));
        await act(async () => { clickButtonWithText(renderer, t('messages.report_user')); });
        await act(async () => { clickButtonWithText(renderer, t('messages.report_spam')); });
    };
    const reportCalls = () => callableCalls.filter(c => c.name === 'submitReport');

    it('a restricted conversation stays readable but has no composer', async () => {
        const renderer = await openThread({ restrictedAt: tsAt(T0) });
        expect(renderer.root.findAllByType('input')).toHaveLength(0);
        expect(renderer.root.findAllByType('textarea')).toHaveLength(0);
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === t('messages.closed_title'))).toHaveLength(1);
        expect(renderer.root.findAll(n => n.type === 'p' && n.props.children === 'rude words')).toHaveLength(1);
    });

    it('newly selected messages are reviewed before they are sent, then go by id with their preview hash', async () => {
        callableCalls = [];
        const renderer = await openThread();
        await openReport(renderer);
        await act(async () => { clickButtonWithText(renderer, t('messages.report_select')); });
        await act(async () => { renderer.root.findAll(n => n.type === 'input' && n.props.type === 'checkbox')[0].props.onChange(); });
        await act(async () => { clickButtonWithText(renderer, t('messages.report_send')); await flush(); });
        expect(reportCalls()).toHaveLength(0);
        await act(async () => { clickButtonWithText(renderer, t('messages.report_send')); await flush(); await new Promise(r => setTimeout(r, 20)); });
        expect(reportCalls()).toHaveLength(1);
        expect(reportCalls()[0].payload).toMatchObject({
            targetUid: 'alice', conversationId: 'alice_me', reason: 'Spam', selectedMessageIds: ['m1'],
            previewHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
        expect(JSON.stringify(reportCalls()[0].payload)).not.toContain('rude words');
    });
});
