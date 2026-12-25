/**
 * Preview-only stand-in for services/geminiService (aliased in ./vite.config.ts).
 * Same exports the Sign Scanner uses; responses follow the real SignAnalysisResult contract.
 * Choose the response with ?result=yes|no|conditional|conditional-timed|unreadable|unavailable
 * and the delay with ?delay=<ms> (default 2400).
 */
export interface SignAnalysisResult {
  status: 'YES' | 'NO' | 'CONDITIONAL' | 'ERROR';
  explanation: string;
  restrictionStartsAt?: string | null;
  restrictionEndsAt?: string | null;
  actionableAdvice?: string | null;
}

export type SignReadingFailure =
  | 'network' | 'timeout' | 'unavailable' | 'rate' | 'account' | 'too-large' | 'unsupported-image' | 'invalid';
export type SignReading =
  | { ok: true; result: SignAnalysisResult & { status: 'YES' | 'NO' | 'CONDITIONAL' } }
  | { ok: false; reason: SignReadingFailure };

const params = () => new URLSearchParams(window.location.search);
const round5 = (ms: number) => { const d = new Date(ms); d.setSeconds(0, 0); d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5); return d; };
const clock = (d: Date) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

function answerFor(kind: string): SignReading {
  const now = Date.now();
  const limit = round5(now + 120 * 60_000);
  const opens = round5(now + 195 * 60_000);
  const sweep = new Date(now); sweep.setDate(sweep.getDate() + 1); sweep.setHours(11, 30, 0, 0);
  const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
  const ok = (result: Extract<SignReading, { ok: true }>['result']): SignReading => ({ ok: true, result });
  switch (kind) {
    case 'no':
      return ok({ status: 'NO', explanation: `No parking until ${clock(opens)} on weekdays.`, restrictionEndsAt: local(opens), actionableAdvice: 'Find another spot.' });
    case 'conditional':
      return ok({ status: 'CONDITIONAL', explanation: 'The lower sign’s hours depend on the day, and part of it is hard to make out.' });
    case 'conditional-timed':
      return ok({ status: 'CONDITIONAL', explanation: 'Street cleaning starts tomorrow at 11:30 AM.', restrictionStartsAt: local(sweep), actionableAdvice: 'Move your car before 11:30 AM tomorrow.' });
    case 'unreadable':
      return { ok: false, reason: 'invalid' };
    case 'unavailable':
      return { ok: false, reason: 'unavailable' };
    default:
      return ok({ status: 'YES', explanation: `Two-hour parking. The limit runs out at ${clock(limit)}.`, restrictionStartsAt: local(limit), actionableAdvice: `Move your car by ${clock(limit)}.` });
  }
}

export const analyzeParkingSign = async (_imageBase64: string): Promise<SignReading> => {
  const delay = Number(params().get('delay') ?? 2400);
  await new Promise(r => setTimeout(r, delay));
  return answerFor(params().get('result') ?? 'yes');
};
