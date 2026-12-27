import React from 'react';

/**
 * Spanish translation of the Terms in TermsOfUseView, section for section. PENDING LEGAL REVIEW: it adds
 * no term of its own. A change to the English text needs the same change here.
 */
export const TermsOfUseArticleEs = () => (
  <article lang="es" className="bg-[var(--color-card)] border border-[var(--color-border)] backdrop-blur-md rounded-3xl p-5 shadow-xl text-[var(--color-text-secondary)] text-sm leading-relaxed space-y-4">
    <p>
      <strong>Fecha de entrada en vigor:</strong> 11 de mayo de 2026<br />
      <strong>Última actualización:</strong> 26 de diciembre de 2026
    </p>
    <p className="italic">Traducción de los Términos en inglés, pendiente de revisión legal.</p>

    <section aria-labelledby="terms-acceptance">
      <h2 id="terms-acceptance" className="text-base font-bold text-[var(--color-text)] mb-2">1. Aceptación de los Términos y requisitos</h2>
      <p>Al acceder a ParQueen (el “Servicio”) o usarlo, aceptas estos Términos de uso y reconoces la Política de privacidad. Si no estás de acuerdo, no uses el Servicio.</p>
      <p className="mt-2">Debes tener al menos 18 años para crear una cuenta o usar ParQueen. Al crear una cuenta o seguir usando el Servicio, confirmas que los tienes. Es tu propia declaración; ParQueen no verifica tu edad.</p>
    </section>

    <section aria-labelledby="terms-service">
      <h2 id="terms-service" className="text-base font-bold text-[var(--color-text)] mb-2">2. El Servicio</h2>
      <p>ParQueen ofrece Pings comunitarios de estacionamiento en la calle, búsqueda de estacionamiento cercano, traspasos de lugares y mensajes, recordatorios e indicaciones de Mi carro, orientación sobre las reglas públicas de la calle, notificaciones opcionales e interpretación de letreros asistida por inteligencia artificial. Algunas entradas del mapa pueden describir anuncios de estacionamiento privado, pero ParQueen actualmente no procesa pagos de alquiler ni garantiza una reserva ni una transacción.</p>
    </section>

    <section aria-labelledby="terms-parking">
      <h2 id="terms-parking" className="text-base font-bold text-[var(--color-text)] mb-2">3. La información de estacionamiento no es una garantía</h2>
      <ul className="list-disc pl-5 space-y-2">
        <li>Un Ping informa lo que otro usuario compartió. No reserva un espacio en la vía pública ni garantiza que el espacio siga libre cuando llegues.</li>
        <li>Street Intelligence, los horarios de limpieza, los datos del mapa, las notificaciones, las horas estimadas de llegada y las interpretaciones de la inteligencia artificial pueden estar incompletos, retrasados, desactualizados o equivocados.</li>
        <li>Los letreros, las marcas en la acera, las restricciones temporales, las indicaciones de las autoridades y la ley vigente prevalecen. Eres responsable de comprobar que estacionar sea legal y seguro.</li>
        <li>ParQueen no es responsable de multas, remolques, cargos, daños, lesiones ni otras pérdidas causadas por confiar en información de estacionamiento comunitaria o calculada.</li>
      </ul>
    </section>

    <section aria-labelledby="terms-handoffs">
      <h2 id="terms-handoffs" className="text-base font-bold text-[var(--color-text)] mb-2">4. Pings comunitarios y traspasos</h2>
      <p>Comparte solo información honesta y actual. Una solicitud o el estado “Voy para allá” coordinan un traspaso entre miembros de la comunidad; no crean propiedad, prioridad según las leyes de tránsito ni un derecho garantizado a un espacio. No uses el Servicio mientras conduces un vehículo en movimiento, no obstruyas el tránsito, no confrontes a otros conductores ni intentes reservar ilegalmente un espacio en la vía pública.</p>
    </section>

    <section aria-labelledby="terms-content">
      <h2 id="terms-content" className="text-base font-bold text-[var(--color-text)] mb-2">5. Cuentas, mensajes y contenido de los usuarios</h2>
      <ul className="list-disc pl-5 space-y-2">
        <li>Proporciona información exacta sobre tu cuenta y tu estacionamiento y mantén el control de tu sesión iniciada.</li>
        <li>Sigues siendo responsable de los Pings, la información de perfil, las fotos, los mensajes, los anuncios, los reportes y demás contenido que envíes.</li>
        <li>No suplantes a otras personas; no acoses, amenaces, defraudes ni discrimines; no publiques contenido ilegal o que infrinja derechos; no manipules la confianza ni las recompensas; no extraigas datos del Servicio ni interfieras con su funcionamiento.</li>
        <li>ParQueen puede revisar reportes y restringir o eliminar cuentas o contenido para proteger a los usuarios, cumplir la ley o hacer cumplir estos Términos.</li>
      </ul>
    </section>

    <section aria-labelledby="terms-ai">
      <h2 id="terms-ai" className="text-base font-bold text-[var(--color-text)] mb-2">6. Funciones asistidas por inteligencia artificial</h2>
      <p>Las respuestas de la inteligencia artificial son orientativas, pueden estar incompletas o equivocadas y no son asesoramiento legal. Revisa siempre el letrero completo en persona y las restricciones a su alrededor.</p>
    </section>

    <section aria-labelledby="terms-listings">
      <h2 id="terms-listings" className="text-base font-bold text-[var(--color-text)] mb-2">7. Anuncios de estacionamiento privado</h2>
      <p>Si publicas un anuncio de estacionamiento privado o respondes a uno, eres responsable de la exactitud del anuncio, de tu autoridad para ofrecer o usar el espacio y del cumplimiento de los requisitos aplicables de propiedad, arrendamiento, zonificación, impuestos, seguros y estacionamiento. ParQueen no ofrece seguro y actualmente no actúa como procesador de pagos.</p>
    </section>

    <section aria-labelledby="terms-availability">
      <h2 id="terms-availability" className="text-base font-bold text-[var(--color-text)] mb-2">8. Disponibilidad y servicios de terceros</h2>
      <p>El Servicio depende de navegadores, dispositivos, proveedores de ubicación, mapas, Firebase, redes de envío de notificaciones, servicios de inteligencia artificial, proveedores de datos públicos y acceso a la red. Las funciones o las notificaciones pueden no estar disponibles, retrasarse o cambiar. Podemos modificar, suspender o discontinuar funciones, con sujeción a la ley aplicable.</p>
    </section>

    <section aria-labelledby="terms-property">
      <h2 id="terms-property" className="text-base font-bold text-[var(--color-text)] mb-2">9. Propiedad intelectual</h2>
      <p>El software, el diseño y la marca de ParQueen están protegidos por las leyes de propiedad intelectual aplicables. Estos Términos no te permiten copiar, vender, aplicar ingeniería inversa ni explotar comercialmente el Servicio, salvo cuando la ley lo permita expresamente.</p>
    </section>

    <section aria-labelledby="terms-termination">
      <h2 id="terms-termination" className="text-base font-bold text-[var(--color-text)] mb-2">10. Terminación</h2>
      <p>Puedes dejar de usar el Servicio o solicitar la eliminación de tu cuenta desde Configuración. Podemos suspender o dar por terminado el acceso por infracciones, fraude, abuso, amenazas a la seguridad o conductas que perjudiquen a la comunidad, con sujeción a la ley aplicable.</p>
    </section>

    <section aria-labelledby="terms-law">
      <h2 id="terms-law" className="text-base font-bold text-[var(--color-text)] mb-2">11. Ley aplicable</h2>
      <p>Estos Términos se rigen por las leyes del estado de Nueva York y las leyes federales de los Estados Unidos.</p>
    </section>

    <section aria-labelledby="terms-contact">
      <h2 id="terms-contact" className="text-base font-bold text-[var(--color-text)] mb-2">12. Contacto</h2>
      <p>Puedes enviar tus preguntas sobre estos Términos a <a href="mailto:support@parqueen.app" className="text-[var(--color-info)] hover:underline">support@parqueen.app</a>.</p>
    </section>
  </article>
);
