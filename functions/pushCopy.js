'use strict';

// Every push text the server may send, EN and ES. A lock screen is not
// private: no names, addresses, street names or message text, and no promise
// about parking or tickets. {param} values are numbers only.
const PUSH_COPY = Object.freeze({
  nearby_title: { en: 'New Ping nearby', es: 'Nuevo Ping cerca' },
  nearby_body: { en: 'A driver shared a Ping ~{miles} mi away.', es: 'Un conductor compartió un Ping a ~{miles} mi.' },
  nearby_close_body: { en: 'A driver shared a Ping close to you.', es: 'Un conductor compartió un Ping muy cerca de ti.' },

  claimed_title: { en: 'Your Ping was claimed', es: 'Solicitaron tu Ping' },
  claimed_heading_body: { en: 'A driver is heading over.', es: 'Un conductor va en camino.' },
  claimed_scheduled_body: { en: 'A driver claimed it for the time you set.', es: 'Un conductor lo solicitó para la hora que indicaste.' },
  heading_title: { en: 'Your driver is heading over', es: 'El conductor va en camino' },
  heading_body: { en: 'They confirmed your scheduled Ping.', es: 'Confirmó tu Ping programado.' },
  arrived_title: { en: 'The driver has arrived', es: 'El conductor llegó' },
  arrived_body: { en: 'Open your Ping to finish the handoff.', es: 'Abre tu Ping para completar la entrega.' },
  claimer_cancelled_title: { en: 'Claim canceled', es: 'Solicitud cancelada' },
  claimer_cancelled_body: { en: 'The driver is no longer coming. Open ParQueen to check your Ping.', es: 'El conductor ya no viene. Abre ParQueen para revisar tu Ping.' },
  ping_cancelled_title: { en: 'Ping canceled', es: 'Ping cancelado' },
  ping_cancelled_body: { en: 'The Ping you claimed is no longer available.', es: 'El Ping que solicitaste ya no está disponible.' },
  released_claimer_title: { en: 'Your claim was released', es: 'Tu solicitud fue liberada' },
  released_claimer_body: { en: 'You did not confirm you were heading over.', es: 'No confirmaste que ibas para allá.' },
  released_owner_title: { en: 'Your Ping is open again', es: 'Tu Ping está disponible de nuevo' },
  released_owner_body: { en: 'The scheduled claim expired.', es: 'La solicitud programada venció.' },
  leaving_now_title: { en: 'The driver is leaving now', es: 'El conductor sale ahora' },
  leaving_now_body: { en: 'Open the Ping you claimed for details.', es: 'Abre el Ping que solicitaste para ver los detalles.' },
  delayed_title: { en: 'The driver needs more time', es: 'El conductor necesita más tiempo' },
  delayed_body: { en: 'Open the Ping you claimed for details.', es: 'Abre el Ping que solicitaste para ver los detalles.' },
  handoff_success_title: { en: 'Handoff complete', es: 'Entrega completada' },
  handoff_success_body: { en: 'Open ParQueen to see the result.', es: 'Abre ParQueen para ver el resultado.' },

  claim_reminder_title: { en: '🅿️ Spot opening soon', es: '🅿️ Lugar abriéndose pronto' },
  claim_reminder_body: { en: 'The scheduled Ping you claimed opens soon. Time to head over?', es: 'El Ping programado que solicitaste se libera pronto. ¿Vas para allá?' },

  message_new_title: { en: 'New parking message', es: 'Nuevo mensaje de estacionamiento' },
  message_new_body: { en: 'Open ParQueen to view.', es: 'Abre ParQueen para verlo.' },
});

function pushCopy(key, lang, params = {}) {
  const entry = Object.prototype.hasOwnProperty.call(PUSH_COPY, key) ? PUSH_COPY[key] : null;
  if (!entry) throw new Error(`Unknown push copy key: ${String(key)}`);
  return (lang === 'es' ? entry.es : entry.en).replace(/\{(\w+)\}/g, (_, name) => {
    const value = Number(params[name]);
    if (!Number.isFinite(value)) throw new Error(`Push copy ${key} needs a number for ${name}`);
    return String(params[name]);
  });
}

module.exports = { PUSH_COPY, pushCopy };
