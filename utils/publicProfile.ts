import { doc, getDoc } from 'firebase/firestore';
import { db } from '../firebaseConfig';

/** LOCAL VERSION of the module the backend stream publishes with the same contract. */
export interface PublicProfile { displayName: string | null; avatarUrl: string | null; title: string }

/** Another driver's public profile. Null means it could not be read: show them as anonymous. */
export async function fetchPublicProfile(uid: string): Promise<PublicProfile | null> {
  try {
    const snap = await getDoc(doc(db, 'publicProfiles', uid));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      displayName: typeof data.displayName === 'string' && data.displayName ? data.displayName : null,
      avatarUrl: typeof data.avatarUrl === 'string' && data.avatarUrl ? data.avatarUrl : null,
      title: typeof data.title === 'string' ? data.title : '',
    };
  } catch {
    return null;
  }
}
