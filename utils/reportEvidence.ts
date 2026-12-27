// What a report will carry, shown to the reporter before sending (Messages F-02).
// Mirrors the bounding rule in functions/submitReport.js; the server recomputes
// the evidence and refuses with `evidence-changed` when the two differ.
export const REPORT_SELECT_MAX = 5;
export const REPORT_TOTAL_MAX = 10;
export const REPORT_NOTE_MAX = 500;

export interface EvidenceSource {
  id: string;
  senderId: string;
  text: string;
  timestamp: Date;
}
export type EvidenceMessage = EvidenceSource & { selected: boolean };

const order = (a: EvidenceSource, b: EvidenceSource) =>
  a.timestamp.getTime() - b.timestamp.getTime() || (a.id < b.id ? -1 : 1);

/** Every selected message, then the one after each, then the one before each, at most 10, in conversation order. */
export function pickReportEvidence(messages: EvidenceSource[], selectedIds: string[]): EvidenceMessage[] {
  const thread = [...messages].sort(order);
  const chosen = thread.filter(message => selectedIds.includes(message.id));
  const kept = new Map<string, EvidenceMessage>(chosen.map(message => [message.id, { ...message, selected: true }]));
  for (const step of [1, -1]) {
    for (const message of chosen) {
      const next = thread[thread.findIndex(other => other.id === message.id) + step];
      if (next && kept.size < REPORT_TOTAL_MAX && !kept.has(next.id)) kept.set(next.id, { ...next, selected: false });
    }
  }
  return [...kept.values()].sort(order);
}

export async function reportEvidenceHash(evidence: EvidenceMessage[]): Promise<string> {
  const ids = evidence.map(message => (message.selected ? `${message.id}*` : message.id)).join(',');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ids));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
