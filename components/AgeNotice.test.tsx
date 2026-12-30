import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import TestRenderer, { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const values = vi.hoisted(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
    },
  });
  return store;
});

import { setLang } from '../i18n';
import { AgeNotice } from './AgeNotice';
import { confirmAge, hasConfirmedAge } from '../utils/ageConfirmation';

const render = (props: Partial<React.ComponentProps<typeof AgeNotice>> = {}) => {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => { tree = TestRenderer.create(<AgeNotice onConfirm={vi.fn()} onLogout={vi.fn()} onDelete={vi.fn()} onOpenTerms={vi.fn()} {...props} />); });
  return tree;
};

describe('18+ confirmation', () => {
  beforeEach(() => { values.clear(); setLang('en'); });

  it('is unanswered until the driver confirms, and stores only one bit', () => {
    expect(hasConfirmedAge()).toBe(false);
    confirmAge();
    expect(hasConfirmedAge()).toBe(true);
    expect([...values].filter(([key]) => key.includes('age'))).toEqual([['parqueen_age_18_confirmed_v1', '1']]);
  });

  it('offers to confirm, read the terms, log out or delete the account', () => {
    const onConfirm = vi.fn();
    const onLogout = vi.fn();
    const onDelete = vi.fn();
    const onOpenTerms = vi.fn();
    const tree = render({ onConfirm, onLogout, onDelete, onOpenTerms });
    for (const action of ['confirm', 'logout', 'delete', 'terms']) act(() => tree.root.findByProps({ 'data-age': action }).props.onClick());
    expect([onConfirm, onLogout, onDelete, onOpenTerms].map(fn => fn.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  // A modal makes everything behind it inert. Drawn under the full-screen location question, it left a screen whose buttons did nothing.
  it('lies above the location question, and so does the deletion it can open', () => {
    const source = (...file: string[]) => readFileSync(path.join(__dirname, '..', ...file), 'utf8');
    const location = Number(/position: fixed;\s+inset: 0;\s+z-index: (\d+);/.exec(source('views', 'location-prompt', 'locationPrompt.css'))?.[1]);
    const layer = (classes: string) => Number(/ z-\[?(\d+)\]?/.exec(classes)?.[1]);
    const deletion = /handleDeleteModalDismiss\}\s+overlayClassName="([^"]+)"/.exec(source('App.tsx'))?.[1] ?? '';
    expect(location).toBeGreaterThan(0);
    expect(layer(render().root.findByProps({ 'data-modal-root': '' }).props.className)).toBeGreaterThan(location);
    expect(layer(deletion)).toBeGreaterThan(location);
  });

  // No one can delete an account from an e-mail, so no text may send people there for it.
  it.each(['en', 'es'] as const)('does not promise a deletion by e-mail in %s', lang => {
    setLang(lang);
    expect(JSON.stringify(render().toJSON())).not.toContain('@');
  });

  it.each([['en', 'You must be 18 or older'], ['es', 'Debes tener 18 años o más']] as const)('says so in %s without claiming to verify age', (lang, words) => {
    setLang(lang);
    const text = JSON.stringify(render().toJSON());
    expect(text).toContain(words);
    expect(text).not.toMatch(/verif/i);
  });

  it('is shown to a signed-in account that never answered, and not over the legal pages', () => {
    const app = readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf8');
    expect(app).toContain('{ageGate === \'open\' && user && deletePhase === \'idle\' && !hasConfirmedAge() && currentView !== AppView.TERMS_OF_USE && currentView !== AppView.PRIVACY_POLICY && (');
  });
});
