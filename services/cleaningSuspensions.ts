import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '../firebaseConfig';

/**
 * ParQueen's own list of street-cleaning suspensions (public read) for one New York date.
 * A match is worth showing. No match proves nothing, because the list may be incomplete or late,
 * so callers must keep saying the suspension was not confirmed.
 */
export async function findCleaningSuspension(dateKey: string): Promise<{ label: string } | null> {
  const snap = await getDocs(query(collection(db, 'suspensions'), where('date', '==', dateKey)));
  const match = snap.docs.map(d => d.data()).find(s =>
    s.status !== 'archived' && Array.isArray(s.affectsTypes) && s.affectsTypes.includes('streetCleaning'));
  return match ? { label: typeof match.label === 'string' ? match.label : '' } : null;
}
