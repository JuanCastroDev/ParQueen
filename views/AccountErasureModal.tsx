import React, { useRef, useState } from 'react';
import { getApp } from 'firebase/app';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

// Operator-assisted erasure of one account (docs/OPERATOR_ACCOUNT_DELETION.md).
// The server decides who may do this and when. This form only sends one account at a
// time and shows what the server answered. Where the server asks for a security key, it
// answers with a challenge for that exact action, and the action is sent again with it.

interface ErasureStatus {
  request: null | {
    state: 'waiting' | 'withdrawn' | 'erasing' | 'completed';
    requestId: string;
    ticket: string;
    method: string;
    // null: the stored time cannot be read.
    requestedAt: number | null;
    eligibleAt: number | null;
    holdIntact: boolean;
    notice?: null | { kind: 'sent' | 'exception'; code: string; recordedAt: number | null };
  };
  suspended: boolean;
  deletion: { status: 'not_started' | 'partial' | 'complete'; stepsDone: string[] };
  identity?: { username: string | null; phoneEnds: string | null; created: string | null };
}
interface ControlStatus {
  control?: { state: 'open' | 'closed' | 'halted' | 'unverifiable'; until: number | null };
  active?: boolean;
}
type Answer = Partial<ErasureStatus> & ControlStatus & {
  authorization?: Parameters<typeof startAuthentication>[0]['optionsJSON'];
};

const CONTROL_TEXT = {
  open: 'Erasing is open',
  closed: 'Erasing is closed.',
  halted: 'HALTED. Nothing can be recorded, erased or resumed until it is recovered.',
  unverifiable: 'The control record is missing or unreadable. Nothing can be erased until it is recovered.',
};
const NOTICES = [
  ['notice:account_email', 'Told by the verified account e-mail'],
  ['notice:account_phone', 'Told by the account phone number'],
  ['notice:support_conversation', 'Told in the support conversation'],
  ['notice_exception:no_contact_route', 'Exception: no way to reach them'],
  ['notice_exception:contact_unsafe', 'Exception: telling them is unsafe'],
];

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
  if (request.eligibleAt === null) return `${name} Its time cannot be read, so it cannot be used. Withdraw it, then record a new one.`;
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
  // Calls still on their way. Halt now can be pressed while an erasure runs, so there can be more than one.
  const [pending, setPending] = useState(0);
  const busy = pending > 0;
  const [notice, setNotice] = useState('');
  const [control, setControl] = useState<ControlStatus | null>(null);
  // A halt belongs to no account, so a failed one stays on screen whatever the form shows by then.
  const [haltError, setHaltError] = useState<string | null>(null);
  // Calls are numbered as they start. Once a later one has shown the control record, an earlier one's answer about it
  // is dropped: it may have been read before the halt.
  const calls = useRef({ started: 0, shown: 0 });
  const [setup, setSetup] = useState<string | null>(null);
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
    const call = (calls.current.started += 1);
    const halting = data.action === 'halt';
    setPending((n) => n + 1);
    if (halting) { setHaltError(null); setControl(null); } else { setError(null); setStatus(null); }
    try {
      const fn = httpsCallable<Record<string, unknown>, Answer>(
        getFunctions(getApp(), 'us-central1'), 'adminEraseAccount',
      );
      let result = await fn(data);
      if (result.data.authorization) {
        // Not for an account or ticket the form has already moved away from.
        if (subject.current !== asked) return;
        result = await fn({ ...data, assertion: await startAuthentication({ optionsJSON: result.data.authorization }) });
      }
      if (result.data.control && call > calls.current.shown) {
        calls.current.shown = call;
        setControl(result.data);
        if (result.data.control.state === 'halted') setHaltError(null);
      }
      if (subject.current === asked && result.data.deletion) setStatus(result.data as ErasureStatus);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : 'The request failed. Check the status before retrying.';
      if (halting && call > calls.current.shown) setHaltError(message);
      if (!halting && subject.current === asked) setError(message);
    } finally {
      setPending((n) => n - 1);
    }
  };

  // The public half of a new security key, for the founder's activation tool. Nothing is sent anywhere:
  // the server trusts only the keys in a signed activation.
  const createKeyRecord = async () => {
    setError(null);
    try {
      const random = (size: number) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(size))))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const challenge = random(32);
      const response = await startRegistration({ optionsJSON: {
        challenge, rp: { id: window.location.hostname, name: 'ParQueen operator' },
        user: { id: random(16), name: 'operator-deletion', displayName: 'Operator deletion' },
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }], attestation: 'none',
        authenticatorSelection: { userVerification: 'required', residentKey: 'discouraged' },
      } });
      setSetup(JSON.stringify({ challenge, response }));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'No key record was created.');
    }
  };

  const recordNotice = () => {
    if (!shown) return;
    const [action, code] = notice.split(':');
    send({ action, userId: id, ticket: reference, requestId: shown.requestId, [action === 'notice' ? 'channel' : 'exception']: code });
  };

  const close = () => { setNotice(''); setControl(null); setHaltError(null); setSetup(null); setUserId(''); setTicket(''); setMethod(''); clear(); onClose(); };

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

        <label className="block text-sm font-semibold text-gray-700 mb-1" htmlFor="erasure-notice">Telling the account holder</label>
        <div className="flex gap-2 mb-4">
          <select id="erasure-notice" className={field} value={notice} onChange={(e) => setNotice(e.target.value)}>
            <option value="">Choose…</option>
            {NOTICES.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
          </select>
          <button type="button" className={`${button} bg-gray-100 text-gray-700`}
            disabled={busy || !id || !reference || !notice || shown?.state !== 'waiting'} onClick={recordNotice}>Record notice</button>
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
              {status.identity && (
                <p className="text-gray-700">
                  Compare with the request: username {status.identity.username ?? 'none'}, phone ends {status.identity.phoneEnds ?? 'unknown'},
                  created {status.identity.created ?? 'unknown'}.
                </p>
              )}
              {status.request?.state === 'waiting' && status.request.method !== 'owner_started' && (
                <p className="text-gray-500">
                  {status.request.notice
                    ? `Notice (${status.request.notice.code.replace(/_/g, ' ')}) recorded ${status.request.notice.recordedAt === null ? 'at a time that cannot be read. Record it again' : new Date(status.request.notice.recordedAt).toLocaleString()}.`
                    : 'No notice to the account holder is recorded yet.'}
                </p>
              )}
            </>
          )}
        </div>

        <fieldset className="mt-4 border-t border-gray-200 pt-3">
          <legend className="text-sm font-semibold text-gray-700 pr-2">Erasing control</legend>
          {control?.control && (
            <p className="text-sm text-gray-700 mb-2">
              {CONTROL_TEXT[control.control.state]}
              {control.control.until !== null && ` until ${new Date(control.control.until).toLocaleTimeString()}.`}
              {control.active === false && ' Not activated.'}
            </p>
          )}
          {haltError && (
            <p role="alert" className="text-sm font-semibold text-red-700 mb-2">
              The halt was not confirmed. Press Halt now again, or halt by hand in the Firebase console. ({haltError})
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {/* Never disabled: it has to work while an erasure is running. */}
            <button type="button" className={`${button} bg-red-600 text-white`} onClick={() => send({ action: 'halt' })}>Halt now</button>
            <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy} onClick={() => send({ action: 'control' })}>Show control</button>
            <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy} onClick={() => send({ action: 'open' })}>Open for one hour</button>
            <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy} onClick={() => send({ action: 'close' })}>Close</button>
            <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy} onClick={() => send({ action: 'recover' })}>Recover</button>
            <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy} onClick={createKeyRecord}>Create key record</button>
          </div>
          {setup && <textarea aria-label="Security key record" readOnly rows={3} className={`${field} mt-2 font-mono`} value={setup} />}
        </fieldset>

        <div className="flex justify-end mt-4">
          <button type="button" className={`${button} bg-gray-100 text-gray-700`} disabled={busy} onClick={close}>Close window</button>
        </div>
      </div>
    </div>
  );
};
