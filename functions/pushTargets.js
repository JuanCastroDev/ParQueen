'use strict';

// Which installations of one account may receive a push of one category.
// Pure: no database access. The caller supplies private/preferences and the
// account's users/{uid}/devices documents.
const PUSH_CATEGORIES = Object.freeze(['nearby', 'handoffs', 'messages', 'cleaning']);
const TOKEN_MAX = 4096;

function validToken(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= TOKEN_MAX;
}

function millisOf(value) {
  return value && typeof value.toMillis === 'function' ? value.toMillis() : 0;
}

// A category the driver has set decides. Otherwise the older
// notificationsEnabled switch keeps its meaning: it silences pushes, except
// the reminders the driver scheduled (`ignoreMasterSwitch`), which it never did.
function categoryAllowed(prefs, category, ignoreMasterSwitch = false) {
  if (!PUSH_CATEGORIES.includes(category)) return false;
  const choice = prefs && prefs.pushCategories && prefs.pushCategories[category];
  if (typeof choice === 'boolean') return choice;
  return ignoreMasterSwitch || !(prefs && prefs.notificationsEnabled === false);
}

// `devices`: [{ id, data }]. One target per token. The newest registration of
// a token decides, a paused one receives nothing, and the legacy
// preferences.fcmToken is used only when no registration holds that token.
function pushTargets(prefs, devices = []) {
  const accountLang = prefs && (prefs.lang === 'es' || prefs.lang === 'en') ? prefs.lang : null;
  const byToken = new Map();
  for (const { id, data } of devices) {
    if (!data || !validToken(data.token)) continue;
    const seen = byToken.get(data.token);
    if (!seen || millisOf(data.updatedAt) > millisOf(seen.data.updatedAt)) byToken.set(data.token, { id, data });
  }
  const targets = [];
  for (const [token, { id, data }] of byToken) {
    if (data.paused === true) continue;
    targets.push({ token, deviceId: id, lang: accountLang || (data.lang === 'es' ? 'es' : 'en') });
  }
  const legacy = prefs && prefs.fcmToken;
  if (validToken(legacy) && !byToken.has(legacy)) {
    targets.push({ token: legacy, deviceId: null, lang: accountLang || 'en' });
  }
  return targets;
}

module.exports = { PUSH_CATEGORIES, categoryAllowed, pushTargets };
