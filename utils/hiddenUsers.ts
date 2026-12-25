/**
 * Who this driver must not see Pings from: the people they blocked
 * (users/{uid}/private/social.blockedUsers) plus the server-derived two-way list
 * (users/{uid}/private/restrictions.hiddenUserIds), which also holds drivers who
 * blocked them. Presentation only: rules and the claim callables stay authoritative.
 */
import { doc, onSnapshot, type Firestore } from 'firebase/firestore';

export function combineHiddenUserIds(
  blockedUsers?: readonly string[] | null,
  hiddenUserIds?: readonly string[] | null,
): string[] {
  return [...new Set([...(blockedUsers ?? []), ...(hiddenUserIds ?? [])])];
}

/**
 * A missing document means nobody is hidden. A read error (the rule that allows
 * this read may not be deployed yet) is ignored: the local block list still applies.
 */
export function subscribeHiddenUserIds(
  db: Firestore,
  uid: string,
  onIds: (ids: string[]) => void,
): () => void {
  return onSnapshot(
    doc(db, 'users', uid, 'private', 'restrictions'),
    (snap) => {
      const ids = snap.exists() ? snap.data()?.hiddenUserIds : null;
      onIds(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []);
    },
    () => {},
  );
}
