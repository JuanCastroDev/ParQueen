import type { LegalText } from './legalText';

// The approved text of parqueen.app/terms, word for word. Do not edit it here: change the approved page,
// let the founder approve it, and convert it again, so that the app and the website never differ.
export const termsText: LegalText = {
  en: {
    dates: [["Effective date","February 1, 2027"],["Last updated","December 2026"]],
    intro: [],
    sections: [
      { title: "1. Agreement and age", blocks: [
        { p: ["ParQueen (the “Service”) is offered in the United States by Juan Castro Caballero, an independent developer (“we”). By continuing at sign-in, or by using it, you agree to these Terms and acknowledge the Privacy Policy (parqueen.app/privacy). If you do not agree, do not use the Service."] },
        { p: ["You must be at least 18 years old to create an account or use ParQueen. By creating an account or continuing to use the Service, you confirm that you are. This is your own declaration; we do not verify it. On supported iPhones, ParQueen may request your age range from Apple when Apple indicates that age-related legal requirements may apply. If Apple reports that you are under 18, ParQueen restricts your access to the Service."] },
      ] },
      { title: "2. The Service", blocks: [
        { p: ["ParQueen lets drivers share street parking spaces they are leaving (Pings), find and claim Pings nearby, and message each other about them. It also offers street-cleaning reminders, public street information, optional notifications and AI-assisted reading of parking signs. The Service is free. We sign you in with a code sent by text message. Message and data rates may apply."] },
        { p: ["ParQueen is independent. It does not represent the City of New York or any government agency. For now, ParQueen offers Pings for New York City only. Street information comes from NYC Open Data, other public City sources and © OpenStreetMap contributors (openstreetmap.org/copyright)."] },
      ] },
      { title: "3. Parking information is not a guarantee", blocks: [
        { ul: [
          ["A Ping reports what another driver shared. It does not reserve a public street space or guarantee that the space will be open when you arrive."],
          ["Street information, cleaning schedules, maps, notifications, arrival times and AI readings may be incomplete, late or wrong."],
          ["Posted signs, traffic lights, curb markings, temporary restrictions, directions from police and other authorities, and current law control. You are responsible for checking that parking is legal and safe."],
        ] },
      ] },
      { title: "4. Maps, routes and driving", blocks: [
        { ul: [
          ["Routes and arrival times are estimates. The road can be closed, blocked or different from the map. Real signs, lights and police always come before what the app shows."],
          ["Obey all traffic laws. Do not use ParQueen while you drive. Stop in a safe and legal place first."],
          [{"b":"YOUR USE OF THIS REAL TIME ROUTE GUIDANCE APPLICATION IS AT YOUR SOLE RISK. LOCATION DATA MAY NOT BE ACCURATE."}],
        ] },
      ] },
      { title: "5. Pings and handoffs", blocks: [
        { p: ["Share only honest, current information. A claim coordinates a handoff between drivers. It does not create ownership, priority under traffic law or a right to a space. A claim only tells the other driver that you are coming. Anyone may lawfully take the space first. Do not stand in the space, wave other drivers away, place objects in it, double-park or block traffic. Turn the engine off while you wait, and leave when parking there ends. Walk away from any dispute. Do not offer, ask for or accept money or anything else of value for a public street space. Crowns have no cash value and cannot be sold or exchanged."] },
      ] },
      { title: "6. Accounts and user content", blocks: [
        { ul: [
          ["Give accurate account and parking information, and keep control of your signed-in session."],
          ["You are responsible for the Pings, profile information, photos, messages and reports you submit."],
          [{"b":"There is no tolerance for objectionable content or abusive users."}," Do not post content that is hateful, harassing, threatening, sexual, violent, fraudulent, unlawful or infringing. Do not impersonate others, manipulate Crowns, scrape the Service or interfere with it."],
          ["You keep your rights in what you submit. You allow us to store it and show it in the Service, as the Privacy Policy describes, for as long as the Service needs it."],
        ] },
      ] },
      { title: "7. Reports, intimate images and parental controls", blocks: [
        { ul: [
          ["You can report or block a driver from the menu of a conversation. Without an account, or for anything else, write to ",{"mail":"support@parqueen.app"},". We read every report, including reports about hate, harassment and threats. We may remove photos and Pings and suspend accounts. In an emergency, call 911 first."],
          [{"b":"Intimate images:"}," if ParQueen shows an intimate image of you without your consent, real or made with AI, write to ",{"mail":"support@parqueen.app"}," with the subject “Remove image”. Say where it is, that you believe in good faith that it was shown without consent, and how we can reach you, and type your full name as your signature. Do not send the image. We remove it as soon as possible, and within 48 hours of a complete request. The steps are also at parqueen.app/support."],
          [{"b":"Parental controls:"}," ParQueen is not for minors. Parental control tools that can help limit what a minor can open are commercially available, for example Screen Time on iPhone and Family Link from Google."],
        ] },
      ] },
      { title: "8. AI sign reading", blocks: [
        { p: ["An AI reading is advice only. It may be incomplete or wrong, and it is not legal advice or permission to park. Always check the full posted sign and any other signs nearby."] },
      ] },
      { title: "9. Availability and other services", blocks: [
        { p: ["The Service depends on devices, location, maps, Firebase, notification networks, AI services, public data and network access. Features can be unavailable, late or changed. We may change, suspend or end features, subject to applicable law."] },
      ] },
      { title: "10. Intellectual property and copyright complaints", blocks: [
        { p: ["ParQueen’s software, design and branding are protected by law. These Terms do not allow you to copy, sell, reverse engineer or commercially exploit the Service except where the law expressly allows it."] },
        { p: ["If you believe that a photo in ParQueen infringes your copyright, write to ",{"mail":"support@parqueen.app"}," with the subject “Copyright”. Tell us which work, where the photo is and how to reach you. We may end the accounts of people who do this repeatedly."] },
      ] },
      { title: "11. Ending use", blocks: [
        { p: ["You may stop using the Service at any time. You may delete your account in Settings or as described at parqueen.app/delete-account; that page also covers suspended accounts. We may suspend or end access for violations, fraud, abuse, safety threats or conduct that harms the community, subject to applicable law. If you think we made a mistake, write to ",{"mail":"support@parqueen.app"}," and we look at it again."] },
      ] },
      { title: "12. No warranty, and limits of liability", blocks: [
        { p: [{"b":"THE SERVICE IS FREE AND IS PROVIDED “AS IS” AND “AS AVAILABLE”. AS FAR AS THE LAW ALLOWS, WE GIVE NO WARRANTIES, EXPRESS OR IMPLIED, INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NON-INFRINGEMENT."}] },
        { p: [{"b":"AS FAR AS THE LAW ALLOWS, WE ARE NOT LIABLE FOR TICKETS, TOWING, FINES, A LOST PARKING SPACE, WHAT ANOTHER DRIVER DOES, OR ANY INDIRECT OR CONSEQUENTIAL LOSS THAT COMES FROM USING THE SERVICE, EVEN IF OUR OWN ORDINARY NEGLIGENCE CAUSED IT. OUR TOTAL LIABILITY TO YOU IS LIMITED TO 100 US DOLLARS."}] },
        { p: ["These limits do not apply to gross negligence, fraud or intentional harm, or wherever the law does not allow them. Some states do not allow some of them, so they may not apply to you. Nothing in these Terms takes away a right that the law says you cannot give up."] },
      ] },
      { title: "13. Governing law and disputes", blocks: [
        { p: ["These Terms are governed by the laws of the State of New York and the federal laws of the United States. Please write to us first; most problems can be solved that way. Otherwise the state and federal courts in New York City decide. You may also use a small claims court where you live, and any protection that the law of your state gives you stays in force."] },
      ] },
      { title: "14. Apple", blocks: [
        { p: ["If you got the app from the App Store: these Terms are between you and us, not Apple. Apple’s standard license agreement applies as well. Apple does not provide support for the app and is not responsible for it or for claims about it."] },
      ] },
      { title: "15. Changes", blocks: [
        { p: ["We may update these Terms. The current version and its date stay on this page and in the app. Before an important change takes effect, we show a notice in the app. If you do not agree, you can stop using the Service and delete your account."] },
      ] },
      { title: "16. Contact", blocks: [
        { p: ["Questions about these Terms: ",{"mail":"support@parqueen.app"}] },
      ] },
    ],
  },
  es: {
    dates: [["Fecha de entrada en vigor","1 de febrero de 2027"],["Última actualización","diciembre de 2026"]],
    intro: [],
    sections: [
      { title: "1. Acuerdo y edad", blocks: [
        { p: ["ParQueen (el “Servicio”) es ofrecido en Estados Unidos por Juan Castro Caballero, desarrollador independiente (“nosotros”). Al continuar para iniciar sesión, o al usarlo, aceptas estos Términos y reconoces la Política de privacidad (parqueen.app/privacy). Si no estás de acuerdo, no uses el Servicio."] },
        { p: ["Debes tener al menos 18 años para crear una cuenta o usar ParQueen. Al crear una cuenta o seguir usando el Servicio, confirmas que los tienes. Es tu propia declaración; no la verificamos. En los iPhone compatibles, ParQueen puede pedirle a Apple tu rango de edad cuando Apple indica que podrían aplicarse requisitos legales relacionados con la edad. Si Apple informa que tienes menos de 18 años, ParQueen restringe tu acceso al Servicio."] },
      ] },
      { title: "2. El Servicio", blocks: [
        { p: ["ParQueen permite a los conductores compartir espacios de estacionamiento en la calle que van a dejar (Pings), encontrar y solicitar Pings cercanos y enviarse mensajes sobre ellos. También ofrece recordatorios de limpieza de calles, información pública de la calle, notificaciones opcionales y lectura de señales de estacionamiento con ayuda de inteligencia artificial. El Servicio es gratuito. Iniciamos tu sesión con un código enviado por mensaje de texto. Pueden aplicarse tarifas de mensajes y datos."] },
        { p: ["ParQueen es independiente. No representa a la Ciudad de Nueva York ni a ninguna agencia del gobierno. Por ahora, ParQueen ofrece Pings solo para la ciudad de Nueva York. La información de la calle viene de NYC Open Data, otras fuentes públicas de la Ciudad y © los colaboradores de OpenStreetMap (openstreetmap.org/copyright)."] },
      ] },
      { title: "3. La información de estacionamiento no es una garantía", blocks: [
        { ul: [
          ["Un Ping informa lo que compartió otro conductor. No reserva un espacio en la vía pública ni garantiza que siga libre cuando llegues."],
          ["La información de la calle, los horarios de limpieza, los mapas, las notificaciones, las horas de llegada y las lecturas de la inteligencia artificial pueden estar incompletos, retrasados o equivocados."],
          ["Las señales, los semáforos, las marcas en el bordillo, las restricciones temporales, las indicaciones de la policía y otras autoridades, y la ley vigente prevalecen. Eres responsable de comprobar que estacionar sea legal y seguro."],
        ] },
      ] },
      { title: "4. Mapas, rutas y conducción", blocks: [
        { ul: [
          ["Las rutas y las horas de llegada son estimaciones. La calle puede estar cerrada, bloqueada o ser distinta del mapa. Las señales, los semáforos y la policía siempre están por encima de lo que muestra la app."],
          ["Respeta todas las leyes de tránsito. No uses ParQueen mientras conduces. Detente primero en un lugar seguro y permitido."],
          [{"b":"EL USO DE ESTA APLICACIÓN DE GUÍA DE RUTAS EN TIEMPO REAL ES BAJO TU PROPIO RIESGO. LOS DATOS DE UBICACIÓN PUEDEN NO SER EXACTOS."}],
        ] },
      ] },
      { title: "5. Pings y entregas", blocks: [
        { p: ["Comparte solo información honesta y actual. Una solicitud coordina una entrega entre conductores. No crea propiedad, prioridad según las leyes de tránsito ni un derecho a un espacio. Una solicitud solo le dice al otro conductor que vas en camino. Cualquiera puede ocupar legalmente el espacio antes. No te pares en el espacio, no hagas señas para alejar a otros conductores, no pongas objetos, no te estaciones en doble fila ni obstruyas el tránsito. Apaga el motor mientras esperas y vete cuando termine el horario permitido. Aléjate de cualquier discusión. No ofrezcas, pidas ni aceptes dinero ni otra cosa de valor por un espacio en la vía pública. Las Coronas no tienen valor en dinero y no se pueden vender ni canjear."] },
      ] },
      { title: "6. Cuentas y contenido de los usuarios", blocks: [
        { ul: [
          ["Da información exacta sobre tu cuenta y tu estacionamiento, y mantén el control de tu sesión iniciada."],
          ["Eres responsable de los Pings, la información de perfil, las fotos, los mensajes y los reportes que envías."],
          [{"b":"No se tolera el contenido inaceptable ni a los usuarios abusivos."}," No publiques contenido de odio, acoso, amenazas, sexual, violento, fraudulento, ilegal o que infrinja derechos. No suplantes a otras personas, no manipules las Coronas, no extraigas datos del Servicio ni interfieras con su funcionamiento."],
          ["Conservas tus derechos sobre lo que envías. Nos permites guardarlo y mostrarlo en el Servicio, como describe la Política de privacidad, durante el tiempo que el Servicio lo necesite."],
        ] },
      ] },
      { title: "7. Reportes, imágenes íntimas y control parental", blocks: [
        { ul: [
          ["Puedes reportar o bloquear a un conductor desde el menú de una conversación. Sin una cuenta, o para cualquier otra cosa, escribe a ",{"mail":"support@parqueen.app"},". Leemos todos los reportes, también los de odio, acoso y amenazas. Podemos quitar fotos y Pings y suspender cuentas. En una emergencia, llama primero al 911."],
          [{"b":"Imágenes íntimas:"}," si ParQueen muestra una imagen íntima tuya sin tu consentimiento, real o hecha con inteligencia artificial, escribe a ",{"mail":"support@parqueen.app"}," con el asunto “Quitar imagen”. Di dónde está, que crees de buena fe que se mostró sin consentimiento y cómo podemos comunicarnos contigo, y escribe tu nombre completo como firma. No envíes la imagen. La quitamos lo antes posible, y en un plazo de 48 horas desde una solicitud completa. Los pasos también están en parqueen.app/support."],
          [{"b":"Control parental:"}," ParQueen no es para menores. Existen herramientas comerciales de control parental que ayudan a limitar lo que un menor puede abrir, por ejemplo Tiempo de uso en el iPhone y Family Link de Google."],
        ] },
      ] },
      { title: "8. Lectura de señales con inteligencia artificial", blocks: [
        { p: ["La lectura de la inteligencia artificial es solo orientativa. Puede estar incompleta o equivocada, y no es asesoramiento legal ni permiso para estacionar. Revisa siempre la señal completa y las demás señales cercanas."] },
      ] },
      { title: "9. Disponibilidad y otros servicios", blocks: [
        { p: ["El Servicio depende de dispositivos, ubicación, mapas, Firebase, redes de notificaciones, servicios de inteligencia artificial, datos públicos y acceso a la red. Las funciones pueden no estar disponibles, retrasarse o cambiar. Podemos cambiar, suspender o terminar funciones, con sujeción a la ley aplicable."] },
      ] },
      { title: "10. Propiedad intelectual y reclamos de derechos de autor", blocks: [
        { p: ["El software, el diseño y la marca de ParQueen están protegidos por la ley. Estos Términos no te permiten copiar, vender, aplicar ingeniería inversa ni explotar comercialmente el Servicio, salvo cuando la ley lo permita expresamente."] },
        { p: ["Si crees que una foto en ParQueen infringe tus derechos de autor, escribe a ",{"mail":"support@parqueen.app"}," con el asunto “Derechos de autor”. Dinos qué obra es, dónde está la foto y cómo comunicarnos contigo. Podemos cerrar las cuentas de quienes lo hacen repetidamente."] },
      ] },
      { title: "11. Dejar de usar ParQueen", blocks: [
        { p: ["Puedes dejar de usar el Servicio en cualquier momento. Puedes eliminar tu cuenta en Configuración o como se describe en parqueen.app/delete-account; esa página también explica qué hacer si tu cuenta está suspendida. Podemos suspender o terminar el acceso por infracciones, fraude, abuso, amenazas a la seguridad o conductas que perjudiquen a la comunidad, con sujeción a la ley aplicable. Si crees que nos equivocamos, escribe a ",{"mail":"support@parqueen.app"}," y lo revisamos otra vez."] },
      ] },
      { title: "12. Sin garantía, y límites de responsabilidad", blocks: [
        { p: [{"b":"EL SERVICIO ES GRATUITO Y SE OFRECE “TAL CUAL” Y “SEGÚN DISPONIBILIDAD”. EN LA MEDIDA EN QUE LA LEY LO PERMITA, NO DAMOS NINGUNA GARANTÍA, EXPRESA NI IMPLÍCITA, INCLUIDAS LAS DE COMERCIABILIDAD, IDONEIDAD PARA UN FIN DETERMINADO Y NO INFRACCIÓN."}] },
        { p: [{"b":"EN LA MEDIDA EN QUE LA LEY LO PERMITA, NO SOMOS RESPONSABLES DE MULTAS, REMOLQUES, CARGOS, UN ESPACIO PERDIDO, LO QUE HAGA OTRO CONDUCTOR NI NINGUNA PÉRDIDA INDIRECTA O CONSECUENTE POR USAR EL SERVICIO, AUNQUE LA CAUSE NUESTRA PROPIA NEGLIGENCIA ORDINARIA. NUESTRA RESPONSABILIDAD TOTAL ANTE TI SE LIMITA A 100 DÓLARES ESTADOUNIDENSES."}] },
        { p: ["Estos límites no se aplican a la negligencia grave, el fraude o el daño intencional, ni donde la ley no los permita. Algunos estados no permiten algunos de ellos, así que pueden no aplicarse a ti. Nada en estos Términos te quita un derecho al que la ley dice que no puedes renunciar."] },
      ] },
      { title: "13. Ley aplicable y disputas", blocks: [
        { p: ["Estos Términos se rigen por las leyes del estado de Nueva York y las leyes federales de los Estados Unidos. Escríbenos primero; la mayoría de los problemas se resuelve así. Si no, deciden los tribunales estatales y federales de la ciudad de Nueva York. También puedes acudir a un tribunal de reclamos menores donde vives, y sigue vigente toda protección que te dé la ley de tu estado."] },
      ] },
      { title: "14. Apple", blocks: [
        { p: ["Si obtuviste la app en la App Store: estos Términos son entre tú y nosotros, no con Apple. También se aplica el contrato de licencia estándar de Apple. Apple no da soporte para la app y no es responsable de ella ni de reclamos sobre ella."] },
      ] },
      { title: "15. Cambios", blocks: [
        { p: ["Podemos actualizar estos Términos. La versión vigente y su fecha están en esta página y en la app. Antes de que un cambio importante entre en vigor, mostramos un aviso en la app. Si no estás de acuerdo, puedes dejar de usar el Servicio y eliminar tu cuenta."] },
      ] },
      { title: "16. Contacto", blocks: [
        { p: ["Preguntas sobre estos Términos: ",{"mail":"support@parqueen.app"}] },
      ] },
    ],
  },
};
