import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} },
  });
});

import { setLang } from '../i18n';
import en from '../i18n/en';
import es from '../i18n/es';
import { AgeRefusal } from './AgeRefusal';

const render = (props: Partial<React.ComponentProps<typeof AgeRefusal>> = {}) => {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => { tree = TestRenderer.create(<AgeRefusal signedIn={false} onLogout={vi.fn()} onDelete={vi.fn()} {...props} />); });
  return tree;
};
const texts = (tree: TestRenderer.ReactTestRenderer) => JSON.stringify(tree.toJSON());
const controls = (tree: TestRenderer.ReactTestRenderer) =>
  tree.root.findAll(node => typeof node.type === 'string' && (/^(button|a|input|select|textarea)$/.test(node.type) || !!node.props.onClick));

describe('refusal of someone under 18', () => {
  beforeEach(() => { setLang('en'); });

  it('has nothing to press when signed out', () => {
    expect(controls(render())).toEqual([]);
  });

  it('offers a signed-in person only to log out or to delete the account', () => {
    const onLogout = vi.fn();
    const onDelete = vi.fn();
    const buttons = controls(render({ signedIn: true, onLogout, onDelete }));
    expect(buttons.map(button => button.props.children)).toEqual([en['age.logout'], en['settings.delete_account']]);
    act(() => buttons[0].props.onClick());
    expect([onLogout.mock.calls.length, onDelete.mock.calls.length]).toEqual([1, 0]);
    act(() => buttons[1].props.onClick());
    expect([onLogout.mock.calls.length, onDelete.mock.calls.length]).toEqual([1, 1]);
    for (const button of buttons) expect(Number(/min-h-\[(\d+)px\]/.exec(button.props.className)?.[1])).toBeGreaterThanOrEqual(44);
  });

  it('is a named dialog that starts on its title and scrolls with large text', () => {
    const tree = render({ signedIn: true });
    const dialog = tree.root.findByProps({ role: 'dialog' });
    expect([dialog.props['aria-modal'], dialog.props['aria-label']]).toEqual(['true', en['age.refused_title']]);
    expect(dialog.props.className).toContain('max-h-full overflow-y-auto');
    expect(tree.root.findByType('h2').props.tabIndex).toBe(-1);
  });

  it.each([['en', en, '18 and older'], ['es', es, '18 años o más']] as const)('says so in %s, without a hint about changing the age or another way in', (lang, words, rule) => {
    setLang(lang);
    const text = texts(render({ signedIn: true }));
    for (const key of ['age.refused_title', 'age.refused_body', 'age.refused_account']) {
      expect(words[key], key).toBeTruthy();
      expect(text).toContain(words[key]);
    }
    expect(text).toContain(rule);
    expect(text).not.toContain(words['age.confirm']);
    // California Civil Code 1798.501 forbids prompting a person to change their age.
    expect(text).not.toMatch(/chang|updat|correct|edit|settings|birth|mistake|wrong|try again|cambi|actualiz|corrig|corregi|ajustes|configuraci|nacimiento|error|de nuevo/i);
  });
});
