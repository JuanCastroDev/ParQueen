import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { resolveMessagesAndroidBack } from '../utils/androidBackNavigation';
import { AccessibleModal } from '../components/AccessibleModal';
import { InlineLoader, SectionLoader } from '../components/LoadingScreen';
import { Send, ChevronLeft, MoreVertical, ArrowLeft, MapPin, MessageSquare, CheckCheck, Lock } from 'lucide-react';
import { collection, query, where, onSnapshot, addDoc, doc, setDoc, orderBy, serverTimestamp, getDoc, getDocs, limit, startAfter, updateDoc } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { getApp } from 'firebase/app';
import { db } from '../firebase';
import { fetchPublicProfile } from '../utils/publicProfile';
import { classifyMessage } from '../utils/messageModeration';
import { ReportSheet } from '../components/ReportSheet';
import { canStartNewRequest, conversationEvents, conversationStatusKey, eventLabelKey, isConversationClosed, isConversationEnded, splitEventsAtDaySeparator } from '../utils/conversationView';
import { reportCriticalActionFailure } from '../utils/errorReporting';
import { chatIdForPair, chatShellCreatePayload, chatShellMatchesPair, ensureChatShell } from '../utils/chatShell';
import { QUICK_REPLY_KEYS, quickReplyStageForPing, toQuickReplyPing, type QuickReplyPing } from '../utils/messageQuickReplies';
import { getNextPingPhaseBoundary, timestampToMillis } from '../utils/pingLifecycle';
import { filterVisibleConversations } from '../utils/filterVisibleConversations';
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

type ConversationDraft = {
  text: string;
  revision: number;
};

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
  androidBackRef,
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
  const [drafts, setDrafts] = useState<Record<string, ConversationDraft>>({});
  const draftRevisionRef = useRef(0);
  const activeAttempt: number = conversations.find(c => c.id === activeConversationId)?.attempt ?? 1;
  const activeDraftKey = user?.id && activeConversationId
    ? conversationDraftKey(user.id, activeAttempt > 1 ? `${activeConversationId}#${activeAttempt}` : activeConversationId)
    : null;
  const activeDraftKeyRef = useRef<string | null>(activeDraftKey);
  activeDraftKeyRef.current = activeDraftKey;
  const inputText = activeDraftKey ? drafts[activeDraftKey]?.text || '' : '';
  const [moderationError, setModerationError] = useState('');
  const moderationErrorContextRef = useRef<string | null>(null);
  const moderationErrorGenerationRef = useRef(0);
  const pendingSendOwnersRef = useRef<Map<string, symbol>>(new Map());
  const [pendingSendKeys, setPendingSendKeys] = useState<Set<string>>(() => new Set());
  const sending = activeDraftKey ? pendingSendKeys.has(activeDraftKey) : false;
  // False until the open conversation's first messages snapshot lands, so an
  // empty thread is never shown as "no messages" while it is still loading.
  const [messagesReady, setMessagesReady] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLInputElement>(null);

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
    }, 4000);
  };

  const draftOwnerRef = useRef(user?.id ?? null);
  useEffect(() => {
    const nextOwner = user?.id ?? null;
    if (draftOwnerRef.current === nextOwner) return;
    draftOwnerRef.current = nextOwner;
    setDrafts({});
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

  const handleBlockUser = async () => {
    if (!activeConversation) return;
    const otherUserId = activeConversation.otherUser.id;
    try {
      const currentBlocked = user.blockedUsers || [];
      if (!currentBlocked.includes(otherUserId)) {
        await updateDoc(doc(db, "users", user.id, "private", "social"), {
          blockedUsers: [...currentBlocked, otherUserId]
        });
      }
      showToast(t('messages.toast_blocked'));
      setActiveConversationId(null);
    } catch (e) {
      console.error("Error blocking user:", e);
      showToast(t('messages.toast_block_failed'), true);
    }
  };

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
    const unsubscribe = onSnapshot(q, (snap) => {
      const list = snap.docs.map(docSnap => {
        const data = docSnap.data();
        const otherUserId = data.participants.find((p: string) => p !== user.id) || '';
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
          relatedSpotTitle: data.relatedSpotTitle || ''
        };
      });
      // Sort desc by last message timestamp
      list.sort((a, b) => b.lastMessageTimestamp.getTime() - a.lastMessageTimestamp.getTime());

      setConversations(filterVisibleConversations(list, user?.blockedUsers));
    });
    return () => unsubscribe();
  }, [user?.id, JSON.stringify(user?.blockedUsers)]);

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

    const unsubscribe = onSnapshot(q, (snap) => {
      // Defensive guard: real Firestore never invokes a callback after
      // unsubscribe(), but this protects against that assumption anyway —
      // a callback whose generation has since moved on (conversation
      // switched, or the effect re-ran) must never mutate the current
      // conversation's state.
      if (conversationGenerationRef.current !== myGeneration) return;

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

      setMessages(sortedRetainedMessages());
    });

    return () => {
      unsubscribe();
      // Invalidates any in-flight loadOlderMessages() request captured
      // against this generation, whether due to a conversation switch or a
      // full component unmount.
      conversationGenerationRef.current++;
    };
  }, [activeConversationId, user?.id]);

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
    } catch (e) {
      console.error('Error starting a new request:', e);
      showToast(t('messages.restart_failed'), true);
    } finally {
      setStartingRequest(false);
    }
  };

  // 5. Send message
  const handleSend = async (text: string) => {
    if (!text.trim() || !activeConversationId || !user || !db || !activeDraftKey || pendingSendOwnersRef.current.has(activeDraftKey)) return;
    const sendConversationId = activeConversationId;
    const sendUserId = user.id;
    const sendKey = activeDraftKey;
    const sendSessionToken = accountSessionRef.current.token;
    const submittedDraft = drafts[sendKey];
    const submittedRevision = submittedDraft?.text === text ? submittedDraft.revision : null;
    moderationErrorGenerationRef.current++;
    moderationErrorContextRef.current = null;
    setModerationError('');

    // UX-only pre-check for instant feedback — NOT a security boundary.
    // sendMessage independently re-runs the authoritative check server-side;
    // a client that skipped this call entirely would gain no bypass.
    if (classifyMessage(text.trim())) {
        showModerationError(t('messages.refused'), sendKey);
        return;
    }

    const trimmed = text.trim();
    const pendingOwner = startSendPending(sendKey);
    try {
        const functions = getFunctions(getApp(), 'us-central1');
        const clientRequestId =
            typeof crypto !== 'undefined' && crypto.randomUUID
                ? crypto.randomUUID()
                : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        await httpsCallable(functions, 'sendMessage')({
            chatId: sendConversationId,
            clientRequestId,
            text: trimmed,
            // A message written for an earlier request never lands in a later one.
            ...(activeConversation?.kind === 'ping' ? { attempt: activeConversation.attempt } : {}),
        });
        if (accountSessionRef.current.token !== sendSessionToken) return;
        localStorage.setItem(chatReadMarkerKey(sendUserId, sendConversationId), Date.now().toString());
        if (submittedRevision !== null) {
          setDrafts(prev => {
            const current = prev[sendKey];
            if (!current || current.revision !== submittedRevision || current.text !== text) return prev;
            const next = { ...prev };
            delete next[sendKey];
            return next;
          });
        }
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
        if (activeDraftKeyRef.current !== sendKey) return;
        if (e?.details?.code === 'conversation-unavailable') {
            showToast(t('messages.closed_title'), true, sendKey);
        } else if (e?.details?.code === 'conversation-ended' || e?.details?.code === 'conversation-taken') {
            showToast(t(e.details.code === 'conversation-taken' ? 'messages.open_taken' : 'messages.ended_body'), true, sendKey);
        } else if (code === 'functions/invalid-argument') {
            // Server-side moderation rejection — same banner UX as the
            // client-side pre-check above, same non-localized copy for parity.
            showModerationError(e?.message || "This message couldn't be sent. Please revise and try again.", sendKey);
        } else if (code === 'functions/resource-exhausted') {
            showModerationError(t('messages.rate_limited'), sendKey);
        } else {
            showToast(t('messages.toast_send_failed'), true, sendKey);
        }
    } finally {
        finishSendPending(sendKey, pendingOwner);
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
  const activeClosed = isConversationClosed(activeConversation) || isConversationEnded(activeConversation);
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

  if (activeConversationId) {
    const displayName = userProfilesCache[threadOtherUserId]?.name
      || t('messages.anonymous');

    const otherProfile = userProfilesCache[threadOtherUserId];
    // A block or a removal closes the thread for good; the wording never says which.
    const closed = isConversationClosed(activeConversation);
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
    const restartOffered = canStartNewRequest(activeConversation, user?.id, currentQuickReplyPing?.ping, quickReplyNowMs);
    const now = new Date();

    return (
      <div className="h-full flex flex-col bg-[var(--color-bg)]">
        {/* Thread header. Carries the safe-area inset itself (mobile-safe-top)
            so its surface runs up under the status bar. One back control;
            the bottom nav is hidden inside a conversation. */}
        <header className="pq-chat-header mobile-safe-top md:pt-3 pb-2.5 px-2 shrink-0 relative z-10">
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => activeChatContext ? onBack() : setActiveConversationId(null)}
              aria-label={t('messages.back_chat_aria')}
              className="pq-icon-btn focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:outline-none"
            >
              <ChevronLeft size={24} aria-hidden="true" />
            </button>
            <Avatar name={displayName} url={otherProfile?.avatarUrl} size={40} radius={14} />
            <div className="flex-1 min-w-0 pl-1.5">
              <h1 className="text-[16px] font-extrabold text-[var(--color-text)] leading-tight tracking-tight truncate">{displayName}</h1>
              {threadSpotTitle && (
                <p className="pq-accent-text flex items-center gap-1 text-[12px] font-semibold mt-0.5 min-w-0">
                  <MapPin size={11} aria-hidden="true" className="shrink-0" />
                  <span className="truncate">{statusKey ? `${threadSpotTitle} · ${t(statusKey)}` : threadSpotTitle}</span>
                </p>
              )}
            </div>
            <div className="relative">
              <button
                ref={menuTriggerRef}
                onClick={() => setIsMenuOpen(!isMenuOpen)}
                aria-label={t('messages.menu_aria')}
                aria-haspopup="true"
                aria-expanded={isMenuOpen}
                className="pq-icon-btn text-[var(--color-text-secondary)] focus-visible:ring-2 focus-visible:ring-[#38bdf8] focus-visible:outline-none"
              >
                <MoreVertical size={20} aria-hidden="true" />
              </button>
              {isMenuOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setIsMenuOpen(false)} />
                  <div className="pq-menu absolute right-1 mt-1 w-52 rounded-2xl z-50 overflow-hidden">
                    <button onClick={() => { setIsMenuOpen(false); setShowReportModal(true); }} className="pq-menu-item">
                      {t('messages.report_user')}
                    </button>
                    <button onClick={() => { setIsMenuOpen(false); setShowBlockConfirm(true); }} className="pq-menu-item">
                      {t('messages.block_user')}
                    </button>
                    <button onClick={() => { setIsMenuOpen(false); setShowDeleteConfirm(true); }} className="pq-menu-item pq-menu-item--danger">
                      {t('messages.delete_chat')}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </header>

        {/* Messages Area */}
        <div ref={messagesContainerRef} className="flex-1 overflow-y-auto no-scrollbar px-4 pt-3 pb-4 flex flex-col">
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

          {!messagesReady && (
            <SectionLoader size={48} className="flex-1 gap-3 text-[var(--color-text-secondary)]">
              <p className="text-[13px] font-semibold">{t('messages.loading')}</p>
            </SectionLoader>
          )}

          {messagesReady && messages.length === 0 && events.length === 0 && (
            <div className="flex-1 flex flex-col items-center justify-center text-center px-8 pb-10">
              <Avatar name={displayName} url={otherProfile?.avatarUrl} size={64} radius={22} />
              <p className="text-[17px] font-extrabold text-[var(--color-text)] mt-4">{t('messages.thread_empty_title')}</p>
              <p className="text-[13px] text-[var(--color-text-secondary)] mt-1.5 max-w-[28ch] leading-relaxed">{t('messages.thread_empty_body')}</p>
            </div>
          )}

          {/* Short threads sit just above the composer, where the eye is.
              An auto margin collapses to nothing once the thread overflows. */}
          {(messages.length > 0 || events.length > 0) && <div className="mt-auto" aria-hidden="true" />}
          {grouped.map(({ msg, newDay, startsGroup, endsGroup }, index) => {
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
            ariaLabel={t('messages.delete_confirm_title')}
            initialFocusRef={deleteCancelRef}
            returnFocusRef={menuTriggerRef}
            onDismiss={deletingChat ? undefined : closeDeleteConfirm}
            overlayClassName="absolute inset-0 z-50 bg-black/50 flex items-end justify-center pb-10"
            panelClassName="bg-[var(--color-surface)] rounded-3xl p-6 mx-4 w-full max-w-sm border border-[var(--color-border)] shadow-2xl"
          >
              <p className="text-base font-bold text-[var(--color-text)] text-center mb-1">{t('messages.delete_confirm_title')}</p>
              <p className="text-sm text-[var(--color-text-secondary)] text-center mb-6">{t(activeConversation?.kind === 'ping' ? 'messages.remove_body' : 'messages.delete_confirm_body')}</p>
              <div className="flex gap-3">
                <button ref={deleteCancelRef} onClick={closeDeleteConfirm} className="flex-1 py-3 rounded-2xl border border-[var(--color-border)] text-[var(--color-text)] font-semibold text-sm">
                  {t('messages.cancel')}
                </button>
                <button onClick={doDeleteChat} disabled={deletingChat} className="flex-1 py-3 rounded-2xl bg-red-500/20 border border-red-500/40 text-[var(--color-danger)] font-bold text-sm disabled:opacity-50">
                  {t('messages.delete')}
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
            panelClassName="bg-[var(--color-surface)] rounded-3xl p-6 mx-4 w-full max-w-sm border border-[var(--color-border)] shadow-2xl"
          >
              <p className="text-base font-bold text-[var(--color-text)] text-center mb-1">{t('messages.block_title', { name: displayName })}</p>
              <p className="text-sm text-[var(--color-text-secondary)] text-center mb-6">{t('messages.block_body')}</p>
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

        {/* Composer. Bottom padding follows the home-indicator inset; there is
            no bottom nav inside a conversation to clear. */}
        {closed ? (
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
          <div className="pq-composer-field flex items-center gap-2 pl-4 pr-1">
            <input
              type="text"
              key={activeConversationId}
              ref={composerInputRef}
              value={inputText}
              onChange={(e) => setDraftText(e.target.value)}
              onFocus={() => { composerFocusedRef.current = true; }}
              onBlur={() => { composerFocusedRef.current = false; }}
              placeholder={t('messages.type_placeholder')}
              aria-label={t('messages.type_placeholder')}
              enterKeyHint="send"
              // 16px: anything smaller makes iOS Safari zoom the page on focus.
              className="pq-composer-input flex-1 min-w-0 h-11 bg-transparent border-none outline-none text-[var(--color-text)] text-[16px]"
              // Enter while an IME is composing confirms the candidate, not a send.
              onKeyDown={(e) => e.key === 'Enter' && !(e.nativeEvent as KeyboardEvent)?.isComposing && handleSend(inputText)}
            />
            <button
              onClick={() => handleSend(inputText)}
              disabled={!inputText.trim() || sending}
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
  const listed = conversations.filter(conv => conv.kind !== 'ping' || !!conv.lastMessage || conv.startedBy === user.id);
  const isPrevious = (conv: any) => isConversationClosed(conv) || isConversationEnded(conv);
  const previousThreads = listed.filter(isPrevious);
  const sections = previousThreads.length === 0
    ? [{ key: 'all', title: '', items: listed }]
    : [
      { key: 'active', title: t('messages.section_active'), items: listed.filter(conv => !isPrevious(conv)) },
      { key: 'previous', title: t('messages.section_previous'), items: previousThreads },
    ].filter(section => section.items.length > 0);
  const unreadThreads = listed.filter(conv => {
    const lastRead = parseInt(localStorage.getItem(chatReadMarkerKey(user.id, conv.id)) || '0', 10);
    return conv.lastMessageTimestamp.getTime() > lastRead && conv.lastSenderId !== user.id;
  });
  const now = new Date();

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
        {listed.length > 0 && (
          <div className="flex items-center justify-center gap-2 mt-3.5">
            {unreadThreads.length > 0 && (
              <span className="pq-status-chip pq-status-chip--new">
                <span className="pq-live-dot" aria-hidden="true" />
                {t('messages.unread_count', { count: String(unreadThreads.length) })}
              </span>
            )}
            <span className="pq-status-chip">
              <MessageSquare size={12} aria-hidden="true" />
              {listed.length === 1
                ? t('messages.count_one')
                : t('messages.count_many', { count: String(listed.length) })}
            </span>
          </div>
        )}
      </header>

      {/* Conversation List */}
      <div className="flex-1 overflow-y-auto no-scrollbar px-4 pt-2 flex flex-col">
        {listed.length === 0 ? (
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
            <ul className="space-y-2.5" role="list">
              {section.items.map(conv => {
                const rowStatus = conversationStatusKey(conv);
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
                        <span className={`block truncate text-[13px] mt-0.5 ${hasUnread ? 'text-[var(--color-text)] font-semibold' : 'text-[var(--color-text-secondary)]'}`}>
                          {fromMe && conv.lastMessage && <span className="text-[var(--color-text-secondary)] font-medium">{t('messages.you_prefix')}</span>}
                          {conv.lastMessage}
                        </span>
                        {conv.relatedSpotTitle && (
                          <span className="pq-spot-chip mt-2">
                            <MapPin size={10} aria-hidden="true" className="shrink-0" />
                            <span className="truncate">{rowStatus ? `${t(rowStatus)} · ${conv.relatedSpotTitle}` : conv.relatedSpotTitle}</span>
                          </span>
                        )}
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
