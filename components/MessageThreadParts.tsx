// Pieces of the Messages thread and inbox (Messages Treatment A). Presentation
// only: the view decides what happened; these say it.
import React from 'react';
import { AlertTriangle, CheckCircle2, ChevronRight, Clock, HelpCircle, Lock, MapPin, Pencil, RotateCcw, WifiOff, Zap } from 'lucide-react';
import { InlineLoader } from './LoadingScreen';
import './messageThread.css';
import { t } from '../i18n';
import type { PingStatus } from '../utils/conversationView';
import type { PendingSend } from '../utils/messageStore';

const STATUS_ICON = { now: Zap, up: Clock, claim: MapPin, parked: CheckCircle2, ended: Lock, stale: WifiOff } as const;

/** One inbox line: what is happening with the spot, then where it is. */
export const ThreadStatusLine: React.FC<{ status: PingStatus | null; address: string }> = ({ status, address }) => {
  if (!status && !address) return null;
  const Icon = status ? STATUS_ICON[status.tone] : MapPin;
  return (
    <span className={`pq-thread-status is-${status?.tone ?? 'ended'}`}>
      <Icon size={13} aria-hidden="true" className="shrink-0" />
      {status && <span className="pq-thread-status-label">{status.label}</span>}
      {status && address && <span aria-hidden="true">·</span>}
      <span className="truncate">{address}</span>
    </span>
  );
};

/** The Ping a conversation is about, under the header, with the way back to it. */
export const PingContextCard: React.FC<{ status: PingStatus | null; address: string; actionLabel?: string; onAction?: () => void }> = ({
  status, address, actionLabel, onAction,
}) => {
  const Icon = status ? STATUS_ICON[status.tone] : MapPin;
  return (
    <div className="pq-ping-card">
      <span className={`pq-ping-card-icon is-${status?.tone ?? 'ended'}`} aria-hidden="true"><Icon size={18} /></span>
      <span className="pq-ping-card-text">
        <span className="line-clamp-2 break-words text-[14px] font-extrabold text-[var(--color-text)]">{address}</span>
        {status && <span className="block text-[12.5px] text-[var(--color-text-secondary)]">{status.detail}</span>}
      </span>
      {onAction && (
        <button type="button" onClick={onAction} className="pq-ping-card-action">
          {actionLabel}<ChevronRight size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  );
};

/** A message of this driver's that the conversation does not (yet) hold. */
export const PendingBubble: React.FC<{
  send: PendingSend;
  /** The parking request it was written in is over: shown as history, with nothing to tap. */
  historical: boolean;
  checking: boolean;
  busy: boolean;
  canEdit: boolean;
  onRetry: () => void;
  onEdit: () => void;
  onCheck: () => void;
}> = ({ send, historical, checking, busy, canEdit, onRetry, onEdit, onCheck }) => (
  <div className="flex flex-col items-end mt-3" data-send-state={send.status}>
    <div className={`pq-bubble pq-bubble--me is-${send.status}`}>
      <span className="sr-only">{t('messages.report_you')}: </span>
      <p className="pq-bubble-text">{send.text}</p>
    </div>
    {send.status === 'sending' && (
      <p className="pq-send-state" role="status"><InlineLoader size={13} />{t('messages.sending')}</p>
    )}
    {send.status === 'failed' && (
      <div className="pq-send-row">
        <p className="pq-send-state is-failed" role="status">
          <AlertTriangle size={13} aria-hidden="true" />{t(historical ? 'messages.not_sent_ended' : 'messages.not_sent')}
        </p>
        {!historical && (
          <>
            <button type="button" className="pq-send-action" onClick={onRetry} disabled={busy}>
              <RotateCcw size={13} aria-hidden="true" />{t('messages.retry')}
            </button>
            <button type="button" className="pq-send-action" onClick={onEdit} disabled={!canEdit}>
              <Pencil size={13} aria-hidden="true" />{t('messages.edit')}
            </button>
          </>
        )}
      </div>
    )}
    {send.status === 'unknown' && (
      <div className="pq-send-row">
        <p className="pq-send-state is-unknown" role="status">
          <HelpCircle size={13} aria-hidden="true" />{t(historical ? 'messages.unconfirmed_ended' : 'messages.unconfirmed')}
        </p>
        {!historical && (
          <button type="button" className="pq-send-action" onClick={onCheck} disabled={checking} aria-busy={checking}>
            {checking ? <InlineLoader size={13} /> : <RotateCcw size={13} aria-hidden="true" />}
            {t(checking ? 'messages.checking' : 'messages.check_again')}
          </button>
        )}
      </div>
    )}
  </div>
);

/** A centred state with one way forward: the thread or the inbox could not be loaded. */
export const LoadFailure: React.FC<{ title: string; body: string; onRetry: () => void }> = ({ title, body, onRetry }) => (
  <div className="flex-1 flex flex-col items-center justify-center text-center px-8 pb-10" role="alert">
    <span className="pq-tool-icon" aria-hidden="true" style={{ width: 60, height: 60, borderRadius: 20 }}><WifiOff size={26} /></span>
    <p className="text-[17px] font-extrabold text-[var(--color-text)] mt-5">{title}</p>
    <p className="text-[13px] text-[var(--color-text-secondary)] mt-1.5 max-w-[32ch] leading-relaxed">{body}</p>
    <button type="button" onClick={onRetry} className="mt-5 px-8 py-3 rounded-2xl border border-[var(--color-border)] text-[var(--color-text)] font-bold text-sm">
      {t('messages.try_again')}
    </button>
  </div>
);
