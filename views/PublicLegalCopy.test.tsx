import React from 'react';
import TestRenderer from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { setLang } from '../i18n';
import { PrivacyPolicyView } from './PrivacyPolicyView';
import { TermsOfUseView } from './TermsOfUseView';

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

    expect(contactLinks.map((link) => link.props.href)).toEqual([
      'mailto:privacy@parqueen.app',
      'mailto:support@parqueen.app',
    ]);
    expect(contactLinks.map((link) => link.children)).toEqual([
      ['privacy@parqueen.app'],
      ['support@parqueen.app'],
    ]);
  });

  it('discloses the location-derived geohash and timestamp used for nearby alerts', () => {
    const privacy = renderedText(<PrivacyPolicyView onBack={vi.fn()} />);

    expect(privacy).toContain('geohash');
    expect(privacy).toContain('update timestamp');
    expect(privacy).toContain('nearby parking alerts');
  });

  it('shows the Spanish Terms with the same sections, the age rule and the review notice', () => {
    const english = TestRenderer.create(<TermsOfUseView onBack={vi.fn()} />);
    const sections = english.root.findAllByType('h2').map((heading) => heading.props.id);
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    setLang('es');
    try {
      const spanish = TestRenderer.create(<TermsOfUseView onBack={vi.fn()} />);
      const text = JSON.stringify(spanish.toJSON());
      expect(spanish.root.findAllByType('h2').map((heading) => heading.props.id)).toEqual(sections);
      expect(text).toContain('al menos 18 años');
      expect(text).toContain('pendiente de revisión legal');
      expect(text).toContain('Nueva York');
      expect(text).not.toContain('Effective Date');
    } finally {
      setLang('en');
      vi.unstubAllGlobals();
    }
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
    expect(terms).toContain('does not verify your age');
    expect(privacy).toContain('18 and older');
    expect(privacy).toContain('we do not verify it');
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
