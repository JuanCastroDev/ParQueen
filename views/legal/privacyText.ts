import type { LegalText } from './legalText';

// The approved text of parqueen.app/privacy, word for word. Do not edit it here: change the approved page,
// let the founder approve it, and convert it again, so that the app and the website never differ.
export const privacyText: LegalText = {
  en: {
    dates: [["Effective date","February 1, 2027"],["Last updated","December 2026"]],
    intro: [],
    sections: [
      { title: "1. About this policy", blocks: [
        { p: ["ParQueen (“we”) is a street parking app for iPhone, Android and the web, offered in the United States by Juan Castro Caballero, an independent developer. This policy says what information the app handles, why, and what you can do."] },
      ] },
      { title: "2. Information we handle", blocks: [
        { ul: [
          [{"b":"Account and profile:"}," phone number, display name, username, profile photo, vehicle color, type and brand, language, settings, Crowns and the drivers you block. If you added an email address or other optional details in an earlier version, we keep them until you delete your account."],
          [{"b":"Exact location (sensitive information):"}," only with your permission and only while the app is open. To show Pings near you, the app sends the map position to our server, which does not keep it. Our server does keep one location code (geohash), about as exact as a city block, and its update timestamp. We use it to find drivers for nearby parking alerts, and we keep it also when your alerts are off. A new code replaces it when you move to another area. We stop using a code that is more than 24 hours old."],
          [{"b":"Parking:"}," we store the exact place and the address of a Ping you share. A parked car you save stays on your phone. If you turn on a street-cleaning reminder, we store the street name and the times."],
          [{"b":"Messages and activity:"}," Pings, claims, handoff results and feedback, messages, notices in the app and Crowns."],
          [{"b":"Safety:"}," reports, the messages attached to them, automatic content checks and our decisions."],
          [{"b":"Photos:"}," your profile photo, which is checked automatically for adult content, and the sign photos you choose to scan. We do not store sign photos. Recent scan results stay on your phone."],
          [{"b":"Notifications:"}," your settings, the notification tokens of your devices and delivery records."],
          [{"b":"Technical information:"}," IP address, device and app details, checks that a request comes from the real app, error reports, and counters that limit abuse."],
        ] },
      ] },
      { title: "3. What other drivers see", blocks: [
        { ul: [
          ["While a Ping is open, signed-in drivers can see its exact place, your username, your title and your vehicle."],
          ["Signed-in drivers can see your display name, profile photo and title, unless you blocked them."],
          ["If you claim a Ping, the driver who shared it sees your username, title, vehicle and estimated arrival."],
          ["Nobody sees your live position."],
        ] },
      ] },
      { title: "4. How we use information", blocks: [
        { ul: [
          ["To sign you in and keep your account"],
          ["To show Pings and street information, coordinate handoffs and deliver messages"],
          ["To provide maps, search, walking and driving routes, and reminders"],
          ["To send the alerts you turned on"],
          ["To explain a parking sign when you ask"],
          ["To fix problems, review reports, limit abuse and meet legal duties"],
        ] },
        { p: ["We do not sell personal information, show ads, use your information for targeted advertising or track you across other companies’ apps and websites. We do not use personal information to train large language models, and we do not use your location or Pings to train a parking-prediction model. This version has no usage analytics."] },
        { p: ["We do not respond to “Do Not Track” browser signals, because we do not track you across websites. The map provider named below may collect information over time when you use its maps in different apps."] },
      ] },
      { title: "5. Who receives information", blocks: [
        { p: ["We give these recipients only what they need for the work described here. Except for the public data sources and the authorities at the end of the list, their terms with us require them to protect it at least as well as this policy promises."] },
        { ul: [
          [{"b":"Google Firebase and Google Cloud:"}," sign-in by text message, database, file storage, notifications, device checks and the automatic check of profile photos. Google also stores the phone numbers used for sign-in and uses them to prevent spam and abuse across its services."],
          [{"b":"Google Gemini:"}," the sign photo you scan, only after you agree, to explain the sign. Google keeps the photo and the answer for a limited time to detect abuse. Please leave people and license plates out of the photo. Messages are not sent to an AI service."],
          [{"b":"Mapbox:"}," maps, address search and routes. Mapbox receives the map area, search text, coordinates, IP address, map performance data and a random identifier. It collects and uses this information under its product terms, its data agreement and its own privacy policy (mapbox.com/legal/privacy)."],
          [{"b":"Sentry:"}," error reports. We remove account data, request contents and full web addresses before sending."],
          [{"b":"Apple:"}," delivers notifications to iPhones."],
          [{"b":"SendGrid:"}," sent email verification codes in earlier versions."],
          [{"b":"NYC Open Data, SweepNYC and OpenStreetMap:"}," our server sends a street or a map point, without your account details, to get public parking information."],
          [{"b":"Authorities:"}," we give information to authorities when a valid legal paper requires it, when the law tells us to report a crime against a child, or in an emergency when we believe that someone is in danger of death or serious injury."],
        ] },
        { p: ["Other drivers see what section 3 describes. If another company ever takes over ParQueen, we tell you in the app before your information passes to it."] },
      ] },
      { title: "6. Your choices", blocks: [
        { ul: [
          [{"b":"Location:"}," you can turn it off at any time in your phone’s settings. The next time you open the app, it cuts the stored location code to one letter, which covers a large part of the continent. You can also write to us and we remove it."],
          [{"b":"Camera and notifications:"}," refuse or change them at any time in your phone’s settings. Some features will then be limited."],
          [{"b":"Sign photos:"}," you can withdraw your agreement in Settings, under Sign photos to Google AI."],
          [{"b":"Profile and messages:"}," you can edit your profile, remove conversations from your inbox, block drivers and report them. The other driver keeps a conversation that you remove."],
          [{"b":"Delete your account:"}," in Settings, in the app or at app.parqueen.app. The steps are at parqueen.app/delete-account, also if you cannot sign in or your account is suspended."],
        ] },
        { p: ["Deletion removes your profile, phone number, sign-in account, settings, reminder, location code, notification tokens, photo, Pings and conversations. Conversations are removed for the other person too. Without your account ID we keep handoffs on other drivers’ Pings, feedback about your Pings, reports you filed, and records of automatic checks and notifications. With your account ID we keep reports about you and the messages attached to them, a record of the deletion, our actions on the account, records of Pings you canceled or shared again, and some notices in other drivers’ lists."] },
      ] },
      { title: "7. How long we keep information, and security", blocks: [
        { ul: [
          ["Pings that end without a handoff are deleted automatically, normally within about an hour."],
          ["Other information stays while your account exists."],
          ["The records named at the end of section 6 stay after the account, for safety, to prevent abuse or to meet legal duties. Today they have no automatic end date."],
          ["Logs and backups of our service providers follow their own schedules."],
        ] },
        { p: ["We use access controls and encrypted connections. No online service can guarantee absolute security. If a security incident affects your information, we tell you as the law requires."] },
      ] },
      { title: "8. Age", blocks: [
        { p: ["ParQueen is for people 18 and older and is not directed to children. On supported iPhones, ParQueen requests your age range from Apple when Apple indicates that age-related legal requirements may apply. If Apple answers that you are under 18, you cannot use ParQueen. When Apple reports that you are 18 or older, or you decline to share your age range, we store only the date of the request on your phone. We never store Apple’s answer. We also ask you to confirm your age when you continue; we do not verify it, and we do not ask for your date of birth or identity documents."] },
        { p: ["If you believe that someone under 18 uses ParQueen, write to us. If we learn that a user is under 18, we close the account and delete the information within 30 days, except what the law lets us keep for safety."] },
      ] },
      { title: "9. Your privacy rights", blocks: [
        { p: ["Wherever you live, you can ask us to:"] },
        { ul: [
          ["tell you whether we hold information about you, and give you a copy"],
          ["correct it"],
          ["delete it"],
          ["stop using your location"],
          ["not sell your information. We do not sell it, but this address takes the request."],
        ] },
        { p: ["Write to ",{"mail":"privacy@parqueen.app"},". We answer within 45 days. If we need more time, we tell you within those 45 days, and take at most 45 more. We have to be reasonably sure that the account is yours, and we may ask a question about it. Please do not send identity documents or sign-in codes. Asking never costs you anything and never makes the app worse for you."] },
        { p: ["If we refuse, we say why. To appeal, answer our email with the word “Appeal”. We look at it again and answer within 60 days. If you still disagree, you can complain to the Attorney General of your state."] },
      ] },
      { title: "10. Changes", blocks: [
        { p: ["We may update this policy. The current version and its date stay on this page and in the app. Before an important change takes effect, we show a notice in the app. If we want to use your location in a new way, we ask you first."] },
      ] },
      { title: "11. Contact", blocks: [
        { p: ["Privacy questions or requests: ",{"mail":"privacy@parqueen.app"}] },
      ] },
    ],
  },
  es: {
    dates: [["Fecha de entrada en vigor","1 de febrero de 2027"],["Última actualización","diciembre de 2026"]],
    intro: [],
    sections: [
      { title: "1. Sobre esta política", blocks: [
        { p: ["ParQueen (“nosotros”) es una app de estacionamiento en la calle para iPhone, Android y la web, ofrecida en Estados Unidos por Juan Castro Caballero, desarrollador independiente. Esta política explica qué información maneja la app, para qué, y qué puedes hacer."] },
      ] },
      { title: "2. Información que manejamos", blocks: [
        { ul: [
          [{"b":"Cuenta y perfil:"}," número de teléfono, nombre visible, nombre de usuario, foto de perfil, color, tipo y marca del vehículo, idioma, configuración, Coronas y los conductores que bloqueas. Si agregaste un correo electrónico u otros datos opcionales en una versión anterior, los conservamos hasta que elimines tu cuenta."],
          [{"b":"Ubicación exacta (información sensible):"}," solo con tu permiso y solo mientras la app está abierta. Para mostrarte Pings cercanos, la app envía la posición del mapa a nuestro servidor, que no la guarda. Nuestro servidor sí guarda un código de ubicación (geohash), casi tan exacto como una cuadra, y la hora de su última actualización. Lo usamos para encontrar conductores para las alertas de estacionamiento cercano, y lo guardamos aunque tus alertas estén apagadas. Un código nuevo lo reemplaza cuando pasas a otra zona. Dejamos de usar un código con más de 24 horas."],
          [{"b":"Estacionamiento:"}," guardamos el lugar exacto y la dirección de un Ping que compartes. El auto estacionado que guardas queda en tu teléfono. Si activas un recordatorio de limpieza de calles, guardamos el nombre de la calle y las horas."],
          [{"b":"Mensajes y actividad:"}," Pings, solicitudes, resultados y opiniones de las entregas, mensajes, avisos en la app y Coronas."],
          [{"b":"Seguridad:"}," reportes, los mensajes adjuntos, revisiones automáticas de contenido y nuestras decisiones."],
          [{"b":"Fotos:"}," tu foto de perfil, que se revisa automáticamente por contenido para adultos, y las fotos de señales que decides escanear. No guardamos las fotos de señales. Los resultados recientes quedan en tu teléfono."],
          [{"b":"Notificaciones:"}," tu configuración, los identificadores de notificaciones de tus dispositivos y los registros de entrega."],
          [{"b":"Información técnica:"}," dirección IP, datos del dispositivo y de la app, comprobaciones de que una solicitud viene de la app real, informes de errores y contadores que limitan los abusos."],
        ] },
      ] },
      { title: "3. Qué ven otros conductores", blocks: [
        { ul: [
          ["Mientras un Ping está abierto, los conductores con sesión iniciada pueden ver su lugar exacto, tu nombre de usuario, tu título y tu vehículo."],
          ["Los conductores con sesión iniciada pueden ver tu nombre visible, tu foto de perfil y tu título, salvo que los hayas bloqueado."],
          ["Si solicitas un Ping, quien lo compartió ve tu nombre de usuario, tu título, tu vehículo y tu llegada estimada."],
          ["Nadie ve tu posición en vivo."],
        ] },
      ] },
      { title: "4. Para qué usamos la información", blocks: [
        { ul: [
          ["Para iniciar tu sesión y mantener tu cuenta"],
          ["Para mostrar Pings e información de la calle, coordinar entregas y entregar mensajes"],
          ["Para ofrecer mapas, búsqueda, rutas a pie y en auto, y recordatorios"],
          ["Para enviar las alertas que activaste"],
          ["Para explicar una señal de estacionamiento cuando lo pides"],
          ["Para corregir problemas, revisar reportes, limitar abusos y cumplir obligaciones legales"],
        ] },
        { p: ["No vendemos información personal, no mostramos anuncios, no usamos tu información para publicidad dirigida y no te rastreamos en apps y sitios web de otras empresas. No usamos información personal para entrenar grandes modelos de lenguaje, ni tu ubicación o tus Pings para entrenar un modelo de predicción de estacionamiento. Esta versión no tiene analítica de uso."] },
        { p: ["No respondemos a las señales “No rastrear” (Do Not Track) del navegador, porque no te rastreamos en otros sitios web. El proveedor de mapas mencionado abajo puede recopilar información a lo largo del tiempo cuando usas sus mapas en distintas apps."] },
      ] },
      { title: "5. Quién recibe información", blocks: [
        { p: ["Damos a estos destinatarios solo lo que necesitan para el trabajo descrito aquí. Salvo las fuentes de datos públicos y las autoridades al final de la lista, sus condiciones con nosotros les exigen protegerla al menos tan bien como promete esta política."] },
        { ul: [
          [{"b":"Google Firebase y Google Cloud:"}," inicio de sesión por mensaje de texto, base de datos, almacenamiento de archivos, notificaciones, comprobaciones del dispositivo y revisión automática de las fotos de perfil. Google también guarda los números de teléfono usados para iniciar sesión y los usa para evitar el spam y los abusos en sus servicios."],
          [{"b":"Google Gemini:"}," la foto de la señal que escaneas, solo después de que aceptes, para explicarla. Google conserva la foto y la respuesta por un tiempo limitado para detectar abusos. No incluyas personas ni placas en la foto. Los mensajes no se envían a un servicio de inteligencia artificial."],
          [{"b":"Mapbox:"}," mapas, búsqueda de direcciones y rutas. Mapbox recibe la zona del mapa, el texto de búsqueda, coordenadas, dirección IP, datos de rendimiento del mapa y un identificador aleatorio. Recopila y usa esta información según las condiciones de sus productos, su acuerdo de datos y su propia política de privacidad (mapbox.com/legal/privacy)."],
          [{"b":"Sentry:"}," informes de errores. Antes de enviarlos quitamos los datos de la cuenta, el contenido de las solicitudes y las direcciones web completas."],
          [{"b":"Apple:"}," entrega las notificaciones en los iPhone."],
          [{"b":"SendGrid:"}," envió códigos de verificación por correo en versiones anteriores."],
          [{"b":"NYC Open Data, SweepNYC y OpenStreetMap:"}," nuestro servidor envía una calle o un punto del mapa, sin los datos de tu cuenta, para obtener información pública de estacionamiento."],
          [{"b":"Autoridades:"}," damos información a las autoridades cuando un documento legal válido lo exige, cuando la ley nos obliga a denunciar un delito contra un menor, o en una emergencia cuando creemos que alguien corre peligro de muerte o de una lesión grave."],
        ] },
        { p: ["Otros conductores ven lo que describe la sección 3. Si otra empresa llega a hacerse cargo de ParQueen, te avisamos en la app antes de que reciba tu información."] },
      ] },
      { title: "6. Tus opciones", blocks: [
        { ul: [
          [{"b":"Ubicación:"}," puedes desactivarla en cualquier momento en la configuración de tu teléfono. La próxima vez que abras la app, esta reduce el código guardado a una sola letra, que abarca gran parte del continente. También puedes escribirnos y lo quitamos."],
          [{"b":"Cámara y notificaciones:"}," puedes negarlas o cambiarlas en cualquier momento en la configuración de tu teléfono. Algunas funciones quedarán limitadas."],
          [{"b":"Fotos de señales:"}," puedes retirar tu permiso en Configuración, en Fotos de señales a la IA de Google."],
          [{"b":"Perfil y mensajes:"}," puedes editar tu perfil, quitar conversaciones de tu bandeja, bloquear conductores y reportarlos. El otro conductor conserva la conversación que quitas."],
          [{"b":"Eliminar tu cuenta:"}," en Configuración, en la app o en app.parqueen.app. Los pasos están en parqueen.app/delete-account, también si no puedes iniciar sesión o tu cuenta está suspendida."],
        ] },
        { p: ["La eliminación borra tu perfil, número de teléfono, cuenta de acceso, configuración, recordatorio, código de ubicación, identificadores de notificaciones, foto, Pings y conversaciones. Las conversaciones también se borran para la otra persona. Sin el identificador de tu cuenta conservamos las entregas en Pings de otros conductores, las opiniones sobre tus Pings, los reportes que enviaste y los registros de revisiones automáticas y notificaciones. Con el identificador de tu cuenta conservamos los reportes sobre ti y los mensajes adjuntos, un registro de la eliminación, nuestras acciones sobre la cuenta, los registros de Pings que cancelaste o volviste a compartir y algunos avisos en las listas de otros conductores."] },
      ] },
      { title: "7. Cuánto tiempo la conservamos, y seguridad", blocks: [
        { ul: [
          ["Los Pings que terminan sin una entrega se borran automáticamente, normalmente en alrededor de una hora."],
          ["El resto se conserva mientras exista tu cuenta."],
          ["Los registros mencionados al final de la sección 6 se conservan después de la cuenta, por seguridad, para evitar abusos o para cumplir obligaciones legales. Hoy no tienen una fecha de borrado automática."],
          ["Los registros y respaldos de nuestros proveedores siguen sus propios plazos."],
        ] },
        { p: ["Usamos controles de acceso y conexiones cifradas. Ningún servicio en línea puede garantizar seguridad absoluta. Si un incidente de seguridad afecta tu información, te avisamos como exige la ley."] },
      ] },
      { title: "8. Edad", blocks: [
        { p: ["ParQueen es para personas de 18 años o más y no está dirigida a menores. En los iPhone compatibles, ParQueen le pide a Apple tu rango de edad cuando Apple indica que podrían aplicarse requisitos legales relacionados con la edad. Si Apple responde que tienes menos de 18 años, no puedes usar ParQueen. Cuando Apple indica que tienes 18 años o más, o decides no compartir tu rango de edad, solo guardamos en tu teléfono la fecha de la solicitud. Nunca guardamos la respuesta de Apple. También te pedimos confirmar tu edad al continuar; no la verificamos ni pedimos tu fecha de nacimiento ni documentos de identidad."] },
        { p: ["Si crees que una persona menor de 18 años usa ParQueen, escríbenos. Si sabemos que un usuario es menor de 18 años, cerramos la cuenta y borramos la información en un plazo de 30 días, salvo lo que la ley nos permite conservar por seguridad."] },
      ] },
      { title: "9. Tus derechos de privacidad", blocks: [
        { p: ["Vivas donde vivas, puedes pedirnos:"] },
        { ul: [
          ["que te digamos si tenemos información sobre ti y te demos una copia"],
          ["que la corrijamos"],
          ["que la borremos"],
          ["que dejemos de usar tu ubicación"],
          ["que no vendamos tu información. No la vendemos, pero esta dirección recibe la solicitud."],
        ] },
        { p: ["Escribe a ",{"mail":"privacy@parqueen.app"},". Respondemos en un plazo de 45 días. Si necesitamos más tiempo, te lo decimos dentro de esos 45 días y tardamos como máximo 45 más. Tenemos que estar razonablemente seguros de que la cuenta es tuya, y podemos hacerte una pregunta sobre ella. No envíes documentos de identidad ni códigos de acceso. Pedirlo nunca te cuesta nada ni empeora la app para ti."] },
        { p: ["Si nos negamos, te decimos por qué. Para apelar, responde a nuestro correo con la palabra “Apelación”. Lo revisamos otra vez y respondemos en un plazo de 60 días. Si sigues en desacuerdo, puedes presentar una queja al fiscal general de tu estado."] },
      ] },
      { title: "10. Cambios", blocks: [
        { p: ["Podemos actualizar esta política. La versión vigente y su fecha están en esta página y en la app. Antes de que un cambio importante entre en vigor, mostramos un aviso en la app. Si queremos usar tu ubicación de una forma nueva, te preguntamos primero."] },
      ] },
      { title: "11. Contacto", blocks: [
        { p: ["Preguntas o solicitudes de privacidad: ",{"mail":"privacy@parqueen.app"}] },
      ] },
    ],
  },
};
