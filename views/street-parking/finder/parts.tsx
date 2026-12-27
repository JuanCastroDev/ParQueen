import React from 'react';
import { AlertTriangle, CheckCircle2, Clock, Info, MessageSquare, Zap } from 'lucide-react';
import { InlineLoader } from '../../../components/LoadingScreen';
import { driverNameOf, ft } from './format';
import './finder.css';

type BtnKind = 'primary' | 'secondary' | 'danger' | 'link';

interface BtnProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  kind?: BtnKind;
  /** This button's own request is running. Other buttons stay disabled without looking busy. */
  busy?: boolean;
  busyLabel?: string;
}

export function Btn({ kind = 'primary', busy = false, busyLabel, className = '', children, disabled, ...rest }: BtnProps) {
  return (
    <button
      type="button"
      {...rest}
      className={`pqf-btn is-${kind} ${className}`.trim()}
      disabled={!!disabled || busy}
      aria-busy={busy}
    >
      {busy ? [<InlineLoader key="loader" size={16} />, busyLabel ?? children] : children}
    </button>
  );
}

const STATUS_ICON = { now: Zap, up: Clock, ok: CheckCircle2, warn: AlertTriangle, danger: AlertTriangle, muted: Info };

export function Status({ kind, children }: { kind: keyof typeof STATUS_ICON; children: React.ReactNode }) {
  const Icon = STATUS_ICON[kind];
  return (
    <span className={`pqf-status is-${kind}`}>
      <Icon size={16} strokeWidth={2.4} aria-hidden="true" />{children}
    </span>
  );
}

export function Person({ name, sub, onMessage, disabled }: {
  name?: string | null; sub?: string; onMessage?: () => void; disabled?: boolean;
}) {
  const shown = driverNameOf(name);
  return (
    <div className="pqf-person">
      <span className="pqf-avatar" aria-hidden="true">{shown.charAt(0).toUpperCase()}</span>
      <span className="pqf-person-text"><b>{shown}</b>{sub ? <span>{sub}</span> : null}</span>
      {onMessage && (
        <button type="button" className="pqf-msg" onClick={onMessage} disabled={disabled} aria-label={ft('message_name', { name: shown })}>
          <MessageSquare size={17} aria-hidden="true" /><span>{ft('message')}</span>
        </button>
      )}
    </div>
  );
}

export function Note({ tone, icon, title, children, role }: {
  tone: 'warn' | 'ok'; icon: React.ReactNode; title: string; children?: React.ReactNode; role?: 'status' | 'alert';
}) {
  return (
    <div className={`pqf-note is-${tone}`} role={role}>
      {icon}<div><b>{title}</b>{children ? <p>{children}</p> : null}</div>
    </div>
  );
}

export function ErrorNote({ children }: { children: React.ReactNode }) {
  return <div className="pqf-error" role="alert"><AlertTriangle size={18} aria-hidden="true" /><span>{children}</span></div>;
}
