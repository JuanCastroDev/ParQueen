import React from 'react';
import { AlertTriangle, ChevronDown } from 'lucide-react';
import { t } from '../../../i18n';
import { pt } from './pingFormat';

export const Spinner: React.FC = () => <span className="p2-spinner" aria-hidden="true" />;

export const InlineError: React.FC<{ children: React.ReactNode; inline?: boolean }> = ({ children, inline }) => (
  <p className={`p2-error${inline ? ' p4-inline-error' : ''}`} role="alert">
    <AlertTriangle size={16} strokeWidth={2.3} aria-hidden="true" /><span>{children}</span>
  </p>
);

export interface ClockValue { h: number; m: number; ap: 'AM' | 'PM' }

export const clockParts = (at: Date): ClockValue => ({
  h: ((at.getHours() + 11) % 12) + 1,
  m: at.getMinutes(),
  ap: at.getHours() < 12 ? 'AM' : 'PM',
});

export const hour24 = ({ h, ap }: ClockValue) => (h % 12) + (ap === 'PM' ? 12 : 0);

/**
 * The next quarter hour, at least five minutes away. It is shown before anything is
 * scheduled, so it is a visible starting point and not a silent default.
 */
export function nextQuarter(nowMs = Date.now()): Date {
  const at = new Date(nowMs + 5 * 60_000);
  at.setSeconds(0, 0);
  at.setMinutes(Math.ceil(at.getMinutes() / 15) * 15);
  return at;
}

/** Arrow keys move between options, as in a native radio group. */
export function radioKeys(event: React.KeyboardEvent<HTMLElement>): void {
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
    : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
  const at = options.indexOf(document.activeElement as HTMLButtonElement);
  if (at < 0) return;
  event.preventDefault();
  options[(at + step + options.length) % options.length].focus();
}

export const ClockFields: React.FC<{
  value: ClockValue; onChange: (value: ClockValue) => void; disabled?: boolean;
}> = ({ value, onChange, disabled }) => (
  <div className="p2-clock">
    <label className="p2-select"><span className="p2-sr">{pt('hour')}</span>
      <select value={value.h} disabled={disabled} onChange={event => onChange({ ...value, h: Number(event.target.value) })}>
        {Array.from({ length: 12 }, (_, i) => i + 1).map(h => <option key={h} value={h}>{h}</option>)}
      </select>
      <ChevronDown size={16} strokeWidth={2.4} aria-hidden="true" /></label>
    <span className="p2-colon" aria-hidden="true">:</span>
    <label className="p2-select"><span className="p2-sr">{pt('minute')}</span>
      <select value={value.m} disabled={disabled} onChange={event => onChange({ ...value, m: Number(event.target.value) })}>
        {Array.from({ length: 60 }, (_, i) => i).map(m => <option key={m} value={m}>{String(m).padStart(2, '0')}</option>)}
      </select>
      <ChevronDown size={16} strokeWidth={2.4} aria-hidden="true" /></label>
    <div className="p2-ampm" role="radiogroup" aria-label={pt('ampm')} onKeyDown={radioKeys}>
      {(['AM', 'PM'] as const).map(ap => (
        <button key={ap} type="button" role="radio" aria-checked={value.ap === ap} disabled={disabled}
          onClick={() => onChange({ ...value, ap })}>{ap}</button>
      ))}
    </div>
  </div>
);

export const pastTimeError = () => t('ping_modal.future_time_error');
