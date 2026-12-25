import React, { useRef, useState } from 'react';
import { getApp } from 'firebase/app';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { addDoc, collection, serverTimestamp } from 'firebase/firestore';
import { db } from '../firebase';
import { isRefusal } from '../utils/messageStore';
import { AccessibleModal } from './AccessibleModal';
import { pickReportEvidence, reportEvidenceHash, REPORT_NOTE_MAX, REPORT_SELECT_MAX, type EvidenceSource } from '../utils/reportEvidence';
import { t } from '../i18n';

// Reason values are what the server stores (English); only the label is translated.
const REASONS = [
  ['Harassment or abuse', 'messages.report_harassment'],
  ['Inappropriate messages', 'messages.report_inappropriate'],
  ['Spam', 'messages.report_spam'],
  ['Scam or fraud', 'messages.report_scam'],
  ['Other', 'messages.report_other'],
] as const;

interface ReportSheetProps {
  userId: string;
  targetUid: string;
  targetName: string;
  conversationId: string;
  messages: EvidenceSource[];
  /** The oldest loaded message has an unloaded one before it, so its context can't be previewed. */
  hasMoreOlder: boolean;
  onLoadOlder: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  onSent: () => void;
  onFailed: () => void;
}

const newOpId = () => (typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID()
  : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export const ReportSheet: React.FC<ReportSheetProps> = ({
  userId, targetUid, targetName, conversationId, messages, hasMoreOlder, onLoadOlder,
  returnFocusRef, onClose, onSent, onFailed,
}) => {
  const [reason, setReason] = useState('');
  const [picking, setPicking] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [outside, setOutside] = useState(false);
  const [note, setNote] = useState('');
  const [needsReview, setNeedsReview] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  // One operation id per report as written: a retry of the same report reuses it.
  const attemptRef = useRef<{ key: string; opId: string } | null>(null);

  const evidence = outside ? [] : pickReportEvidence(messages, selectedIds);
  const sentNote = outside ? note.trim() : '';
  const fingerprint = JSON.stringify(evidence.map(m => [m.id, m.selected, m.text]));
  // Messages the reporter has not been shown are never sent without a second tap (F-02).
  const seenRef = useRef(fingerprint);
  const selectable = hasMoreOlder ? messages.slice(1) : messages;
  const chosenCount = evidence.filter(m => m.selected).length;

  const toggle = (id: string) => setSelectedIds(ids => (ids.includes(id)
    ? ids.filter(other => other !== id)
    : ids.length < REPORT_SELECT_MAX ? [...ids, id] : ids));

  const finishPicking = () => {
    seenRef.current = fingerprint; // the preview below the list is on screen.
    setPicking(false);
  };

  const send = async () => {
    if (!reason || sendingRef.current) return;
    if (seenRef.current !== fingerprint) {
      seenRef.current = fingerprint;
      setNeedsReview(true);
      return;
    }
    sendingRef.current = true;
    setSending(true);
    setUnconfirmed(false);
    try {
      const selected = evidence.filter(m => m.selected).map(m => m.id);
      const key = JSON.stringify([reason, selected, sentNote]);
      if (attemptRef.current?.key !== key) attemptRef.current = { key, opId: newOpId() };
      try {
        await httpsCallable(getFunctions(getApp(), 'us-central1'), 'submitReport')({
          opId: attemptRef.current.opId,
          targetUid,
          conversationId,
          selectedMessageIds: selected,
          reason,
          ...(sentNote ? { note: sentNote } : {}),
          previewHash: await reportEvidenceHash(evidence),
        });
      } catch (e: any) {
        // A server that does not have submitReport yet: file the report the way installed clients do.
        if (e?.code !== 'functions/not-found' && e?.code !== 'functions/unimplemented') throw e;
        await addDoc(collection(db, 'reports'), {
          reporterId: userId,
          reportedUserId: targetUid,
          type: 'behavior',
          reason,
          status: 'pending',
          conversationId,
          createdAt: serverTimestamp(),
        });
      }
      onSent();
    } catch (e: any) {
      if (e?.details?.code === 'evidence-changed') {
        setNeedsReview(true);
      } else if (e?.code?.startsWith?.('functions/') && !isRefusal(e)) {
        // No answer is not a refusal. Sending again reuses the operation id, so it files once.
        console.error('Report not confirmed:', e);
        setUnconfirmed(true);
      } else {
        console.error('Error reporting user:', e);
        onFailed();
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <AccessibleModal
      ariaLabel={t('messages.report_title')}
      initialFocusRef={cancelRef}
      returnFocusRef={returnFocusRef}
      onDismiss={sending ? undefined : onClose}
      overlayClassName="absolute inset-0 z-50 bg-black/50 flex items-end justify-center"
      panelClassName="bg-[var(--color-surface)] rounded-t-3xl p-5 w-full max-w-md max-h-[90%] overflow-y-auto border border-[var(--color-border)] shadow-2xl"
    >
      <h3 className="font-bold text-[var(--color-text)] mb-1">{t('messages.report_title')}</h3>
      <p className="text-xs text-[var(--color-text-secondary)] mb-3">{t('messages.report_subtitle')}</p>

      <div className="space-y-2" role="radiogroup" aria-label={t('messages.report_subtitle')}>
        {REASONS.map(([value, label]) => (
          <button key={value} type="button" role="radio" aria-checked={reason === value} onClick={() => setReason(value)}
            className={`w-full min-h-11 py-2.5 rounded-xl text-sm font-semibold border text-[var(--color-text)] text-left px-4 ${reason === value ? 'border-[#38bdf8] bg-[#38bdf8]/10' : 'border-[var(--color-border)] bg-white/5'}`}>
            {t(label)}
          </button>
        ))}
      </div>

      {!outside && (
        <button type="button" onClick={() => (picking ? finishPicking() : setPicking(true))} aria-expanded={picking}
          className="w-full min-h-11 mt-3 py-2.5 rounded-xl text-sm font-bold border border-[var(--color-border)] text-[var(--color-text)]">
          {picking ? t('messages.report_done')
            : selectedIds.length ? t('messages.report_selected', { count: String(selectedIds.length) }) : t('messages.report_select')}
        </button>
      )}
      {picking && !outside && (
        <div className="mt-2">
          <p className="text-xs text-[var(--color-text-secondary)] mb-2">{t('messages.report_pick_hint')}</p>
          {hasMoreOlder && (
            <button type="button" onClick={onLoadOlder} className="pq-day-sep min-h-11 px-4 mb-2">{t('messages.load_earlier')}</button>
          )}
          {selectable.map(m => (
            <label key={m.id} className="flex items-start gap-2 min-h-11 py-2 text-sm text-[var(--color-text)]">
              <input type="checkbox" checked={selectedIds.includes(m.id)} onChange={() => toggle(m.id)} />
              <span className="min-w-0 break-words">
                <strong>{m.senderId === userId ? t('messages.report_you') : targetName}</strong> {m.text}
              </span>
            </label>
          ))}
        </div>
      )}

      <label className="flex items-start gap-2 mt-3 min-h-11 text-sm text-[var(--color-text)]">
        <input type="checkbox" checked={outside} onChange={() => { setOutside(!outside); setPicking(false); }} />
        <span>{t('messages.report_outside')}</span>
      </label>
      {outside && (
        <textarea value={note} maxLength={REPORT_NOTE_MAX} onChange={e => { setNote(e.target.value); }}
          aria-label={t('messages.report_note')} placeholder={t('messages.report_note')} rows={3}
          className="w-full mt-2 rounded-xl p-3 text-[16px] bg-transparent border border-[var(--color-border)] text-[var(--color-text)]" />
      )}

      <div className="mt-3 rounded-2xl bg-white/5 p-3 text-sm text-[var(--color-text)]">
        <p className="font-bold mb-1">{t('messages.report_what')}</p>
        <p className="text-[var(--color-text-secondary)]">
          {evidence.length
            ? t('messages.report_counts', { selected: String(chosenCount), context: String(evidence.length - chosenCount), total: String(evidence.length) })
            : t('messages.report_no_messages')}
        </p>
        {evidence.map(m => (
          <p key={m.id} className="mt-1 break-words">
            <span className="text-[11px] font-bold mr-2 text-[var(--color-text-secondary)]">
              {m.selected ? t('messages.report_selected_tag') : t('messages.report_context_tag')}
            </span>
            <strong>{m.senderId === userId ? t('messages.report_you') : targetName}</strong> {m.text}
          </p>
        ))}
        {sentNote && (
          <p className="mt-1 break-words">{t('messages.report_your_note')} {sentNote}</p>
        )}
        <p className="text-xs text-[var(--color-text-secondary)] mt-2">{t('messages.report_never')}</p>
      </div>

      {needsReview && (
        <p role="alert" className="pq-inline-note pq-inline-note--error mt-2">{t('messages.report_review')}</p>
      )}
      {unconfirmed && (
        <p role="alert" className="pq-inline-note pq-inline-note--error mt-2">{t('messages.report_unconfirmed')}</p>
      )}
      <button type="button" onClick={send} disabled={!reason || sending} aria-busy={sending}
        className="w-full mt-3 py-3 rounded-2xl font-bold text-sm bg-[#38bdf8] text-[#04121f] disabled:opacity-50">
        {t('messages.report_send')}
      </button>
      <button ref={cancelRef} type="button" onClick={onClose} className="w-full min-h-11 mt-1 text-[var(--color-text-secondary)] text-sm text-center py-2">
        {t('messages.cancel')}
      </button>
    </AccessibleModal>
  );
};
