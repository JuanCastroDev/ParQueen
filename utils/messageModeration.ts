// Client mirror of functions/messageModeration.js (WP-53): instant feedback before a
// message is sent. It is not a security boundary; sendMessage checks again. Both
// files are held to functions/test-fixtures/messageModerationCorpus.json, so change
// them together.
//
// Words are matched as WORDS. The previous rule removed every space and then
// looked for banned words anywhere, so "this hit", "tarde", "document" and
// "shoe" were refused. Obfuscation is still caught: digits and symbols used as
// letters (sh1t), repeated letters (fuuuck), separators (f.u.c.k) and
// spaced-out letters (f u c k). Usernames keep their own stricter rule in
// moderation.js.

// Refused wherever they appear inside one word; no ordinary word contains them.
const STRONG_ROOTS = [
  'fuck', 'fvck', 'nigger', 'nigga', 'faggot', 'bitch', 'cunt', 'whore', 'asshole', 'motherf', 'blowjob', 'handjob',
  'cumshot', 'hentai', 'dildo', 'wetback', 'raghead', 'towelhead', 'shemale', 'bullshit', 'horseshit', 'shithead',
  'pendej', 'chingad', 'hijueput', 'hijodeputa',
];

// Refused only as a whole word (including the listed plural and verb forms).
const EXACT_WORDS = new Set([
  'shit', 'shits', 'shitty', 'shitting', 'fuk', 'fuq', 'fck', 'fcking', 'fking', 'dick', 'dicks', 'dickhead', 'pussy', 'pussies',
  'bastard', 'bastards', 'piss', 'pissing', 'cock', 'cocks', 'cocksucker', 'tits', 'titties', 'boobs', 'arse', 'arsehole',
  'bollocks', 'bugger', 'wank', 'wanker', 'wankers', 'twat', 'twats', 'prick', 'pricks', 'slut', 'sluts', 'slutty',
  'skank', 'skanks', 'hoe', 'hoes', 'thot', 'thots', 'cum', 'ass', 'dumbass', 'jackass', 'fatass', 'asshat', 'asswipe', 'bigass',
  'nigg', 'chink', 'chinks', 'spic', 'spics', 'kike', 'kikes', 'gook', 'gooks', 'honky', 'beaner', 'beaners', 'coon', 'coons',
  'darkie', 'darkies', 'jap', 'japs', 'paki', 'pakis', 'fag', 'fags', 'dyke', 'dykes', 'tranny', 'trannies',
  'retard', 'retards', 'retarded', 'tard', 'tards',
  'porn', 'porno', 'xxx', 'nsfw', 'milf', 'milfs', 'orgasm', 'penis', 'vagina', 'clitoris', 'anus', 'anal', 'fellatio', 'nudes',
  'kys', 'rape', 'raped', 'rapist', 'raping', 'molest', 'molested', 'molester', 'molesting', 'terrorist', 'terrorists', 'bomb', 'bombs',
  'puta', 'putas', 'puto', 'putos', 'mierda', 'mierdas', 'coño', 'verga', 'vergas', 'cabron', 'cabrones', 'culero', 'culeros',
  'maricon', 'maricones', 'marica',
]);

// Ordinary phrases and places that contain a listed word. Removed before the word check.
const ORDINARY_PHRASES = [
  /\bvan\s+dyke\b/g, /\bdick'?s\s+sporting(\s+goods)?\b/g, /\bbomb\s+cyclone\b/g, /\bmoby\s+dick\b/g,
];

const PHRASES = [
  /\b(?:kill|murder|stab|shoot|rape|lynch)\s+(?:you|u|ya|your\w*|urself|yourself)\b/,
  /\b(?:you|u|ur|your|damn|dirty|stupid|filthy)\s+(?:negro|gringo|cracker)s?\b/,
  /\b(?:te|los|la|lo)\s+(?:voy|vamos)\s+a\s+matar\b/,
  /\bte\s+mato\b/, /\bmatate\b/, /\bhijo\s+de\s+puta\b/,
];
// "It won't kill you to wait" is not a threat.
const HARMLESS_PHRASES = /\b(?:won'?t|wouldn'?t|doesn'?t|will\s+not|would\s+not)\s+(?:kill|hurt)\s+you\b/g;

const LEET: Record<string, string> = { '@': 'a', 4: 'a', 8: 'b', 3: 'e', 9: 'g', 1: 'i', '!': 'i', 0: 'o', 5: 's', $: 's', 7: 't' };

/** Lower case without accents. ñ is kept: "cono" (a traffic cone) is not the insult. */
function foldText(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/n\u0303/g, 'ñ').replace(/[\u0300-\u036f]/g, '').replace(/[\u2018\u2019]/g, "'");
}

/** The readings of one word: as written, with symbols read as letters, and with stretched letters shortened. */
function wordReadings(token: string): string[] {
  const word = token.replace(/^[^\p{L}\p{N}@$]+|[^\p{L}\p{N}$]+$/gu, '');
  if (!/\p{L}/u.test(word)) return [];
  const readings = new Set<string>();
  for (const base of [word, word.replace(/[@$!0-9]/g, c => LEET[c] ?? c)]) {
    readings.add(base);
    readings.add(base.replace(/(.)\1{2,}/gu, '$1'));
    readings.add(base.replace(/(.)\1{2,}/gu, '$1$1'));
  }
  return [...readings];
}

function readingIsBanned(reading: string): boolean {
  const bare = reading.replace(/'s?$/, '');
  if (EXACT_WORDS.has(bare)) return true;
  const letters = bare.replace(/[^\p{L}]/gu, '');
  return STRONG_ROOTS.some(root => bare.includes(root)) || (letters !== bare && EXACT_WORDS.has(letters));
}

function hasAbusiveLanguage(text: string): boolean {
  let folded = foldText(text).replace(HARMLESS_PHRASES, ' ');
  if (PHRASES.some(pattern => pattern.test(folded))) return true;
  for (const phrase of ORDINARY_PHRASES) folded = folded.replace(phrase, ' ');

  const tokens = folded.split(/[\s,;:?()[\]{}"“”/\\]+/).filter(Boolean);
  let spelled = '';
  for (const token of tokens) {
    // f.u.c.k, f-u-c-k and f*ck: read across the separators, but as a whole word, so "push-it" stays fine.
    const parts = token.split(/[._\-*~+|]+/).filter(Boolean);
    for (const part of parts) if (wordReadings(part).some(readingIsBanned)) return true;
    if (parts.length > 1) {
      const joined = wordReadings(parts.join(''));
      if (joined.some(r => EXACT_WORDS.has(r) || (STRONG_ROOTS.some(root => r.startsWith(root)) && parts.some(p => p.length <= 2)))) return true;
    }
    // f u c k: single characters standing alone, read together.
    if (/^[\p{L}\p{N}@$!][.!]?$/u.test(token)) {
      spelled += token[0];
      if (spelled.length >= 3 && wordReadings(spelled).some(r => EXACT_WORDS.has(r) || STRONG_ROOTS.some(root => r.includes(root)))) return true;
    } else spelled = '';
  }
  return false;
}

const NUMBER_WORDS = 'zero|oh|one|two|three|four|five|six|seven|eight|nine|cero|uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve';
const CONTACT_PATTERNS = [
  /(?<![\p{L}\d])(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]{0,3}\d{3}[-.\s]{0,3}\d{4}(?!\d)/u, // phone numbers
  /(?<![\p{L}\d])\d{7,}(?![\p{L}\d])/u, // 7+ digits in a row, but not a plate such as T123456C
  /(?<!\d)(?:\d[\s.-]+){6,}\d(?!\d)/, // spaced-out digits
  new RegExp(`\\b(?:(?:${NUMBER_WORDS})[\\s,.-]+){6,}(?:${NUMBER_WORDS})\\b`, 'i'), // spelled-out digits
  /[\w.+-]+\s?(?:@|\(at\)|\[at\])\s?[\w-]+\.[a-z]{2,}/i, // email
  /\b(?:gmail|hotmail|yahoo|outlook|icloud)\b/i,
  /\bhttps?:\/\//i, /\bwww\./i, // links
  /\b[\w-]{2,}\.(?:com|net|org|io|app)(?![\w])/i, // bare domains
  /\b[\w-]+\.(?:co|me|info|ly|gg|ee|link)\/\S/i, /\b(?:wa|t)\.me\b/i, /\b[\w-]{2,}\s+(?:dot|punto)\s+com\b/i,
  /\b(?:instagram|snapchat|tik\s?tok|whats\s?app|wasap|telegram|venmo|cash\s?app|zelle|paypal)\b/i, // other apps
  /\b(?:my|on|via)\s+(?:ig|insta|snap)\b/i,
  // "signal" is also a turn signal or a traffic signal.
  /\b(?:my\s+signal(?:\s+(?:is|name|number|username))|(?:text|message|msg|add|find|call|dm|contact|reach|hit)\s+(?:me|you|u)(?:\s+up)?\s+(?:on|via|in)\s+signal|signal\s+(?:app|username))\b/i,
  // Sharing a number. "My phone died" and "my plate number" are fine.
  /\b(?:here'?s|this\s+is|take|save|get|want|need)\s+my\s+(?:cell|phone|number)\b(?!\s*plate)/i,
  /\bmy\s+(?:(?:cell|phone)\s+)?number\s+is\b/i, /\b(?:your|ur)\s+(?:phone|cell)\s+number\b/i,
  /\bmy\s+(?:cell|phone|number)\s*[:#]/i,
  // Moving the conversation elsewhere. "Text me when you're close" is fine.
  /\b(?:add|dm|pm)\s+me\b/i,
  /\b(?:text|call|hit)\s+me(?:\s+up)?\s+(?:on|at|@)\s+(?:my|this|the)\b/i, /\bhit\s+me\s+up\b/i,
];

function hasContactDetails(text: string): boolean {
  return CONTACT_PATTERNS.some(pattern => pattern.test(text));
}

export type MessageRefusal = 'abuse' | 'contact';

export function classifyMessage(text: string): MessageRefusal | null {
  if (hasAbusiveLanguage(text)) return 'abuse';
  if (hasContactDetails(text)) return 'contact';
  return null;
}
