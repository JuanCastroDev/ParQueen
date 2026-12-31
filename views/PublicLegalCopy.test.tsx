import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import TestRenderer from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../i18n';
import { PrivacyPolicyView } from './PrivacyPolicyView';
import { TermsOfUseView } from './TermsOfUseView';
import { privacyText } from './legal/privacyText';
import { termsText } from './legal/termsText';

const renderedText = (element: React.ReactElement) =>
  JSON.stringify(TestRenderer.create(element).toJSON());

describe('public legal copy', () => {
  it('uses the public ParQueen domain for visible legal contacts and mail links', () => {
    const privacy = TestRenderer.create(<PrivacyPolicyView onBack={vi.fn()} />);
    const terms = TestRenderer.create(<TermsOfUseView onBack={vi.fn()} />);
    const contactLinks = [
      ...privacy.root.findAllByType('a'),
      ...terms.root.findAllByType('a'),
    ];

    expect(new Set(contactLinks.map((link) => link.props.href))).toEqual(new Set([
      'mailto:privacy@parqueen.app',
      'mailto:support@parqueen.app',
    ]));
    for (const link of contactLinks) expect(`mailto:${link.children.join('')}`).toBe(link.props.href);
  });

  it('discloses the location-derived geohash and timestamp used for nearby alerts', () => {
    const privacy = renderedText(<PrivacyPolicyView onBack={vi.fn()} />);

    expect(privacy).toContain('geohash');
    expect(privacy).toContain('update timestamp');
    expect(privacy).toContain('nearby parking alerts');
  });

  it('shows both texts in Spanish when the app is in Spanish, with the same sections and the age rule', () => {
    const sections = (view: TestRenderer.ReactTestRenderer) => view.root.findAllByType('h2').map((heading) => heading.props.id);
    const english = [PrivacyPolicyView, TermsOfUseView].map((View) => sections(TestRenderer.create(<View onBack={vi.fn()} />)));
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    setLang('es');
    try {
      const spanish = [PrivacyPolicyView, TermsOfUseView].map((View) => TestRenderer.create(<View onBack={vi.fn()} />));
      expect(spanish.map(sections)).toEqual(english);
      const [privacy, terms] = spanish.map((view) => JSON.stringify(view.toJSON()));
      expect(privacy).toContain('Política de privacidad');
      expect(privacy).toContain('18 años o más');
      expect(privacy).toContain('no la verificamos');
      expect(terms).toContain('Términos de uso');
      expect(terms).toContain('al menos 18 años');
      expect(terms).toContain('Nueva York');
      for (const text of [privacy, terms]) expect(text).not.toMatch(/Effective date|Back to ParQueen/);
    } finally {
      setLang('en');
      vi.unstubAllGlobals();
    }
  });

  it('has no open [note], name or date: a text the founder has not finished cannot ship', () => {
    const page = readFileSync(resolve(__dirname, '../public/delete-account/index.html'), 'utf8');
    for (const text of [JSON.stringify(privacyText), JSON.stringify(termsText), page]) {
      expect(text.match(/\[[A-ZÁÉÍÓÚÑ][^\]"{}]*\]/g) ?? []).toEqual([]);
    }
    expect(page).not.toContain('DRAFT');
  });

  it('names New York and the United States as the governing jurisdiction', () => {
    const terms = renderedText(<TermsOfUseView onBack={vi.fn()} />);

    expect(terms).toContain('State of New York');
    expect(terms).toContain('United States');
    expect(terms).not.toContain('Ontario');
    expect(terms).not.toContain('Canada');
    expect(terms).not.toContain('Province');
  });

  it('states the 18+ rule as a declaration, not as verified', () => {
    const terms = renderedText(<TermsOfUseView onBack={vi.fn()} />);
    const privacy = renderedText(<PrivacyPolicyView onBack={vi.fn()} />);

    expect(terms).toContain('at least 18 years old');
    expect(terms).toContain('we do not verify it');
    expect(privacy).toContain('18 and older');
    expect(privacy).toContain('we do not verify it');
  });

  it.each(['en', 'es'] as const)('keeps what the law and the platforms ask for (%s)', (lang) => {
    const [privacy, terms] = [privacyText, termsText].map((text) => JSON.stringify(text[lang]));
    const wanted = lang === 'en'
      ? {
        privacy: ['sensitive information', 'do not sell', 'Do Not Track', 'large language models', 'at least as well as this policy', 'prevent spam and abuse', 'within 45 days', 'Appeal', 'Attorney General', 'within 30 days', 'no automatic end date', 'notice in the app', 'Mapbox', 'Gemini'],
        terms: ['REAL TIME ROUTE GUIDANCE APPLICATION IS AT YOUR SOLE RISK', 'Obey all traffic laws', 'within 48 hours', 'Parental control tools', 'money or anything else of value', 'AS IS', 'gross negligence', 'notice in the app'],
      }
      : {
        privacy: ['información sensible', 'No vendemos', 'Do Not Track', 'grandes modelos de lenguaje', 'al menos tan bien como', 'evitar el spam', 'plazo de 45 días', 'Apelación', 'fiscal general', 'plazo de 30 días', 'fecha de borrado automática', 'aviso en la app', 'Mapbox', 'Gemini'],
        terms: ['GUÍA DE RUTAS EN TIEMPO REAL ES BAJO TU PROPIO RIESGO', 'Respeta todas las leyes de tránsito', 'plazo de 48 horas', 'control parental', 'dinero ni otra cosa de valor', 'TAL CUAL', 'negligencia grave', 'aviso en la app'],
      };
    for (const phrase of wanted.privacy) expect(privacy).toContain(phrase);
    for (const phrase of wanted.terms) expect(terms).toContain(phrase);
  });

  // The founder's words of 30 December 2026. What utils/ageRange.ts keeps is the day, after these two answers only.
  it('says exactly what the phone keeps of Apple’s age question', () => {
    const said = (lang: 'en' | 'es') => JSON.stringify(privacyText[lang]);
    expect(said('en')).toContain('When Apple reports that you are 18 or older, or you decline to share your age range, we store only the date of the request on your phone. We never store Apple’s answer.');
    expect(said('es')).toContain('Cuando Apple indica que tienes 18 años o más, o decides no compartir tu rango de edad, solo guardamos en tu teléfono la fecha de la solicitud. Nunca guardamos la respuesta de Apple.');
    expect(said('en')).not.toContain('only that the question was asked');
    expect(said('es')).not.toContain('solo que se hizo la pregunta');
  });

  it('uses the public-facing ParQueen brand consistently', () => {
    const legalCopy = [
      renderedText(<PrivacyPolicyView onBack={vi.fn()} />),
      renderedText(<TermsOfUseView onBack={vi.fn()} />),
    ].join(' ');

    expect(legalCopy).toContain('ParQueen');
    expect(legalCopy).not.toContain('ParkQueen');
  });
});
