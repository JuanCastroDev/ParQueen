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
  act(() => { tree = TestRenderer.create(<AgeNotice onConfirm={vi.fn()} onLogout={vi.fn()} onOpenTerms={vi.fn()} {...props} />); });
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

  it('offers to confirm, read the terms or log out', () => {
    const onConfirm = vi.fn();
    const onLogout = vi.fn();
    const onOpenTerms = vi.fn();
    const tree = render({ onConfirm, onLogout, onOpenTerms });
    for (const action of ['confirm', 'logout', 'terms']) act(() => tree.root.findByProps({ 'data-age': action }).props.onClick());
    expect([onConfirm, onLogout, onOpenTerms].map(fn => fn.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it.each([['en', 'You must be 18 or older'], ['es', 'Debes tener 18 años o más']] as const)('says so in %s without claiming to verify age', (lang, words) => {
    setLang(lang);
    const text = JSON.stringify(render().toJSON());
    expect(text).toContain(words);
    expect(text).not.toMatch(/verif/i);
  });

  it('is shown to a signed-in account that never answered, and not over the legal pages', () => {
    const app = readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf8');
    expect(app).toContain('{user && !hasConfirmedAge() && currentView !== AppView.TERMS_OF_USE && currentView !== AppView.PRIVACY_POLICY && (');
  });
});
