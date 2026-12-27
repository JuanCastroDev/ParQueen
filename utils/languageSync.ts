import { getLang, setLang } from '../i18n';
import { createLanguageSyncController } from './languagePreference';

/**
 * The app's single language controller. App feeds it the signed-in account; language controls call `choose`.
 * Firestore is loaded on the first write, so the signed-out story does not pull it in.
 */
export const languageSync = createLanguageSyncController({
  getDeviceLang: getLang,
  setDeviceLang: setLang,
  writeAccountLang: async (uid, lang) => {
    const [{ doc, setDoc }, { db }] = await Promise.all([import('firebase/firestore'), import('../firebaseConfig')]);
    await setDoc(doc(db, 'users', uid, 'private', 'preferences'), { lang }, { merge: true });
  },
  storage: () => localStorage,
});
