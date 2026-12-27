import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { resolveMessagesAndroidBack } from '../utils/androidBackNavigation';
import { AccessibleModal } from '../components/AccessibleModal';
import { InlineLoader, SectionLoader } from '../components/LoadingScreen';
import { Send, ChevronLeft, MoreVertical, ArrowLeft, MapPin, MessageSquare, CheckCheck, Lock, WifiOff } from 'lucide-react';
import { collection, query, where, onSnapshot, doc, setDoc, orderBy, getDoc, getDocs, getDocFromServer, limit, startAfter, arrayUnion } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { getApp } from 'firebase/app';
import { db } from '../firebase';
import { fetchPublicProfile } from '../utils/publicProfile';
import { classifyMessage } from '../utils/messageModeration';
import { ReportSheet } from '../components/ReportSheet';
import { canStartNewRequest, conversationEvents, conversationPingStatus, conversationStatusKey, eventLabelKey, isConversationClosed, isConversationEnded, splitEventsAtDaySeparator } from '../utils/conversationView';
import { reportCriticalActionFailure } from '../utils/errorReporting';
import { chatIdForPair, chatShellCreatePayload, chatShellMatchesPair, ensureChatShell } from '../utils/chatShell';
import { QUICK_REPLY_KEYS, quickReplyStageForPing, toQuickReplyPing, type QuickReplyPing } from '../utils/messageQuickReplies';
import { getNextPingPhaseBoundary, timestampToMillis } from '../utils/pingLifecycle';
import { markBlockedConversations } from '../utils/markBlockedConversations';
import { CACHED_MESSAGES_PER_CONVERSATION, clearMessageStores, isRefusal, readMessageStore, writeMessageStore, type PendingSend } from '../utils/messageStore';
import { LoadFailure, PendingBubble, PingContextCard, ThreadStatusLine } from '../components/MessageThreadParts';
import { t, useLang } from '../i18n';
import { AppView } from '../types';
import { NavigationBar } from './street-parking/NavigationBar';
import { notifyChatRead } from './street-parking/useUnreadMessages';
import { chatReadMarkerKey } from '../utils/chatReadMarker';

export type MessagesAndroidBackHandle = {
  handleAndroidBack: () => void;
};

interface MessagesViewProps {
  user: any;
  activeChatContext: { userId: string; context: string } | null;
  /**
   * The Ping a conversation was opened from (with activeChatContext). Used only to
   * choose which local quick replies apply (Messages D-04).
   */
  contextPingId?: string | null;
  onBack: () => void;
  setView?: (view: AppView) => void;
  unreadMessagesCount?: number;
  pendingUpdatesCount?: number;
  /** Opens the Ping a conversation is about on the map. */
  onViewPing?: (pingId: string) => void;
  /** Optional ref so App can mirror visible Messages Back for Android system Back. */
  androidBackRef?: React.MutableRefObject<MessagesAndroidBackHandle | null>;
}

// Realtime window size for the newest messages in an open conversation —
// older history is loaded explicitly via loadOlderMessages(). Current
// production p90 is 7 messages/chat, so 30 comfortably covers virtually
// every conversation today while bounding initial read/render cost as
// conversations age. Not user-configurable.
const MESSAGE_PAGE_SIZE = 30;
// Longest wait before re-checking a Ping's quick-reply stage (see the phase-boundary timer).
const QUICK_REPLY_RECHECK_MAX_MS = 60 * 60_000;
// sendMessage refuses longer text; the counter appears near the limit.
const MESSAGE_MAX_LENGTH = 1000;
const MESSAGE_COUNTER_FROM = 900;
// A block that the server has not answered by then is reported as unconfirmed.
const BLOCK_CONFIRM_MS = 8_000;

const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

const newMessageId = () => (typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID()
  : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

// Only the server writes a per-Ping chat (Rules refuse `kind` from a client), so only its
// subtitle is shown. In a two-person chat it is free text from whichever app created the chat.
const trustedSubtitle = (conv: any): string => (conv.kind === 'ping' && conv.relatedSpotTitle) || '';

// Firestore documents come back with Timestamps; the offline copy keeps millis.
const cacheConversation = (conv: any) => ({
  id: conv.id, kind: conv.kind, participants: conv.participants, members: conv.members,
  otherUserId: conv.otherUser.id, lastMessage: conv.lastMessage, at: conv.lastMessageTimestamp.getTime(),
  lastSenderId: conv.lastSenderId, relatedSpotTitle: conv.relatedSpotTitle, pingId: conv.pingId,
  sharerId: conv.sharerId, driverId: conv.driverId, state: conv.state, endReason: conv.endReason,
  attempt: conv.attempt, repeat: !!conv.repeat, startedBy: conv.startedBy, restrictedAt: !!conv.restrictedAt,
  events: conversationEvents(conv).map(event => ({ id: event.id, kind: event.kind, at: event.at.getTime() })),
});
const cachedConversation = ({ otherUserId, at, ...conv }: any) => ({
  ...conv, otherUser: { id: otherUserId }, lastMessageTimestamp: new Date(at), unreadCount: 0,
  // A copy saved by an earlier build can still hold client-written text.
  relatedSpotTitle: trustedSubtitle(conv),
});

const conversationDraftKey = (userId: string, conversationId: string) =>
  JSON.stringify([userId, conversationId]);

// Prepending older history must not visually yank the viewport — restoring
// scrollTop to the same point in the (now taller) content preserves the
// reader's position. Exported as a pure function so the formula itself can
// be pinned directly without simulating a fake browser layout.
export function computeRestoredScrollTop(prevScrollTop: number, prevScrollHeight: number, newScrollHeight: number): number {
  return prevScrollTop + (newScrollHeight - prevScrollHeight);
}

// Calendar-day distance, rounded so a DST day (23h/25h) still counts as one.
function daysBetween(earlier: Date, later: Date): number {
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((start(later) - start(earlier)) / 86_400_000);
}

// Inbox row stamp: a time today, "Yesterday", a weekday this week, else a date.
// A bare "07:58 PM" on a day-old thread read as today.
export function formatThreadTime(d: Date, now: Date, locale: string, yesterday: string): string {
  const days = daysBetween(d, now);
  if (days <= 0) return d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  if (days === 1) return yesterday;
  if (days < 7) return d.toLocaleDateString(locale, { weekday: 'short' });
  return d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
}

export function formatDayLabel(d: Date, now: Date, locale: string, today: string, yesterday: string): string {
  const days = daysBetween(d, now);
  if (days <= 0) return today;
  if (days === 1) return yesterday;
  if (days < 7) return d.toLocaleDateString(locale, { weekday: 'long' });
  return d.toLocaleDateString(locale, d.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
}

// Consecutive messages from one side within a few minutes on the same day read
// as one burst: tighter spacing, one timestamp at the end of the burst.
const GROUP_GAP_MS = 5 * 60_000;
export function groupThread<T extends { isMe: boolean; timestamp: Date }>(msgs: T[]) {
  const joins = (a: T | undefined, b: T | undefined) => !!a && !!b && a.isMe === b.isMe
    && daysBetween(a.timestamp, b.timestamp) === 0
    && b.timestamp.getTime() - a.timestamp.getTime() <= GROUP_GAP_MS;
  return msgs.map((msg, i) => ({
    msg,
    newDay: i === 0 || daysBetween(msgs[i - 1].timestamp, msg.timestamp) !== 0,
    startsGroup: !joins(msgs[i - 1], msg),
    endsGroup: !joins(msg, msgs[i + 1]),
  }));
}

const avatarGradients = [
  'linear-gradient(135deg,#1e3a5f,#1e40af)',
  'linear-gradient(135deg,#1a2e1a,#14532d)',
  'linear-gradient(135deg,#2e1a2e,#581c87)',
  'linear-gradient(135deg,#3b2a1a,#92400e)',
];

const Avatar: React.FC<{ name: string; url?: string | null; size: number; radius: number }> = ({ name, url, size, radius }) => {
  const initial = name.charAt(0).toUpperCase();
  return (
    <span
      className="pq-avatar"
      style={{ width: size, height: size, borderRadius: radius, fontSize: size * 0.38, background: avatarGradients[initial.charCodeAt(0) % avatarGradients.length] }}
      aria-hidden="true"
    >
      {url ? <img src={url} alt="" className="w-full h-full object-cover" /> : initial}
    </span>
  );
};

export const MessagesView: React.FC<MessagesViewProps> = ({
  user, activeChatContext, contextPingId: contextPingIdProp = null, onBack, setView, unreadMessagesCount = 0, pendingUpdatesCount = 0,
  onViewPing, androidBackRef,
}) => {
  const lang = useLang();
  const locale = lang === 'es' ? 'es-US' : 'en-US';
  const [conversations, setConversations] = useState<any[]>([]);
  // Never seed this from activeChatContext: a Ping-opened NEW chat has no
  // parent document yet, and the messages listener (effect 3) would attach
  // against a nonexistent chats/{chatId} and receive permission-denied.
  // initChat confirms/creates the shell first, then sets the id.
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);

  // Expose Android system-Back handling that mirrors the visible Back controls.
  useEffect(() => {
    if (!androidBackRef) return;
    androidBackRef.current = {
      handleAndroidBack: () => {
        const action = resolveMessagesAndroidBack({
          activeConversationId,
          openedFromPing: Boolean(activeChatContext),
        });
        if (action === 'closeThread') {
          setActiveConversationId(null);
          return;
        }
        onBack();
      },
    };
    return () => {
      androidBackRef.current = null;
    };
  }, [androidBackRef, activeConversationId, activeChatContext, onBack]);

  const [messages, setMessages] = useState<any[]>([]);
  const accountSessionRef = useRef({ userId: user?.id ?? null, token: Symbol('account-session') });
  useLayoutEffect(() => {
    const nextUserId = user?.id ?? null;
    if (accountSessionRef.current.userId !== nextUserId) {
      accountSessionRef.current = { userId: nextUserId, token: Symbol('account-session') };
    }
    return () => {
      accountSessionRef.current = { userId: null, token: Symbol('account-session') };
    };
  }, [user?.id]);
  // Drafts and unconfirmed sends survive leaving Messages, per account (F-06).
  const [drafts, setDrafts] = useState(() => readMessageStore(user?.id).drafts);
  const draftRevisionRef = useRef(Date.now());
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [outbox, setOutbox] = useState(() => readMessageStore(user?.id).outbox);
  const [pendingBlocks, setPendingBlocks] = useState(() => readMessageStore(user?.id).pendingBlocks);
  const activeAttempt: number = conversations.find(c => c.id === activeConversationId)?.attempt ?? 1;
  const draftKeyFor = (conversationId: string, attempt: number) =>
    conversationDraftKey(user.id, attempt > 1 ? `${conversationId}#${attempt}` : conversationId);
  const activeDraftKey = user?.id && activeConversationId ? draftKeyFor(activeConversationId, activeAttempt) : null;
  const activeDraftKeyRef = useRef<string | null>(activeDraftKey);
  activeDraftKeyRef.current = activeDraftKey;
  const inputText = activeDraftKey ? drafts[activeDraftKey]?.text || '' : '';
  const [offline, setOffline] = useState(isOffline);
  const [moderationError, setModerationError] = useState('');
  const moderationErrorContextRef = useRef<string | null>(null);
  const moderationErrorGenerationRef = useRef(0);
  const pendingSendOwnersRef = useRef<Map<string, symbol>>(new Map());
  const [pendingSendKeys, setPendingSendKeys] = useState<Set<string>>(() => new Set());
  const sending = activeDraftKey ? pendingSendKeys.has(activeDraftKey) : false;
  // False until the open conversation's first messages snapshot lands, so an
  // empty thread is never shown as "no messages" while it is still loading.
  const [messagesReady, setMessagesReady] = useState(false);
  const [messagesFailed, setMessagesFailed] = useState(false);
  const [threadRetry, setThreadRetry] = useState(0);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  // The message box grows with what is typed, up to the CSS maximum.
  useLayoutEffect(() => {
    const box = composerInputRef.current;
    if (!box?.style) return;
    box.style.height = 'auto';
    if (box.scrollHeight) box.style.height = `${box.scrollHeight}px`;
  }, [inputText, activeConversationId]);

  const setDraftText = (text: string) => {
    if (!activeDraftKey) return;
    const revision = ++draftRevisionRef.current;
    setDrafts(prev => {
      if (!text) {
        if (!prev[activeDraftKey]) return prev;
        const next = { ...prev };
        delete next[activeDraftKey];
        return next;
      }
      return { ...prev, [activeDraftKey]: { text, revision } };
    });
  };

  const startSendPending = (key: string) => {
    const owner = Symbol(key);
    pendingSendOwnersRef.current.set(key, owner);
    setPendingSendKeys(new Set(pendingSendOwnersRef.current.keys()));
    return owner;
  };

  const finishSendPending = (key: string, owner: symbol) => {
    if (pendingSendOwnersRef.current.get(key) !== owner) return;
    pendingSendOwnersRef.current.delete(key);
    setPendingSendKeys(new Set(pendingSendOwnersRef.current.keys()));
  };

  const showModerationError = (message: string, contextKey: string) => {
    const generation = ++moderationErrorGenerationRef.current;
    moderationErrorContextRef.current = contextKey;
    setModerationError(message);
    setTimeout(() => {
      if (moderationErrorGenerationRef.current !== generation) return;
      moderationErrorContextRef.current = null;
      setModerationError('');
    }, 6000);
  };

  const draftOwnerRef = useRef(user?.id ?? null);
  useEffect(() => {
    const nextOwner = user?.id ?? null;
    if (draftOwnerRef.current === nextOwner) return;
    draftOwnerRef.current = nextOwner;
    clearMessageStores(nextOwner);
    const store = readMessageStore(nextOwner ?? undefined);
    setDrafts(store.drafts);
    setOutbox(store.outbox);
    setPendingBlocks(store.pendingBlocks);
    setConversations([]);
    setListState('loading');
    pendingSendOwnersRef.current.clear();
    setPendingSendKeys(new Set());
    moderationErrorGenerationRef.current++;
    moderationErrorContextRef.current = null;
    setModerationError('');
    actionToastGenerationRef.current++;
    actionToastContextRef.current = null;
    setActionToast('');
    setToastIsError(false);
    setActiveConversationId(null);
  }, [user?.id]);

  useEffect(() => {
    writeMessageStore(draftOwnerRef.current ?? undefined, { drafts, outbox, pendingBlocks });
  }, [drafts, outbox, pendingBlocks]);

  // ── Bounded message history pagination ──────────────────────────────
  // retainedMessagesRef accumulates every message this session has loaded
  // for the active conversation (live + explicitly paginated) — it is the
  // source of truth for what's displayed (`messages`, derived below) and
  // is NEVER pruned by a live-query 'removed' event. liveWindowIdsRef only
  // tracks which IDs currently sit inside the realtime newest-window query,
  // purely to interpret 'removed' vs 'added'/'modified' — a message leaving
  // the live window (pushed out by a newer one) and a message being
  // deleted server-side (mid deleteChat) produce the identical event, and
  // the only safe way to tell them apart is to wait for the
  // conversations-list listener to report the whole chat gone.
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const retainedMessagesRef = useRef<Map<string, any>>(new Map());
  const liveWindowIdsRef = useRef<Set<string>>(new Set());
  const oldestLoadedCursorRef = useRef<any>(null);
  const conversationGenerationRef = useRef(0);
  const isLoadingOlderRef = useRef(false);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const pendingScrollRestoreRef = useRef<{ prevScrollTop: number; prevScrollHeight: number } | null>(null);
  const suppressAutoScrollRef = useRef(false);
  const prevConversationIdsRef = useRef<Set<string>>(new Set());

  const toMessage = (docSnap: any) => {
    const data = docSnap.data();
    return {
      id: docSnap.id,
      senderId: data.senderId,
      text: data.text || '',
      timestamp: data.timestamp?.toDate() || new Date(),
      isMe: data.senderId === user?.id,
    };
  };
  const sortedRetainedMessages = () =>
    Array.from(retainedMessagesRef.current.values()).sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  const [userProfilesCache, setUserProfilesCache] = useState<Record<string, { name: string; avatarUrl: string | null }>>({});
  // Mirrors userProfilesCache so the hydration effect below always checks
  // the freshest cache membership rather than a closure captured at the
  // point this effect last re-ran (deps are [conversations, db], not
  // userProfilesCache).
  const userProfilesCacheRef = useRef(userProfilesCache);
  useEffect(() => { userProfilesCacheRef.current = userProfilesCache; }, [userProfilesCache]);
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  // 'cached' is the offline copy; it is replaced by the first server answer.
  const [listState, setListState] = useState<'loading' | 'ready' | 'cached' | 'error'>('loading');
  const [listRetry, setListRetry] = useState(0);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deletingChat, setDeletingChat] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const blockCancelRef = useRef<HTMLButtonElement>(null);
  const [showBlockConfirm, setShowBlockConfirm] = useState(false);

  const lastThreadMetaRef = useRef<{ otherUserId: string; relatedSpotTitle: string } | null>(null);
  const composerFocusedRef = useRef(false);

  const activeConversation = conversations.find(c => c.id === activeConversationId);
  const blockedIds = [...(user?.blockedUsers ?? []), ...pendingBlocks];
  if (activeConversation) {
    lastThreadMetaRef.current = {
      otherUserId: activeConversation.otherUser.id,
      relatedSpotTitle: activeConversation.relatedSpotTitle || '',
    };
  }
  if (!activeConversationId) {
    lastThreadMetaRef.current = null;
  }

  // Header meta must not depend on the chats snapshot being present this
  // render. After Ping init, activeConversationId is set before the list
  // listener has the new shell; gating the thread on `activeConversation`
  // would unmount the inbox and remount the composer, which dismisses the
  // Android keyboard. Keep the thread mounted for the whole id lifetime.
  const threadOtherUserId = activeConversation?.otherUser?.id
    || lastThreadMetaRef.current?.otherUserId
    || (activeConversationId ? activeChatContext?.userId : undefined)
    || '';
  const threadSpotTitle = activeConversation?.relatedSpotTitle
    || lastThreadMetaRef.current?.relatedSpotTitle
    || (activeConversationId ? (activeChatContext?.context || '') : '')
    || '';

  // Server-mediated deletion (see functions/index.js deleteChat) — the
  // client no longer enumerates or batch-deletes messages itself, so
  // deletion cost/client work no longer grows with conversation length.
  const doDeleteChat = async () => {
    if (!activeConversationId || deletingChat) return;
    setDeletingChat(true);
    try {
      const functions = getFunctions(getApp(), 'us-central1');
      await httpsCallable(functions, 'deleteChat')({ chatId: activeConversationId });
      setActiveConversationId(null);
    } catch (e) {
      console.error("Error deleting chat:", e);
      // Single generic path for every failure here (no business-rule branching
      // to exclude) — client-side reporting is the only signal for failures
      // that never reach the callable at all (network/App Check).
      reportCriticalActionFailure('chat_delete', e);
      showToast(t('messages.toast_delete_failed'), true);
    } finally {
      setDeletingChat(false);
      setShowDeleteConfirm(false);
    }
  };

  const [showReportModal, setShowReportModal] = useState(false);
  const [actionToast, setActionToast] = useState('');
  // Failures and confirmations share one slot; the tone keeps a failure from
  // reading as a success.
  const [toastIsError, setToastIsError] = useState(false);
  const actionToastContextRef = useRef<string | null>(null);
  const actionToastGenerationRef = useRef(0);

  const showToast = (msg: string, isError = false, contextKey: string | null = null) => {
    const generation = ++actionToastGenerationRef.current;
    actionToastContextRef.current = contextKey;
    setActionToast(msg);
    setToastIsError(isError);
    setTimeout(() => {
      if (actionToastGenerationRef.current !== generation) return;
      actionToastContextRef.current = null;
      setActionToast('');
    }, 3000);
  };

  const closeDeleteConfirm = () => {
    if (deletingChat) return;
    setShowDeleteConfirm(false);
  };

  const [blockUnconfirmed, setBlockUnconfirmed] = useState<string | null>(null);
  const [checkingBlock, setCheckingBlock] = useState(false);
  // Writes this screen is still waiting for. A pending block without one was
  // left by an earlier visit and was never confirmed.
  const blockWritesRef = useRef(new Set<string>());
  // Read through a ref: the answer can arrive after the account has changed.
  const writeBlock = async (otherUserId: string) => {
    const session = accountSessionRef.current.token;
    const current = () => accountSessionRef.current.token === session;
    setPendingBlocks(ids => (ids.includes(otherUserId) ? ids : [...ids, otherUserId]));
    setBlockUnconfirmed(null);
    blockWritesRef.current.add(otherUserId);
    const slow = setTimeout(() => { if (current()) setBlockUnconfirmed(otherUserId); }, BLOCK_CONFIRM_MS);
    try {
      // arrayUnion with merge: works without an existing record and never rewrites other blocks.
      await setDoc(doc(db, 'users', user.id, 'private', 'social'), { blockedUsers: arrayUnion(otherUserId) }, { merge: true });
      if (!current()) return;
      // Confirmed: the account's own block list carries it from here.
      setPendingBlocks(ids => ids.filter(id => id !== otherUserId));
      setBlockUnconfirmed(null);
      setActiveConversationId(null);
      showToast(t('messages.toast_blocked'));
    } catch (e) {
      console.error('Error blocking user:', e);
      if (!current()) return;
      setPendingBlocks(ids => ids.filter(id => id !== otherUserId));
      setBlockUnconfirmed(null);
      showToast(t('messages.toast_block_failed'), true);
    } finally {
      clearTimeout(slow);
      blockWritesRef.current.delete(otherUserId);
    }
  };

  const handleBlockUser = async () => {
    if (activeConversation) await writeBlock(activeConversation.otherUser.id);
  };

  // A block is confirmed once the server's copy of the list has it.
  const checkBlock = async (otherUserId: string) => {
    setCheckingBlock(true);
    try {
      const snap = await getDocFromServer(doc(db, 'users', user.id, 'private', 'social'));
      if ((snap.data()?.blockedUsers ?? []).includes(otherUserId)) {
        setBlockUnconfirmed(null);
        setPendingBlocks(ids => ids.filter(id => id !== otherUserId));
        showToast(t('messages.toast_blocked'));
      } else {
        setBlockUnconfirmed(otherUserId);
      }
    } catch {
      showToast(t('messages.check_failed'), true);
    } finally {
      setCheckingBlock(false);
    }
  };

  // A block left pending by an earlier visit is settled once the account's list
  // holds it. While a write is waiting, the list only echoes it back.
  useEffect(() => {
    const settled = (id: string) => !blockWritesRef.current.has(id) && !!user?.blockedUsers?.includes(id);
    if (pendingBlocks.some(settled)) setPendingBlocks(ids => ids.filter(id => !settled(id)));
  }, [JSON.stringify(user?.blockedUsers), pendingBlocks]);

  // Dynamic User Profile Resolver & Cache to fix 'User' / 'Anonymous' fallback issues.
  // Missing partner profiles are fetched concurrently (Promise.all) instead
  // of one getDoc per uid awaited in series — same bounded set of reads,
  // shorter critical path (max of the individual round-trips instead of
  // their sum).
  useEffect(() => {
    if (conversations.length === 0 || !db) return;

    const missingUserIds = Array.from(new Set(
      conversations
        .map(c => c.otherUser.id)
        .filter(id => id && !userProfilesCacheRef.current[id])
    ));

    if (missingUserIds.length === 0) return;

    let cancelled = false;

    Promise.all(missingUserIds.map(async uid => {
      // Another driver: only the public profile is theirs to read. Null leaves them anonymous.
      const profile = await fetchPublicProfile(uid);
      return profile
        ? [uid, { name: profile.displayName || '', avatarUrl: profile.avatarUrl }] as const
        : null;
    })).then(results => {
      if (cancelled) return;
      const entries = results.filter((r): r is readonly [string, { name: string; avatarUrl: string | null }] => r !== null);
      if (entries.length === 0) return;
      // Functional update — merges against whatever userProfilesCache is at
      // apply-time, so a slower, earlier-started hydration resolving after a
      // faster, later one cannot clobber entries the later one already added.
      setUserProfilesCache(prev => {
        const next = { ...prev };
        entries.forEach(([uid, val]) => { next[uid] = val; });
        return next;
      });
    });

    return () => { cancelled = true; };
  }, [conversations, db]);

  // 1. Fetch conversations list for user
  useEffect(() => {
    if (!user || !db) return;
    const q = query(
      collection(db, "chats"),
      where("participants", "array-contains", user.id)
    );
    // Offline and nothing from the server yet: show this account's own copy.
    const showCache = () => {
      const store = readMessageStore(user.id);
      if (!store.savedAt) return;
      setUserProfilesCache(prev => ({
        ...Object.fromEntries(Object.entries(store.names).map(([id, name]) => [id, { name, avatarUrl: null }])), ...prev,
      }));
      setConversations(current => (current.length ? current : store.list.map(cachedConversation)));
      setListState(state => (state === 'ready' ? state : 'cached'));
    };
    if (isOffline()) showCache();
    const unsubscribe = onSnapshot(q, { includeMetadataChanges: true }, (snap: any) => {
      // An empty answer from this device's memory says nothing about the inbox.
      if (snap.metadata?.fromCache && snap.docs.length === 0) {
        showCache();
        return;
      }
      const list = snap.docs.map((docSnap: any) => {
        const data = docSnap.data();
        const otherUserId = data.participants.find((p: string) => p !== user.id)
          || data.members?.find((p: string) => p !== user.id) || '';
        // Display name always comes from the live users/{uid}.fullName
        // lookup (userProfilesCache, populated by the effect below) —
        // participantNames no longer exists in the schema.

        let timestampDate = typeof data.createdAt?.toDate === 'function' ? data.createdAt.toDate() : new Date();
        if (data.lastMessageTimestamp) {
          if (typeof data.lastMessageTimestamp.toDate === 'function') {
            timestampDate = data.lastMessageTimestamp.toDate();
          } else {
            timestampDate = new Date(data.lastMessageTimestamp);
          }
        }

        return {
          ...data,
          id: docSnap.id,
          otherUser: { id: otherUserId },
          lastMessage: data.lastMessage || '',
          lastMessageTimestamp: timestampDate,
          unreadCount: 0,
          relatedSpotTitle: trustedSubtitle(data)
        };
      });
      // Sort desc by last message timestamp
      list.sort((a: any, b: any) => b.lastMessageTimestamp.getTime() - a.lastMessageTimestamp.getTime());

      setConversations(list);
      setListState(snap.metadata?.fromCache ? 'cached' : 'ready');
    }, (error: unknown) => {
      console.error('Error loading conversations:', error);
      setListState('error');
    });
    return () => unsubscribe();
  }, [user?.id, listRetry]);

  // The offline copy follows what the server last said, so a removed
  // conversation leaves it too.
  useEffect(() => {
    if (!user?.id || listState !== 'ready') return;
    const ids = new Set(conversations.map(c => c.id));
    const store = readMessageStore(user.id);
    writeMessageStore(user.id, {
      list: conversations.map(cacheConversation),
      savedAt: Date.now(),
      names: Object.fromEntries(Object.entries(userProfilesCache).map(([id, profile]) => [id, (profile as { name: string }).name])),
      messages: Object.fromEntries(Object.entries(store.messages).filter(([id]) => ids.has(id))),
    });
  }, [conversations, userProfilesCache, listState]);

  // Connection changes: stale content is labelled while offline, and "Back online" is said once.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.addEventListener) return;
    const wentOffline = () => setOffline(true);
    const cameBack = () => {
      setOffline(false);
      showToast(t('messages.back_online'));
    };
    window.addEventListener('offline', wentOffline);
    window.addEventListener('online', cameBack);
    return () => {
      window.removeEventListener('offline', wentOffline);
      window.removeEventListener('online', cameBack);
    };
  }, []);

  const [opened, setOpened] = useState<{ context: object; chatId: string } | null>(null);
  // 2. Handle activeChatContext passed from a Ping "Message" tap.
  // Do not getDoc the chat first: a brand-new deterministic chat has no
  // document, and `allow read: if chatParticipant(resource.data)` denies
  // that existence probe. Create-only setDoc is allowed; if the shell
  // already exists, update is denied and ensureChatShell treats that as
  // already-exists. The messages listener (effect 3) must not attach until
  // this completes — activeConversationId stays null until then.
  useEffect(() => {
    if (!user || !activeChatContext || !db) return;

    let cancelled = false;
    const payload = chatShellCreatePayload(
      user.id,
      activeChatContext.userId,
      activeChatContext.context || 'Street Spot',
    );
    const chatId = payload.id;
    const otherUid = activeChatContext.userId;

    const failOpen = (e: any) => {
      const code: string = e?.code ?? '';
      console.error('Error initializing chat:', e);
      reportCriticalActionFailure('chat_init', e, code ? { errorCode: code } : undefined);
      showToast(t('messages.toast_open_failed'), true);
    };

    const initChat = async () => {
      // X-1: never open a self-chat, and never open a listed shell at the
      // canonical ID unless its stored participants are exactly this pair
      // (a pre-created chats/A_B holding [M, A] would otherwise route A's
      // messages to M).
      if (!otherUid || otherUid === user.id) {
        if (!cancelled) failOpen(Object.assign(new Error('Invalid chat pair'), { code: 'invalid-argument' }));
        return;
      }
      const listed = conversationsRef.current.find(c => c.id === chatId);
      if (listed && !chatShellMatchesPair(chatId, (listed as any).participants, user.id, otherUid)) {
        if (!cancelled) failOpen(Object.assign(new Error('Chat participants mismatch'), { code: 'failed-precondition' }));
        return;
      }
      const alreadyListed = !!listed;
      // Messages D-01: one conversation per Ping and pair, created by the server.
      // A server without openConversation yet falls through to the legacy pair chat.
      if (contextPingIdProp) {
        try {
          const result: any = await httpsCallable(getFunctions(getApp(), 'us-central1'), 'openConversation')({
            pingId: contextPingIdProp, otherUserId: otherUid,
          });
          if (cancelled) return;
          const conversationId = result?.data?.conversationId;
          if (conversationId) {
            setOpened({ context: activeChatContext, chatId: conversationId });
            setActiveConversationId(conversationId);
            return;
          }
        } catch (e: any) {
          if (cancelled) return;
          if (e?.code !== 'functions/not-found' && e?.code !== 'functions/unimplemented') {
            const reason = e?.details?.code;
            if (reason === 'conversation-taken') showToast(t('messages.open_taken'), true);
            else if (reason === 'conversation-ended') showToast(t('messages.open_ended'), true);
            else if (reason === 'conversation-removed') showToast(t('messages.open_removed'), true);
            else failOpen(e);
            return;
          }
        }
      }
      if (!alreadyListed) {
        try {
          await ensureChatShell(
            (shell) => setDoc(doc(db, 'chats', shell.id), shell),
            payload,
            async () => {
              // Only after a create collision. A missing parent is
              // permission-denied, which must surface as open-failed
              // rather than a phantom thread (mutual block, or any
              // other create denial).
              const snap = await getDoc(doc(db, 'chats', chatId));
              // X-1: readable is not enough — the existing shell must hold
              // exactly this pair, else surface open-failed.
              return snap.exists()
                && chatShellMatchesPair(chatId, snap.data()?.participants, user.id, otherUid);
            },
          );
        } catch (e: any) {
          if (cancelled) return;
          failOpen(e);
          return;
        }
      }
      if (!cancelled) setActiveConversationId(chatId);
    };

    initChat();
    return () => { cancelled = true; };
  }, [user?.id, activeChatContext]);

  // 3. Listen to the newest MESSAGE_PAGE_SIZE messages for the active
  // conversation in realtime; older history is loaded explicitly via
  // loadOlderMessages(). See the state block above for the
  // retainedMessagesRef/liveWindowIdsRef contract.
  // Invariant: activeConversationId is only set for an existing parent
  // (inbox click) or after initChat confirms/creates the shell. Do not
  // attach this listener to a chat id that has not been confirmed.
  useEffect(() => {
    retainedMessagesRef.current = new Map();
    liveWindowIdsRef.current = new Set();
    oldestLoadedCursorRef.current = null;
    conversationGenerationRef.current++;
    const myGeneration = conversationGenerationRef.current;
    isLoadingOlderRef.current = false;
    setMessages([]);
    setMessagesReady(false);
    setMessagesFailed(false);
    setHasMoreOlder(false);
    setIsLoadingOlder(false);

    if (!activeConversationId || !user || !db) {
      return;
    }

    const q = query(
      collection(db, "chats", activeConversationId, "messages"),
      orderBy("timestamp", "desc"),
      limit(MESSAGE_PAGE_SIZE)
    );

    let isFirstSnapshot = true;

    const unsubscribe = onSnapshot(q, { includeMetadataChanges: true }, (snap: any) => {
      // Defensive guard: real Firestore never invokes a callback after
      // unsubscribe(), but this protects against that assumption anyway —
      // a callback whose generation has since moved on (conversation
      // switched, or the effect re-ran) must never mutate the current
      // conversation's state.
      if (conversationGenerationRef.current !== myGeneration) return;
      // Offline with nothing in memory: keep waiting rather than call it empty.
      if (snap.metadata?.fromCache && snap.docs.length === 0) return;

      const retained = retainedMessagesRef.current;
      const liveIds = liveWindowIdsRef.current;

      snap.docChanges().forEach((change: any) => {
        if (change.type === 'removed') {
          // Window eviction OR server-mediated whole-chat deletion in
          // progress — never inferred from this event alone. Only stop
          // tracking membership in the live window; retained history stays
          // until the conversations-list listener says the whole chat is
          // gone (see the effect below).
          liveIds.delete(change.doc.id);
          return;
        }
        const msg = toMessage(change.doc);
        retained.set(msg.id, msg);
        liveIds.add(msg.id);
      });

      if (isFirstSnapshot) {
        isFirstSnapshot = false;
        // The historical pagination boundary — oldest document actually
        // returned by THIS initial page. Never moved forward by later
        // window eviction; only ever advanced by a successful
        // loadOlderMessages() page.
        if (snap.docs.length > 0) {
          oldestLoadedCursorRef.current = snap.docs[snap.docs.length - 1];
        }
        setHasMoreOlder(snap.docs.length === MESSAGE_PAGE_SIZE);
        setMessagesReady(true);
      }

      setMessagesFailed(false);
      setMessages(sortedRetainedMessages());
    }, (error: unknown) => {
      if (conversationGenerationRef.current !== myGeneration) return;
      console.error('Error loading messages:', error);
      setMessagesFailed(true);
    });

    return () => {
      unsubscribe();
      // Invalidates any in-flight loadOlderMessages() request captured
      // against this generation, whether due to a conversation switch or a
      // full component unmount.
      conversationGenerationRef.current++;
    };
  }, [activeConversationId, user?.id, threadRetry]);

  // Keep the newest messages of an opened conversation for offline reading, and
  // drop a send the conversation now holds.
  useEffect(() => {
    if (!user?.id || !activeConversationId || !messagesReady) return;
    const store = readMessageStore(user.id);
    writeMessageStore(user.id, {
      messages: {
        ...store.messages,
        [activeConversationId]: messages.slice(-CACHED_MESSAGES_PER_CONVERSATION)
          .map(m => ({ id: m.id, senderId: m.senderId, text: m.text, at: m.timestamp.getTime() })),
      },
    });
    setOutbox(current => {
      const sends = current[activeConversationId];
      const left = sends?.filter(send => !messages.some(m => m.id === send.id));
      return !sends || left!.length === sends.length ? current : { ...current, [activeConversationId]: left! };
    });
  }, [messages]);

  // If the active conversation disappears from the participant's own chats
  // list (deleted by either participant via deleteChat), exit the detail
  // view — the effect above then tears down the message listener and
  // resets pagination state as part of its own activeConversationId
  // change. Guarded against "not yet arrived" (a brand-new conversation)
  // by only clearing when the id was PREVIOUSLY present and is now gone —
  // never inferred from a message-level 'removed' event.
  useEffect(() => {
    const currentIds = new Set(conversations.map(c => c.id));
    if (
      activeConversationId &&
      prevConversationIdsRef.current.has(activeConversationId) &&
      !currentIds.has(activeConversationId)
    ) {
      setActiveConversationId(null);
    }
    prevConversationIdsRef.current = currentIds;
  }, [conversations, activeConversationId]);

  const loadOlderMessages = async () => {
    if (!activeConversationId || !hasMoreOlder || isLoadingOlderRef.current || !oldestLoadedCursorRef.current) return;
    const myGeneration = conversationGenerationRef.current;
    const cursor = oldestLoadedCursorRef.current;
    isLoadingOlderRef.current = true;
    setIsLoadingOlder(true);
    try {
      const q = query(
        collection(db, "chats", activeConversationId, "messages"),
        orderBy("timestamp", "desc"),
        startAfter(cursor),
        limit(MESSAGE_PAGE_SIZE)
      );
      const snap = await getDocs(q);
      if (conversationGenerationRef.current !== myGeneration) return; // stale — conversation switched or unmounted

      snap.docs.forEach((docSnap: any) => {
        const msg = toMessage(docSnap);
        retainedMessagesRef.current.set(msg.id, msg);
      });
      if (snap.docs.length > 0) {
        oldestLoadedCursorRef.current = snap.docs[snap.docs.length - 1];
      }
      setHasMoreOlder(snap.docs.length === MESSAGE_PAGE_SIZE);

      const container = messagesContainerRef.current;
      if (container) {
        pendingScrollRestoreRef.current = { prevScrollTop: container.scrollTop, prevScrollHeight: container.scrollHeight };
      }
      suppressAutoScrollRef.current = true;
      setMessages(sortedRetainedMessages());
    } catch (e) {
      console.error("Error loading earlier messages:", e);
      showToast(t('messages.toast_load_earlier_failed'), true);
      // Already-loaded history, cursor, and hasMoreOlder are left exactly
      // as they were — retry remains possible via the still-visible control.
    } finally {
      if (conversationGenerationRef.current === myGeneration) {
        isLoadingOlderRef.current = false;
        setIsLoadingOlder(false);
      }
    }
  };

  // Restores the reader's visual position after prepending older history —
  // runs before paint, so no scroll jump is visible.
  useLayoutEffect(() => {
    const pending = pendingScrollRestoreRef.current;
    if (pending && messagesContainerRef.current) {
      const container = messagesContainerRef.current;
      container.scrollTop = computeRestoredScrollTop(pending.prevScrollTop, pending.prevScrollHeight, container.scrollHeight);
      pendingScrollRestoreRef.current = null;
    }
  }, [messages]);

  // Update last read timestamp in localStorage when active chat receives messages
  useEffect(() => {
    if (activeConversationId && user?.id) {
      localStorage.setItem(chatReadMarkerKey(user.id, activeConversationId), Date.now().toString());
      notifyChatRead();
    }
    setIsMenuOpen(false);
  }, [activeConversationId, messages.length, user?.id]);

  // 4. Auto-scroll to bottom on initial open / a new live message — NOT on
  // a loadOlderMessages() prepend (suppressed above via suppressAutoScrollRef).
  useEffect(() => {
    if (suppressAutoScrollRef.current) {
      suppressAutoScrollRef.current = false;
      return;
    }
    // Smooth scrollIntoView while an input is focused dismisses the Android
    // WebView keyboard (adjustResize + overflow scroll). Skip while typing.
    if (composerFocusedRef.current) return;
    if (activeConversationId && messages.length > 0) {
      messagesEndRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [messages, activeConversationId]);

  // Local quick replies (Messages D-04). Nothing here reads, sends or derives
  // anything from message content: the replies are fixed strings chosen by the
  // viewer's role and the stage of the Ping this conversation was opened from.
  //
  // Temporary bridge until per-Ping conversations (WP-50): conversations are
  // still per pair, so the only Ping used is the one the driver explicitly
  // opened this chat from (contextPingId, passed with activeChatContext). A
  // Ping is never inferred from the other driver. A thread opened from the
  // inbox has no Ping and shows no quick replies.
  const contextCounterpartId = activeChatContext?.userId || null;
  const contextPingChatId = user?.id && contextCounterpartId
    ? (opened && opened.context === activeChatContext ? opened.chatId : chatIdForPair(user.id, contextCounterpartId))
    : null;
  // The Ping belongs only to the thread opened from it, once. When that thread is
  // left inside Messages by any route (deleted, blocked, removed by the other
  // driver, back to the inbox, another conversation), the Ping is released for
  // this entry: reopening the same pair later shows no Ping replies. A new Ping
  // tap gives a new activeChatContext and starts again.
  const [releasedPingContext, setReleasedPingContext] = useState<object | null>(null);
  const pingThreadShownRef = useRef<object | null>(null);
  useEffect(() => {
    if (!activeChatContext) { pingThreadShownRef.current = null; return; }
    if (activeConversationId && activeConversationId === contextPingChatId) {
      if (releasedPingContext !== activeChatContext) pingThreadShownRef.current = activeChatContext;
    } else if (pingThreadShownRef.current === activeChatContext) {
      pingThreadShownRef.current = null;
      setReleasedPingContext(activeChatContext);
    }
  }, [activeChatContext, activeConversationId, contextPingChatId, releasedPingContext]);
  const contextPingId = activeChatContext && releasedPingContext !== activeChatContext ? contextPingIdProp : null;
  // A per-Ping conversation names its own Ping, however it was opened.
  const ownPingId: string | null = activeConversation?.kind === 'ping' ? activeConversation.pingId : null;
  const replyPingId = ownPingId
    ?? (activeConversationId && activeConversationId === contextPingChatId ? contextPingId : null);
  const replyCounterpartId = ownPingId ? activeConversation!.otherUser.id : contextCounterpartId;
  // One key per (account, conversation, Ping). Anything delivered for an older
  // key is ignored, so a late result can never populate another conversation.
  const quickReplyKey = user?.id && replyPingId && activeConversationId
    ? JSON.stringify([user.id, activeConversationId, replyPingId])
    : null;
  const [quickReplyPing, setQuickReplyPing] = useState<{ key: string; ping: QuickReplyPing | null; stale: boolean } | null>(null);
  const [quickReplyNowMs, setQuickReplyNowMs] = useState(() => Date.now());
  useEffect(() => {
    setQuickReplyPing(null);
    if (!quickReplyKey || !replyPingId || !db) return;
    const key = quickReplyKey;
    let active = true;
    // Metadata changes are included so a cached (possibly out-of-date) Ping is
    // treated as stale until the server confirms it, as the approved stage rule requires.
    // The subscription receives the whole spots/{id} document (Firestore has no
    // field-restricted document reads). Only the seven fields the stage needs are
    // retained (toQuickReplyPing); the Ping's location and other details are not.
    const unsubscribe = onSnapshot(
      doc(db, 'spots', replyPingId),
      { includeMetadataChanges: true },
      (snap: any) => {
        if (!active) return;
        setQuickReplyNowMs(Date.now());
        setQuickReplyPing({
          key,
          ping: snap.exists() ? toQuickReplyPing(snap.data()) : null,
          stale: !!snap.metadata?.fromCache,
        });
      },
      // A missing, unreadable or inaccessible Ping simply means no quick replies.
      () => { if (active) setQuickReplyPing({ key, ping: null, stale: false }); },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [quickReplyKey]);
  const currentQuickReplyPing = quickReplyPing && quickReplyPing.key === quickReplyKey ? quickReplyPing : null;
  // Re-evaluate when the Ping crosses its next phase boundary (scheduled → live → expired).
  useEffect(() => {
    const ping = currentQuickReplyPing?.ping;
    if (!ping) return;
    const next = getNextPingPhaseBoundary([ping], quickReplyNowMs);
    if (next === null) return;
    // Capped so a far-off (or malformed) time can never overflow setTimeout,
    // which would fire at once and re-render in a loop.
    const delay = Math.min(Math.max(0, next - Date.now()) + 50, QUICK_REPLY_RECHECK_MAX_MS);
    const timer = setTimeout(() => setQuickReplyNowMs(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [currentQuickReplyPing, quickReplyNowMs]);
  const quickReplyStage = quickReplyStageForPing(
    currentQuickReplyPing?.ping,
    user?.id,
    replyCounterpartId,
    quickReplyNowMs,
    currentQuickReplyPing?.stale ?? true,
  );

  // F-05: one operation id per conversation, so a retry never uses the allowance twice.
  const restartOpRef = useRef<Record<string, string>>({});
  const [startingRequest, setStartingRequest] = useState(false);
  const startNewRequest = async () => {
    if (!activeConversationId || startingRequest) return;
    const conversationId = activeConversationId;
    const opId = restartOpRef.current[conversationId]
      ??= `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setStartingRequest(true);
    try {
      await httpsCallable(getFunctions(getApp(), 'us-central1'), 'startRequest')({ conversationId, opId });
    } catch (e: any) {
      console.error('Error starting a new request:', e);
      // A refusal says so; anything else may have gone through, and the same opId is used again.
      showToast(t(e?.details?.code === 'request-used' ? 'messages.restart_used'
        : e?.code === 'functions/resource-exhausted' ? 'messages.restart_limited'
          : isRefusal(e) ? 'messages.restart_failed' : 'messages.restart_unconfirmed'), true);
    } finally {
      setStartingRequest(false);
    }
  };

  // 5. Send message
  const updateSend = (conversationId: string, id: string, change: Partial<PendingSend> | null, add?: PendingSend) => {
    setOutbox(current => {
      const sends = current[conversationId] ?? [];
      const known = sends.some(send => send.id === id);
      const next = change === null ? sends.filter(send => send.id !== id)
        : known ? sends.map(send => (send.id === id ? { ...send, ...change } : send))
          : add ? [...sends, { ...add, ...change }] : sends;
      return { ...current, [conversationId]: next };
    });
  };

  /** One attempt at one message. The id is its document id, so trying again never copies it. */
  const deliver = async (send: PendingSend) => {
    if (!activeConversationId || !user || !activeDraftKey || pendingSendOwnersRef.current.has(activeDraftKey)) return;
    const sendConversationId = activeConversationId;
    const sendUserId = user.id;
    const sendKey = activeDraftKey;
    const sendSessionToken = accountSessionRef.current.token;
    const perPing = activeConversation?.kind === 'ping';
    const pendingOwner = startSendPending(sendKey);
    updateSend(sendConversationId, send.id, { status: 'sending' }, send);
    try {
        const functions = getFunctions(getApp(), 'us-central1');
        await httpsCallable(functions, 'sendMessage')({
            chatId: sendConversationId,
            clientRequestId: send.id,
            text: send.text,
            // A message written for an earlier request never lands in a later one.
            ...(perPing ? { attempt: send.attempt } : {}),
        });
        if (accountSessionRef.current.token !== sendSessionToken) return;
        localStorage.setItem(chatReadMarkerKey(sendUserId, sendConversationId), Date.now().toString());
        updateSend(sendConversationId, send.id, null);
    } catch (e: any) {
        if (accountSessionRef.current.token !== sendSessionToken) return;
        const code: string = e?.code ?? '';
        if (code !== 'functions/invalid-argument' && code !== 'functions/resource-exhausted') {
            // Genuinely unexpected — the moderation/rate-limit branches below are
            // expected, well-understood outcomes with their own server-side
            // trail; this catch-all is the only class of failure (network,
            // App Check, internal) with no guaranteed diagnostic trail.
            console.error("Error sending message", e);
            reportCriticalActionFailure('message_send', e, code ? { errorCode: code } : undefined);
        }
        // A timeout or a lost connection proves nothing: the message may have arrived.
        if (!isRefusal(e)) {
            updateSend(sendConversationId, send.id, { status: 'unknown' });
            return;
        }
        // Text the server will not take goes back into an empty message box to be changed.
        const editable = (code === 'functions/invalid-argument' || code === 'functions/resource-exhausted')
          && !draftsRef.current[sendKey];
        updateSend(sendConversationId, send.id, editable ? null : { status: 'failed' });
        if (editable) {
          const revision = ++draftRevisionRef.current;
          setDrafts(prev => ({ ...prev, [sendKey]: { text: send.text, revision } }));
        }
        if (activeDraftKeyRef.current !== sendKey) return;
        if (e?.details?.code === 'conversation-unavailable') {
            showToast(t('messages.closed_title'), true, sendKey);
        } else if (e?.details?.code === 'conversation-ended' || e?.details?.code === 'conversation-taken') {
            showToast(t(e.details.code === 'conversation-taken' ? 'messages.open_taken' : 'messages.ended_body'), true, sendKey);
        } else if (code === 'functions/invalid-argument') {
            showModerationError(t('messages.refused'), sendKey);
        } else if (code === 'functions/resource-exhausted') {
            showModerationError(t('messages.rate_limited'), sendKey);
        } else {
            showToast(t('messages.toast_send_failed'), true, sendKey);
        }
    } finally {
        finishSendPending(sendKey, pendingOwner);
    }
  };

  const handleSend = (text: string) => {
    const trimmed = text.trim();
    // Offline, the draft stays in the box: nothing is queued or sent later.
    if (!trimmed || trimmed.length > MESSAGE_MAX_LENGTH || offline || !activeConversationId || !user || !db
      || !activeDraftKey || pendingSendOwnersRef.current.has(activeDraftKey)) return;
    moderationErrorGenerationRef.current++;
    moderationErrorContextRef.current = null;
    setModerationError('');

    // UX-only pre-check for instant feedback — NOT a security boundary.
    // sendMessage independently re-runs the authoritative check server-side;
    // a client that skipped this call entirely would gain no bypass.
    const refusal = classifyMessage(trimmed);
    if (refusal) {
        showModerationError(t(refusal === 'contact' ? 'messages.refused_contact' : 'messages.refused_abuse'), activeDraftKey);
        return;
    }
    setDraftText('');
    void deliver({ id: newMessageId(), text: trimmed, status: 'sending', at: Date.now(), attempt: activeAttempt });
  };

  const [checkingSendId, setCheckingSendId] = useState<string | null>(null);
  /** "Check again": ask the server whether it holds this message. Nothing is sent. */
  const checkSend = async (send: PendingSend) => {
    const conversationId = activeConversationId;
    if (!conversationId || checkingSendId) return;
    setCheckingSendId(send.id);
    try {
      const snap = await getDocFromServer(doc(db, 'chats', conversationId, 'messages', send.id));
      updateSend(conversationId, send.id, snap.exists() ? null : { status: 'failed' });
    } catch {
      showToast(t('messages.check_failed'), true, activeDraftKeyRef.current);
    } finally {
      setCheckingSendId(null);
    }
  };

  const visibleActionToast = actionToastContextRef.current === null || actionToastContextRef.current === activeDraftKey
    ? actionToast
    : '';
  const visibleModerationError = moderationErrorContextRef.current === activeDraftKey ? moderationError : '';

  const quickReplyLeaveAt = quickReplyStage === 'reserved'
    ? new Date(timestampToMillis(currentQuickReplyPing?.ping?.reportedAt)).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
    : '';
  const quickReplyTexts = quickReplyStage
    ? QUICK_REPLY_KEYS[quickReplyStage].map(key => t(key, { time: quickReplyLeaveAt }))
    : [];
  const activeBlocked = !!activeConversation && blockedIds.includes(activeConversation.otherUser.id);
  const activeClosed = activeBlocked || isConversationClosed(activeConversation) || isConversationEnded(activeConversation);
  const showQuickReplies = quickReplyTexts.length > 0
    && !activeClosed
    && messagesReady
    && !inputText
    && !visibleModerationError
    && !(visibleActionToast && toastIsError);

  // A quick reply only fills the empty message box; it is never sent from here.
  const fillQuickReply = (text: string) => {
    if (inputText) return;
    moderationErrorGenerationRef.current++;
    moderationErrorContextRef.current = null;
    setModerationError('');
    setDraftText(text);
    composerInputRef.current?.focus();
  };

  // Inbox rows say "Available now", "Upcoming" or the claim; one read per open Ping.
  const [rowPings, setRowPings] = useState<Record<string, QuickReplyPing | null>>({});
  const openPingIds = conversations
    .filter(c => c.kind === 'ping' && c.pingId && !isConversationClosed(c) && !isConversationEnded(c))
    .map(c => c.pingId as string);
  useEffect(() => {
    if (activeConversationId || !db || openPingIds.length === 0) return;
    let live = true;
    void Promise.all(openPingIds.map(async id => {
      try {
        const snap = await getDoc(doc(db, 'spots', id));
        return [id, snap.exists() ? toQuickReplyPing(snap.data()) : null] as const;
      } catch {
        return [id, null] as const; // unreadable or offline: the row just has no status.
      }
    })).then(entries => { if (live) setRowPings(Object.fromEntries(entries)); });
    return () => { live = false; };
  }, [activeConversationId, openPingIds.join()]);

  if (activeConversationId) {
    const displayName = userProfilesCache[threadOtherUserId]?.name
      || t('messages.anonymous');

    const otherProfile = userProfilesCache[threadOtherUserId];
    // A block or a removal closes the thread for good; the wording never says which.
    const closed = activeBlocked || isConversationClosed(activeConversation);
    const ended = !closed && isConversationEnded(activeConversation);
    const statusKey = conversationStatusKey(activeConversation);
    const events = closed && !messagesReady ? [] : conversationEvents(activeConversation)
      // Events older than the loaded window wait for their messages.
      .filter(event => !hasMoreOlder || (messages.length > 0 && event.at >= messages[0].timestamp));
    const eventLine = (event: { id: string; kind: string; at: Date }) => (
      <p key={event.id} data-event={event.kind} className="self-center pq-day-sep my-2">
        {t(eventLabelKey(event.kind)!)} · {event.at.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })}
      </p>
    );
    const grouped = groupThread(messages);
    const eventsBefore = (index: number) => events.filter(event => event.at <= grouped[index].msg.timestamp
      && (index === 0 || event.at > grouped[index - 1].msg.timestamp));
    const trailingEvents = events.filter(event => grouped.length === 0 || event.at > grouped[grouped.length - 1].msg.timestamp);
    const restartOffered = !closed && canStartNewRequest(activeConversation, user?.id, currentQuickReplyPing?.ping, quickReplyNowMs);
    const restartUsed = ended && !!activeConversation!.repeat && activeConversation!.driverId === user.id;
    const now = new Date();

    // Offline and nothing loaded: the newest messages kept on this phone.
    const cached = !messagesReady && offline ? readMessageStore(user.id).messages[activeConversationId] : undefined;
    const thread = cached
      ? groupThread(cached.map(m => ({ ...m, timestamp: new Date(m.at), isMe: m.senderId === user.id })))
      : grouped;
    const threadReady = messagesReady || !!cached;
    const loadFailed = !threadReady && (messagesFailed || offline);

    const sends = (outbox[activeConversationId] ?? []).filter(send => !messages.some(m => m.id === send.id));
    const earlierDrafts = Array.from({ length: activeAttempt }, (_, i) => i + 1)
      .filter(attempt => attempt !== activeAttempt || ended || closed)
      .map(attempt => ({ attempt, text: drafts[draftKeyFor(activeConversationId, attempt)]?.text }))
      .filter(draft => !!draft.text);

    const pingId: string | null = activeConversation?.kind === 'ping' ? activeConversation.pingId : null;
    const pingStatus = pingId ? conversationPingStatus({
      chat: { ...activeConversation, blockedByMe: activeBlocked },
      ping: currentQuickReplyPing?.stale ? null : currentQuickReplyPing?.ping,
      userId: user.id, name: displayName, nowMs: quickReplyNowMs, t,
      formatTime: ms => new Date(ms).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }),
    }) : null;
    // A closed conversation still leads to the driver's own unresolved parking (F-07).
    const ownParking = currentQuickReplyPing?.ping?.status === 'interested'
      && (activeConversation?.sharerId === user.id || currentQuickReplyPing.ping.interestedUserId === user.id);
    const canViewPing = !!pingId && !!onViewPing && !!currentQuickReplyPing?.ping && (closed ? ownParking : !ended);
    const viewLabelKey = activeConversation?.sharerId === user.id ? 'messages.view_ping'
      : pingStatus?.tone === 'claim' ? 'messages.view_claim' : 'messages.view_spot';

    return (
      <div className="h-full flex flex-col bg-[var(--color-bg)]">
        {/* Thread header. Carries the safe-area inset itself (mobile-safe-top)
            so its surface runs up under the status bar. One back control;
            the bottom nav is hidden inside a conversation. */}
        <header className="pq-chat-header mobile-safe-top md:pt-3 pb-2.5 px-2 shrink-0 relative z-10">
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => activeChatContext ? onBack() : setActiveConversationId(null)}
              aria-label={t(activeChatContext ? 'messages.back_map_aria' : 'messages.back_chat_aria')}
              className="pq-icon-btn focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:outline-none"
            >
              <ChevronLeft size={24} aria-hidden="true" />
            </button>
            <Avatar name={displayName} url={otherProfile?.avatarUrl} size={40} radius={14} />
            <div className="flex-1 min-w-0 pl-1.5">
              <h1 className="text-[16px] font-extrabold text-[var(--color-text)] leading-tight tracking-tight truncate">{displayName}</h1>
              {threadSpotTitle && !pingId && (
                <p className="pq-accent-text flex items-center gap-1 text-[12px] font-semibold mt-0.5 min-w-0">
                  <MapPin size={11} aria-hidden="true" className="shrink-0" />
                  <span className="truncate">{statusKey ? `${threadSpotTitle} · ${t(statusKey)}` : threadSpotTitle}</span>
                </p>
              )}
            </div>
            <button
              ref={menuTriggerRef}
              onClick={() => setIsMenuOpen(!isMenuOpen)}
              aria-label={t('messages.menu_aria')}
              aria-haspopup="dialog"
              aria-expanded={isMenuOpen}
              className="pq-icon-btn text-[var(--color-text-secondary)] focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:outline-none"
            >
              <MoreVertical size={20} aria-hidden="true" />
            </button>
          </div>
        </header>

        {isMenuOpen && (
          <AccessibleModal
            ariaLabel={t('messages.menu_aria')}
            returnFocusRef={menuTriggerRef}
            onDismiss={() => setIsMenuOpen(false)}
            overlayClassName="absolute inset-0 z-50 bg-black/50 flex items-end justify-center"
            panelClassName="bg-[var(--color-surface)] rounded-t-3xl p-3 w-full max-w-md max-h-[90%] overflow-y-auto border border-[var(--color-border)] shadow-2xl"
          >
            <button type="button" onClick={() => { setIsMenuOpen(false); setShowReportModal(true); }} className="pq-menu-item">
              {t('messages.report_user')}
            </button>
            {!activeBlocked && (
              <button type="button" onClick={() => { setIsMenuOpen(false); setShowBlockConfirm(true); }} className="pq-menu-item">
                {t('messages.block_user')}
              </button>
            )}
            <button type="button" onClick={() => { setIsMenuOpen(false); setShowDeleteConfirm(true); }} className="pq-menu-item pq-menu-item--danger">
              {t(activeConversation?.kind === 'ping' ? 'messages.remove_chat' : 'messages.delete_chat')}
            </button>
            <button type="button" onClick={() => setIsMenuOpen(false)} className="pq-menu-item">
              {t('messages.cancel')}
            </button>
          </AccessibleModal>
        )}

        {pingId && (
          <PingContextCard
            status={pingStatus}
            address={threadSpotTitle}
            actionLabel={t(viewLabelKey)}
            onAction={canViewPing ? () => onViewPing!(pingId) : undefined}
          />
        )}

        {/* Messages Area */}
        <div ref={messagesContainerRef} className="flex-1 overflow-y-auto no-scrollbar px-4 pt-3 pb-4 flex flex-col">
          {offline && (
            <p className="pq-offline-note mb-2" role="status"><WifiOff size={14} aria-hidden="true" className="shrink-0 mt-0.5" />{t('messages.offline_thread')}</p>
          )}
          {hasMoreOlder && (
            <button
              onClick={loadOlderMessages}
              disabled={isLoadingOlder}
              aria-label={t('messages.load_earlier')}
              className="self-center pq-day-sep h-9 px-4 mb-2 disabled:opacity-50"
            >
              {isLoadingOlder ? t('messages.loading_earlier') : t('messages.load_earlier')}
            </button>
          )}

          {loadFailed && (
            <LoadFailure title={t('messages.load_failed_title')} body={t('messages.load_failed_body')} onRetry={() => setThreadRetry(n => n + 1)} />
          )}

          {!threadReady && !loadFailed && (
            <SectionLoader size={48} className="flex-1 gap-3 text-[var(--color-text-secondary)]">
              <p className="text-[13px] font-semibold">{t('messages.loading')}</p>
            </SectionLoader>
          )}

          {threadReady && thread.length === 0 && events.length === 0 && sends.length === 0 && (
            <div className="flex-1 flex flex-col items-center justify-center text-center px-8 pb-10">
              <Avatar name={displayName} url={otherProfile?.avatarUrl} size={64} radius={22} />
              <p className="text-[17px] font-extrabold text-[var(--color-text)] mt-4">{t('messages.thread_empty_title')}</p>
              <p className="text-[13px] text-[var(--color-text-secondary)] mt-1.5 max-w-[28ch] leading-relaxed">{t('messages.thread_empty_body')}</p>
            </div>
          )}

          {/* Short threads sit just above the composer, where the eye is.
              An auto margin collapses to nothing once the thread overflows. */}
          {(thread.length > 0 || events.length > 0 || sends.length > 0) && <div className="mt-auto" aria-hidden="true" />}
          {/* A polite log, so a screen reader hears a message arrive and who sent it. */}
          <div role="log" aria-live="polite" className="flex flex-col">
          {thread.map(({ msg, newDay, startsGroup, endsGroup }, index) => {
            const around = splitEventsAtDaySeparator(eventsBefore(index), msg.timestamp, newDay);
            return (
            <React.Fragment key={msg.id}>
              {around.above.map(eventLine)}
              {newDay && (
                <div className="flex justify-center my-3">
                  <span className="pq-day-sep">{formatDayLabel(msg.timestamp, now, locale, t('messages.today'), t('messages.yesterday'))}</span>
                </div>
              )}
              {around.below.map(eventLine)}
              <div className={`flex flex-col ${msg.isMe ? 'items-end' : 'items-start'} ${startsGroup ? 'mt-3' : 'mt-1'}`}>
                <div className={`pq-bubble ${msg.isMe ? 'pq-bubble--me' : 'pq-bubble--them'}${startsGroup ? '' : ' pq-bubble--joined'}`}>
                  <span className="sr-only">{msg.isMe ? t('messages.report_you') : displayName}: </span>
                  <p className="pq-bubble-text">{msg.text}</p>
                </div>
                {endsGroup && (
                  <time className="pq-msg-time mt-1 px-1" dateTime={msg.timestamp.toISOString()}>
                    {msg.timestamp.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })}
                  </time>
                )}
              </div>
            </React.Fragment>
            );
          })}
          {trailingEvents.map(eventLine)}
          </div>
          {sends.map(send => (
            <PendingBubble
              key={send.id}
              send={send}
              historical={closed || ended || send.attempt !== activeAttempt}
              checking={checkingSendId === send.id}
              busy={sending || offline}
              canEdit={!inputText}
              onRetry={() => { void deliver(send); }}
              onEdit={() => { updateSend(activeConversationId, send.id, null); setDraftText(send.text); composerInputRef.current?.focus(); }}
              onCheck={() => { void checkSend(send); }}
            />
          ))}
          {earlierDrafts.map(draft => (
            <div key={draft.attempt} className="mt-4 rounded-2xl border border-[var(--color-border)] p-3 text-[13px]">
              <p className="font-bold text-[var(--color-text-secondary)]">{t('messages.earlier_draft')}</p>
              <p className="mt-1 text-[var(--color-text)] break-words whitespace-pre-wrap">{draft.text}</p>
              <button type="button" className="pq-send-action mt-2"
                onClick={() => { void navigator.clipboard?.writeText(draft.text!).then(() => showToast(t('messages.copied'))); }}>
                {t('messages.copy_text')}
              </button>
            </div>
          ))}
          <div ref={messagesEndRef} />
        </div>

        {/* Local quick replies (Messages D-04): shown only while the message box is
            empty and no failure is showing, so a tap can never overwrite what the
            driver typed. A tap fills the box; sending is always a separate tap. */}
        {showQuickReplies && (
          <div role="group" aria-label={t('messages.quick_replies_aria')} className="shrink-0 px-4 pt-1 pb-2.5 flex items-center gap-2 overflow-x-auto no-scrollbar">
            {quickReplyTexts.map(reply => (
              <button key={reply} type="button" onClick={() => fillQuickReply(reply)} className="pq-smart-chip shrink-0">
                {reply}
              </button>
            ))}
          </div>
        )}

        {visibleActionToast && (
          <div role={toastIsError ? 'alert' : 'status'} className="shrink-0 px-4 pb-2">
            <p className={`pq-inline-note${toastIsError ? ' pq-inline-note--error' : ''}`}>{visibleActionToast}</p>
          </div>
        )}

        {showDeleteConfirm && (
          <AccessibleModal
            ariaLabel={t(activeConversation?.kind === 'ping' ? 'messages.remove_title' : 'messages.delete_confirm_title')}
            initialFocusRef={deleteCancelRef}
            returnFocusRef={menuTriggerRef}
            onDismiss={deletingChat ? undefined : closeDeleteConfirm}
            overlayClassName="absolute inset-0 z-50 bg-black/50 flex items-end justify-center pb-10"
            panelClassName="bg-[var(--color-surface)] rounded-3xl p-6 mx-4 w-full max-w-sm max-h-[calc(100%-4rem)] overflow-y-auto border border-[var(--color-border)] shadow-2xl"
          >
              <p className="text-base font-bold text-[var(--color-text)] text-center mb-1">{t(activeConversation?.kind === 'ping' ? 'messages.remove_title' : 'messages.delete_confirm_title')}</p>
              <p className="text-sm text-[var(--color-text-secondary)] text-center mb-6">{t(activeConversation?.kind === 'ping' ? 'messages.remove_body' : 'messages.delete_confirm_body')}</p>
              <div className="flex gap-3">
                <button ref={deleteCancelRef} onClick={closeDeleteConfirm} className="flex-1 py-3 rounded-2xl border border-[var(--color-border)] text-[var(--color-text)] font-semibold text-sm">
                  {t('messages.cancel')}
                </button>
                <button onClick={doDeleteChat} disabled={deletingChat} className="flex-1 py-3 rounded-2xl bg-red-500/20 border border-red-500/40 text-[var(--color-danger)] font-bold text-sm disabled:opacity-50">
                  {t(activeConversation?.kind === 'ping' ? 'messages.remove' : 'messages.delete')}
                </button>
              </div>
          </AccessibleModal>
        )}

        {showBlockConfirm && (
          <AccessibleModal
            ariaLabel={t('messages.block_title', { name: displayName })}
            initialFocusRef={blockCancelRef}
            returnFocusRef={menuTriggerRef}
            onDismiss={() => setShowBlockConfirm(false)}
            overlayClassName="absolute inset-0 z-50 bg-black/50 flex items-end justify-center pb-10"
            panelClassName="bg-[var(--color-surface)] rounded-3xl p-6 mx-4 w-full max-w-sm max-h-[calc(100%-4rem)] overflow-y-auto border border-[var(--color-border)] shadow-2xl"
          >
              <p className="text-base font-bold text-[var(--color-text)] text-center mb-1">{t('messages.block_title', { name: displayName })}</p>
              <ul className="list-disc pl-5 mb-6 space-y-1.5 text-sm text-[var(--color-text-secondary)]">
                <li>{t('messages.block_point_messages')}</li>
                <li>{t('messages.block_point_pings')}</li>
                <li>{t('messages.block_point_claim')}</li>
                <li>{t('messages.block_point_quiet', { name: displayName.replace(/\.$/, '') })}</li>
              </ul>
              <div className="flex gap-3">
                <button ref={blockCancelRef} onClick={() => setShowBlockConfirm(false)} className="flex-1 py-3 rounded-2xl border border-[var(--color-border)] text-[var(--color-text)] font-semibold text-sm">
                  {t('messages.cancel')}
                </button>
                <button onClick={() => { setShowBlockConfirm(false); handleBlockUser(); }} className="flex-1 py-3 rounded-2xl bg-red-500/20 border border-red-500/40 text-[var(--color-danger)] font-bold text-sm">
                  {t('messages.block_confirm')}
                </button>
              </div>
          </AccessibleModal>
        )}

        {showReportModal && activeConversation && (
          <ReportSheet
            userId={user.id}
            targetUid={activeConversation.otherUser.id}
            targetName={displayName}
            conversationId={activeConversation.id}
            messages={messages}
            hasMoreOlder={hasMoreOlder}
            onLoadOlder={loadOlderMessages}
            returnFocusRef={menuTriggerRef}
            onClose={() => setShowReportModal(false)}
            onSent={() => { setShowReportModal(false); showToast(t('messages.toast_reported')); }}
            onFailed={() => showToast(t('messages.toast_report_failed'), true)}
          />
        )}

        {visibleModerationError && (
          <div role="alert" className="shrink-0 px-4 pb-2">
            <p className="pq-inline-note pq-inline-note--error">{visibleModerationError}</p>
          </div>
        )}

        {pendingBlocks.includes(threadOtherUserId)
          && (blockUnconfirmed === threadOtherUserId || !blockWritesRef.current.has(threadOtherUserId)) && (
          <div role="alert" className="shrink-0 px-4 py-2 flex flex-wrap items-center gap-2">
            <p className="pq-inline-note pq-inline-note--error w-full">{t('messages.block_unconfirmed')}</p>
            <button type="button" className="pq-send-action" disabled={checkingBlock} aria-busy={checkingBlock}
              onClick={() => { void checkBlock(threadOtherUserId); }}>
              {t(checkingBlock ? 'messages.checking' : 'messages.check_again')}
            </button>
            <button type="button" className="pq-send-action" onClick={() => { void writeBlock(threadOtherUserId); }}>
              {t('messages.block_again')}
            </button>
          </div>
        )}

        {/* Composer. Bottom padding follows the home-indicator inset; there is
            no bottom nav inside a conversation to clear. There is none either
            while the conversation could not be loaded. */}
        {loadFailed ? null : closed ? (
          <div role="status" className="pq-composer shrink-0 px-4 pt-3 flex gap-2" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 14px)' }}>
            <Lock size={16} aria-hidden="true" className="shrink-0 mt-0.5 text-[var(--color-text-secondary)]" />
            <div>
              <p className="text-[14px] font-bold text-[var(--color-text)]">{t('messages.closed_title')}</p>
              <p className="text-[13px] text-[var(--color-text-secondary)]">{t('messages.closed_body')}</p>
            </div>
          </div>
        ) : ended ? (
          <div role="status" className="pq-composer shrink-0 px-4 pt-3" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 14px)' }}>
            <p className="text-[14px] font-bold text-[var(--color-text)]">{t(eventLabelKey(activeConversation!.endReason) ?? 'messages.status_ended')}</p>
            <p className="text-[13px] text-[var(--color-text-secondary)]">{t('messages.ended_body')}</p>
            {restartUsed && <p className="text-[13px] text-[var(--color-text-secondary)] mt-2">{t('messages.restart_used')}</p>}
            {restartOffered && (
              <>
                <p className="text-[13px] text-[var(--color-text-secondary)] mt-2">{t('messages.restart_hint')}</p>
                <button type="button" onClick={startNewRequest} disabled={startingRequest} aria-busy={startingRequest}
                  className="w-full mt-2 py-3 rounded-2xl border border-[var(--color-border)] text-[var(--color-text)] font-bold text-sm disabled:opacity-50">
                  {t('messages.restart')}
                </button>
              </>
            )}
          </div>
        ) : (
        <div className="pq-composer shrink-0 px-3 pt-2.5" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom, 0px) + 10px)' }}>
          {inputText.length > MESSAGE_COUNTER_FROM && (
            <p className={`text-right text-[12px] mb-1 ${inputText.length > MESSAGE_MAX_LENGTH ? 'font-bold text-[var(--color-danger)]' : 'text-[var(--color-text-secondary)]'}`} role="status">
              {inputText.length > MESSAGE_MAX_LENGTH
                ? t('messages.too_long', { count: String(inputText.length - MESSAGE_MAX_LENGTH) })
                : `${inputText.length}/${MESSAGE_MAX_LENGTH}`}
            </p>
          )}
          <div className="pq-composer-field flex items-end gap-2 pl-4 pr-1 py-1">
            <textarea
              rows={1}
              key={activeConversationId}
              ref={composerInputRef}
              value={inputText}
              onChange={(e) => setDraftText(e.target.value)}
              onFocus={() => { composerFocusedRef.current = true; }}
              onBlur={() => { composerFocusedRef.current = false; }}
              placeholder={t('messages.type_placeholder')}
              aria-label={t('messages.type_placeholder')}
              {...{ enterKeyHint: 'send' }}
              // 16px: anything smaller makes iOS Safari zoom the page on focus.
              className="pq-composer-input pq-composer-textarea flex-1 min-w-0 bg-transparent border-none outline-none text-[var(--color-text)] text-[16px]"
              // Enter sends; Shift+Enter is a new line. While an IME is composing, Enter confirms the candidate.
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.shiftKey || (e.nativeEvent as KeyboardEvent)?.isComposing) return;
                e.preventDefault?.();
                handleSend(inputText);
              }}
            />
            <button
              onClick={() => handleSend(inputText)}
              disabled={!inputText.trim() || inputText.trim().length > MESSAGE_MAX_LENGTH || sending || offline}
              aria-busy={sending}
              aria-label={t('messages.send_aria')}
              className="pq-send focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:outline-none"
            >
              {sending
                ? <InlineLoader size={18} />
                : <Send size={18} aria-hidden="true" className="-ml-0.5" />}
            </button>
          </div>
        </div>
        )}
      </div>
    );
  }

  // A conversation nobody has written in yet is listed only for the driver who opened it.
  const listed = markBlockedConversations(conversations, blockedIds)
    .filter(conv => conv.kind !== 'ping' || !!conv.lastMessage || conv.startedBy === user.id);
  const isPrevious = (conv: any) => isConversationClosed(conv) || isConversationEnded(conv);
  const previousThreads = listed.filter(isPrevious);
  const sections = previousThreads.length === 0
    ? [{ key: 'all', title: '', items: listed }]
    : [
      { key: 'active', title: t('messages.section_active'), items: listed.filter(conv => !isPrevious(conv)) },
      { key: 'previous', title: t('messages.section_previous'), items: previousThreads },
    ].filter(section => section.items.length > 0);
  // Blocked and removed-from-you conversations never count as unread.
  const unreadThreads = listed.filter(conv => {
    const lastRead = parseInt(localStorage.getItem(chatReadMarkerKey(user.id, conv.id)) || '0', 10);
    return !isConversationClosed(conv) && conv.lastMessageTimestamp.getTime() > lastRead && conv.lastSenderId !== user.id;
  });
  const now = new Date();
  // Offline, or showing this phone's copy: parking states are the last known ones.
  const stale = offline || listState === 'cached';
  const savedAt = stale ? readMessageStore(user.id).savedAt : 0;
  const rowStatus = (conv: any) => {
    if (stale && !isPrevious(conv)) return { tone: 'stale' as const, label: t('messages.status_not_current'), detail: '' };
    return conversationPingStatus({
      chat: conv, ping: conv.pingId ? rowPings[conv.pingId] : null, userId: user.id, name: '', nowMs: Date.now(), t,
      formatTime: () => '',
    });
  };

  return (
    <div className="mobile-primary-screen mobile-safe-top md:pt-4 md:pb-6 h-full flex flex-col bg-[var(--color-bg)] max-w-md mx-auto w-full">
      {/* Header — centred like Nearby Activity. No Back control on phones:
          Messages is a bottom-nav destination. The nav is md:hidden, so on
          wider screens Back is the only way out of this full-screen overlay
          and stays. */}
      <header className="relative px-5 pt-1.5 pb-3 shrink-0 text-center">
        <button
          onClick={onBack}
          aria-label={t('messages.back_aria')}
          className="pq-icon-btn hidden md:flex absolute left-3 top-0 bg-[var(--color-overlay)] border border-[var(--color-border)]"
        >
          <ArrowLeft size={18} aria-hidden="true" />
        </button>
        <h1 className="text-[22px] font-extrabold text-[var(--color-text)] leading-tight tracking-tight">{t('messages.title')}</h1>
        <p className="text-[13px] text-[var(--color-text-secondary)] mt-1">{t('messages.subtitle')}</p>
        {stale && (
          <p className="pq-offline-note mt-2" role="status">
            <WifiOff size={14} aria-hidden="true" className="shrink-0 mt-0.5" />
            {savedAt
              ? t('messages.offline_list', { time: new Date(savedAt).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }) })
              : t('messages.offline_no_copy')}
          </p>
        )}
      </header>

      {/* Conversation List */}
      <div className="flex-1 overflow-y-auto no-scrollbar px-4 pt-2 flex flex-col">
        {listed.length === 0 && listState === 'error' ? (
          <LoadFailure title={t('messages.list_failed_title')} body={t('messages.list_failed_body')}
            onRetry={() => { setListState('loading'); setListRetry(n => n + 1); }} />
        ) : listed.length === 0 && listState === 'loading' ? (
          <SectionLoader size={48} className="flex-1 gap-3 text-[var(--color-text-secondary)]">
            <p className="text-[13px] font-semibold">{t('messages.loading_list')}</p>
          </SectionLoader>
        ) : listed.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center px-8 pb-14 text-center">
            <span className="pq-tool-icon" aria-hidden="true" style={{ width: 60, height: 60, borderRadius: 20 }}>
              <MessageSquare size={26} />
            </span>
            <h2 className="text-[19px] font-extrabold text-[var(--color-text)] tracking-tight mt-6">{t('messages.empty')}</h2>
            <p className="text-[14px] text-[var(--color-text-secondary)] mt-2 max-w-[30ch] leading-relaxed">{t('messages.empty_hint')}</p>
          </div>
        ) : (
          <>
            {sections.map(section => (
            <React.Fragment key={section.key}>
            {section.title && <h2 className="text-[13px] font-extrabold text-[var(--color-text)] mt-3 mb-2">{section.title}</h2>}
            {section.title && stale && <p className="text-[12px] text-[var(--color-text-secondary)] -mt-1.5 mb-2">{t('messages.last_known')}</p>}
            <ul className="space-y-2.5" role="list">
              {section.items.map(conv => {
                const hasUnread = unreadThreads.includes(conv);
                const convDisplayName = userProfilesCache[conv.otherUser.id]?.name || t('messages.anonymous');
                const fromMe = conv.lastSenderId === user.id;

                return (
                  <li key={conv.id}>
                    <button
                      data-thread=""
                      onClick={() => setActiveConversationId(conv.id)}
                      className={`pq-thread${hasUnread ? ' pq-thread--unread' : ''} w-full text-left rounded-[22px] p-4 flex items-center gap-3.5 focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:outline-none`}
                    >
                      <span className="relative shrink-0">
                        <Avatar name={convDisplayName} url={userProfilesCache[conv.otherUser.id]?.avatarUrl} size={48} radius={16} />
                        {hasUnread && <span className="pq-unread-dot" aria-hidden="true" />}
                      </span>

                      <span className="block flex-1 min-w-0">
                        <span className="flex items-baseline gap-2">
                          <span className={`pq-thread-name flex-1 truncate text-[15px] text-[var(--color-text)] ${hasUnread ? 'font-extrabold' : 'font-bold'}`}>
                            {convDisplayName}
                          </span>
                          <span className={`shrink-0 text-[11.5px] tabular-nums ${hasUnread ? 'pq-accent-text font-bold' : 'text-[var(--color-text-secondary)]'}`}>
                            {formatThreadTime(conv.lastMessageTimestamp, now, locale, t('messages.yesterday'))}
                          </span>
                        </span>
                        {hasUnread && <span className="sr-only">{t('messages.unread_sr')}</span>}
                        <ThreadStatusLine status={rowStatus(conv)} address={conv.relatedSpotTitle} />
                        <span className={`block truncate text-[13px] mt-0.5 ${hasUnread ? 'text-[var(--color-text)] font-semibold' : 'text-[var(--color-text-secondary)]'}`}>
                          {fromMe && conv.lastMessage && <span className="text-[var(--color-text-secondary)] font-medium">{t('messages.you_prefix')}</span>}
                          {conv.lastMessage}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            </React.Fragment>
            ))}

            {/* Fills the space under a short list with a calm end-of-list
                marker instead of a stray caption. "Caught up" is only claimed
                when nothing is unread. */}
            {unreadThreads.length === 0 && (
              <div className="flex-1 min-h-[160px] flex flex-col items-center justify-center text-center pt-6 pb-10">
                <span className="pq-caught-up-icon mb-3" aria-hidden="true">
                  <CheckCheck size={20} />
                </span>
                <p className="text-[14px] font-bold text-[var(--color-text)]">{t('messages.all_caught_up')}</p>
                <p className="text-[12.5px] text-[var(--color-text-secondary)] mt-1">{t('messages.all_caught_up_hint')}</p>
              </div>
            )}
          </>
        )}
      </div>
      {visibleActionToast && (
        <div role={toastIsError ? 'alert' : 'status'} className="shrink-0 px-4 pb-2">
          <p className={`pq-inline-note${toastIsError ? ' pq-inline-note--error' : ''}`}>{visibleActionToast}</p>
        </div>
      )}
      {setView && (
        <NavigationBar
          currentView={AppView.MESSAGES}
          setView={setView}
          unreadMessagesCount={unreadMessagesCount}
          pendingUpdatesCount={pendingUpdatesCount}
        />
      )}
    </div>
  );
};
