'use strict';

const NYC_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});

// After this the reminder no longer helps, and "has started" may no longer be true.
const LATE_REMINDER_LIMIT_MS = 30 * 60 * 1000;

/**
 * The reminder text for the moment it is sent. The scheduler runs every 15
 * minutes and a spot can be saved shortly before cleaning, so the lead time is
 * measured now, never copied from the stored setting. Returns null when the
 * cleaning began too long ago for a reminder to be useful.
 */
function cleaningReminderBody({ street, nextCleaningMs, nowMs, fallbackMinutes, lang }) {
  const es = lang === 'es';
  const subject = es
    ? (street ? `Limpieza de calle en ${street}` : 'Limpieza de calle')
    : (street ? `Street cleaning on ${street}` : 'Street cleaning');
  const startsIn = (minutes) => (es
    ? `${subject} empieza en ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}`
    : `${subject} starts in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`);
  if (!Number.isFinite(nextCleaningMs)) return startsIn(fallbackMinutes);
  const remainingMs = nextCleaningMs - nowMs;
  if (remainingMs <= -LATE_REMINDER_LIMIT_MS) return null;
  if (remainingMs <= 0) {
    return es ? `${subject} ya debía haber empezado. Revisa los letreros` : `${subject} was scheduled to start already. Check posted signs`;
  }
  return startsIn(Math.max(1, Math.round(remainingMs / 60000)));
}

const cleaningReminderTitle = (lang) => (lang === 'es' ? 'Mueve tu carro' : 'Move Your Car');

/** Whether ParQueen's suspension calendar cancels street cleaning on that New York day. */
async function isCleaningSuspended(db, nextCleaningMs) {
  if (!Number.isFinite(nextCleaningMs)) return false;
  const snapshot = await db.collection('suspensions')
    .where('date', '==', NYC_DATE.format(new Date(nextCleaningMs)))
    .get();
  return snapshot.docs.some((doc) => {
    const data = doc.data() || {};
    return data.status !== 'archived'
      && Array.isArray(data.affectsTypes) && data.affectsTypes.includes('streetCleaning');
  });
}

module.exports = { LATE_REMINDER_LIMIT_MS, cleaningReminderBody, cleaningReminderTitle, isCleaningSuspended };
