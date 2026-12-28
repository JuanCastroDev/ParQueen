import React, { useRef, useState } from 'react';
import { getApp } from 'firebase/app';
import { getFunctions, httpsCallable } from 'firebase/functions';

// Operator-assisted erasure of one account (docs/OPERATOR_ACCOUNT_DELETION.md).
// The server decides who may do this and when. This form only sends one account at a
// time and shows what the server answered.

interface ErasureStatus {
  request: null | {
    state: 'waiting' | 'withdrawn' | 'erasing' | 'completed';
    requestId: string;
    ticket: string;
    method: string;
    requestedAt: number;
    eligibleAt: number;
    holdIntact: boolean;
  };
  suspended: boolean;
  deletion: { status: 'not_started' | 'partial' | 'complete'; stepsDone: string[] };
}

const DELETION_TEXT = {
  not_started: 'Nothing has been erased.',
  partial: 'NOT complete. Some data is erased. Run Erase again to finish.',
  complete: 'Erasure complete.',
};

function describeRequest(status: ErasureStatus) {
  const { request, suspended } = status;
  if (!request) return 'No deletion request is recorded.';
  const name = `Request ${request.ticket}: ${request.state}.`;
  if (request.state === 'withdrawn') {
    return suspended
      ? `${name} The account is still suspended. To restore access use Unsuspend, unless it is suspended for another reason too.`
      : name;
  }
  if (request.state !== 'waiting') return name;
  return request.holdIntact
    ? `${name} May be erased from ${new Date(request.eligibleAt).toLocaleString()}.`
    : `${name} The suspension was lifted or replaced, so it cannot be used. Withdraw it, then record a new one.`;
}

const field = 'w-full px-3 py-2 border border-gray-300 rounded-lg text-sm';
const button = 'px-3 py-2 text-sm font-semibold rounded-lg disabled:opacity-50';

export const AccountErasureModal = ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) => {
  const [userId, setUserId] = useState('');
  const [ticket, setTicket] = useState('');
  const [method, setMethod] = useState('');
  const [confirm, setConfirm] = useState('');
  const [status, setStatus] = useState<ErasureStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Which account and ticket the form shows. An answer belongs to the one that asked for it.
  const subject = useRef(0);

  if (!isOpen) return null;

  const id = userId.trim();
  const reference = ticket.trim();

  // Whatever was shown, or is still on its way, belonged to the previous account or ticket.
  const clear = () => { subject.current += 1; setStatus(null); setError(null); setConfirm(''); };

  // Erasing confirms the request on screen, so it has to be on screen and be for this ticket.
  const shown = status?.request?.ticket === reference ? status.request : null;

  const send = async (data: Record<string, string>) => {
    const asked = subject.current;
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const fn = httpsCallable<Record<string, string>, ErasureStatus>(
        getFunctions(getApp(), 'us-central1'), 'adminEraseAccount',
      );
      const result = await fn(data);
      if (subject.current === asked) setStatus(result.data);
    } catch (e: unknown) {
      if (subject.current === asked) {
        setError(e instanceof Error ? e.message : 'The request failed. Check the status before retrying.');
      }
    } finally {
      setBusy(false);
    }
  };

  const close = () => { setUserId(''); setTicket(''); setMethod(''); clear(); onClose(); };

  return (
    <div className="fixed inset-0 bg-black/50 flex justify-center items-center z-50 p-4">
      <div role="dialog" aria-label="Deletion request" className="bg-white rounded-xl shadow-2xl p-6 w-full max-w-md max-h-[90vh] overflow-y-auto">
        <h3 className="text-lg font-bold text-gray-800 mb-1">Deletion request</h3>
        <p className="text-sm text-gray-500 mb-4">
          For a verified request from someone who cannot sign in. Verify ownership and suspend the account first.
          Erasing cannot be undone.
        </p>

        <label className="block text-sm font-semibold text-gray-700 mb-1" htmlFor="erasure-user">Account ID</label>
        <input id="erasure-user" className={`${field} mb-3 font-mono`} value={userId}
          onChange={(e) => { setUserId(e.target.value); clear(); }} />

        <label className="block text-sm font-semibold text-gray-700 mb-1" htmlFor="erasure-ticket">Ticket (no names)</label>
        <input id="erasure-ticket" className={`${field} mb-3`} value={ticket}
          onChange={(e) => { setTicket(e.target.value); clear(); }} />

        <label className="block text-sm font-semibold text-gray-700 mb-1" htmlFor="erasure-method">How ownership was verified</label>
        <select id="erasure-method" className={`${field} mb-3`} value={method} onChange={(e) => setMethod(e.target.value)}>
          <option value="">Choose…</option>
          <option value="carrier_proof">Carrier proof and two account facts</option>
          <option value="account_email">Reply from the verified account e-mail</option>
        </select>

        <div className="flex flex-wrap gap-2 mb-4">
          <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy || !id}
            onClick={() => send({ action: 'status', userId: id })}>Check status</button>
          <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy || !id || !reference || !method}
            onClick={() => send({ action: 'request', userId: id, ticket: reference, method })}>Record request</button>
          <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy || !id || !reference}
            onClick={() => send({ action: 'withdraw', userId: id, ticket: reference })}>Withdraw request</button>
        </div>

        <label className="block text-sm font-semibold text-gray-700 mb-1" htmlFor="erasure-confirm">
          To erase, check status, then type <span className="font-mono">ERASE {id || '<account ID>'}</span>
        </label>
        <input id="erasure-confirm" className={`${field} mb-3 font-mono`} value={confirm}
          onChange={(e) => setConfirm(e.target.value)} />
        <button type="button" className={`${button} w-full bg-red-600 text-white`}
          disabled={busy || !id || !reference || !shown || confirm !== `ERASE ${id}`}
          onClick={() => {
            if (!shown) return;
            setConfirm('');
            send({ action: 'erase', userId: id, ticket: reference, requestId: shown.requestId, confirm: `ERASE ${id}` });
          }}>
          Erase account
        </button>

        <div aria-live="polite" className="mt-4 text-sm">
          {busy && <p className="text-gray-500">Working…</p>}
          {error && <p className="text-red-700">{error}</p>}
          {status && (
            <>
              <p className="font-semibold text-gray-800">{DELETION_TEXT[status.deletion.status]}</p>
              <p className="text-gray-500">{describeRequest(status)}</p>
            </>
          )}
        </div>

        <div className="flex justify-end mt-4">
          <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy} onClick={close}>Close</button>
        </div>
      </div>
    </div>
  );
};
