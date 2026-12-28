// The languages an import can be translated into. Claude does the translating (llm.js).

export const LANGUAGES = {
  en: 'English', ar: 'Arabic', zh: 'Chinese (Simplified)', cs: 'Czech', da: 'Danish', nl: 'Dutch', fi: 'Finnish',
  fr: 'French', de: 'German', el: 'Greek', hi: 'Hindi', it: 'Italian', ja: 'Japanese', ko: 'Korean', no: 'Norwegian',
  pl: 'Polish', pt: 'Portuguese', ru: 'Russian', es: 'Spanish', sv: 'Swedish', tr: 'Turkish', uk: 'Ukrainian'
};

// "de-AT" -> "de", or '' when it isn't a language code. Both kinds of Norwegian count as one.
export function languageCode(tag) {
  const m = typeof tag === 'string' && tag.trim().toLowerCase().match(/^([a-z]{2,3})(?:[-_]|$)/);
  if (!m) return '';
  return m[1] === 'nb' || m[1] === 'nn' ? 'no' : m[1];
}

// The language a page says its recipe is in, or ''
export function declaredLanguage(ld, html = '') {
  const own = ld && (Array.isArray(ld.inLanguage) ? ld.inLanguage[0] : ld.inLanguage);
  const tag = html.match(/<html\b[^>]*?\slang\s*=\s*["']?([\w-]+)/i);
  return languageCode(own) || languageCode(tag && tag[1]);
}
