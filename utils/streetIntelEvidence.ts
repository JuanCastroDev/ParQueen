import type { StreetIntelligenceSource } from './streetIntelligencePresentation';

/**
 * What kind of claim a parking fact is. Every surface that shows one names its
 * kind, so a prediction or another driver's word never reads as a posted rule.
 *
 * regulation        a rule in a city record, or one ParQueen staff reviewed
 * estimate          computed by ParQueen (for example a likely departure time)
 * community_report  one driver's word, unconfirmed (a Ping)
 * confirmed_outcome both drivers confirmed it happened (a completed handoff)
 * unknown           nothing usable; never shown as permission to park
 */
export type StreetIntelEvidence =
  | 'regulation'
  | 'estimate'
  | 'community_report'
  | 'confirmed_outcome'
  | 'unknown';

export const EVIDENCE_LABEL_KEY: Record<StreetIntelEvidence, string> = {
  regulation: 'street_intel.evidence_regulation',
  estimate: 'street_intel.evidence_estimate',
  community_report: 'street_intel.evidence_community_report',
  confirmed_outcome: 'street_intel.evidence_confirmed_outcome',
  unknown: 'street_intel.evidence_unknown',
};

/** The label for a set of rules, or the unknown label when any origin is unrecognised. */
export function ruleEvidenceLabelKey(sources: readonly StreetIntelligenceSource[]): string {
  if (!sources.length) return EVIDENCE_LABEL_KEY.unknown;
  if (!sources.includes('admin')) return EVIDENCE_LABEL_KEY.regulation;
  return sources.length === 1 ? 'street_intel.evidence_reviewed' : 'street_intel.evidence_regulation_and_reviewed';
}
