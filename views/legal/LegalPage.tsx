import React from 'react';
import { ChevronLeft } from 'lucide-react';
import { getLang, t, useLang } from '../../i18n';
import type { LegalBlock, LegalInline, LegalText } from './legalText';

const inline = (part: LegalInline, key: number) => {
  if (typeof part === 'string') return part;
  if ('b' in part) return <strong key={key}>{part.b}</strong>;
  return <a key={key} href={`mailto:${part.mail}`} className="text-[var(--color-info)] hover:underline">{part.mail}</a>;
};

const block = (value: LegalBlock, key: number) => ('p' in value
  ? <p key={key}>{value.p.map(inline)}</p>
  : <ul key={key} className="list-disc pl-5 space-y-2">{value.ul.map((item, i) => <li key={i}>{item.map(inline)}</li>)}</ul>);

/** One screen for the Privacy Policy and the Terms, in the app's language. The words live in the text files. */
export const LegalPage = ({ id, title, text, onBack }: { id: string; title: string; text: LegalText; onBack: () => void }) => {
  useLang();
  const lang = getLang() === 'es' ? 'es' : 'en';
  const article = text[lang];
  return (
    <div className="min-h-full bg-[var(--color-bg)] text-[var(--color-text)] mobile-safe-top md:pt-4 pb-20 px-4 max-w-2xl mx-auto">
      <header className="flex items-center gap-4 mb-6">
        <button onClick={onBack} aria-label={lang === 'es' ? 'Volver a ParQueen' : 'Back to ParQueen'} className="w-11 h-11 rounded-full flex items-center justify-center bg-white/5 border border-[var(--color-border)] text-[var(--color-text)] hover:bg-white/10 transition-all shrink-0">
          <ChevronLeft size={20} aria-hidden="true" />
        </button>
        <h1 className="text-xl font-bold text-[var(--color-text)] tracking-wide">{t(title)}</h1>
      </header>

      <article lang={lang} className="bg-[var(--color-card)] border border-[var(--color-border)] backdrop-blur-md rounded-3xl p-5 shadow-xl text-[var(--color-text-secondary)] text-sm leading-relaxed space-y-4">
        <p>{article.dates.map(([label, value], i) => <React.Fragment key={label}>{i > 0 && <br />}<strong>{label}:</strong> {value}</React.Fragment>)}</p>
        {article.intro.map(block)}
        {article.sections.map((section, i) => (
          <section key={section.title} aria-labelledby={`${id}-${i + 1}`} className="space-y-2">
            <h2 id={`${id}-${i + 1}`} className="text-base font-bold text-[var(--color-text)]">{section.title}</h2>
            {section.blocks.map(block)}
          </section>
        ))}
      </article>
    </div>
  );
};
