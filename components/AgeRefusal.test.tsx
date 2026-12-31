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

// A bare address: nothing about the person or the answer is filled in.
const SUPPORT = ['a', 'mailto:support@parqueen.app', 'support@parqueen.app'];
const DELETE_PAGE = ['a', 'https://parqueen.app/delete-account', 'parqueen.app/delete-account'];

describe('refusal of someone under 18', () => {
  beforeEach(() => { setLang('en'); });

  it('leaves a signed-out person only support and the page about deleting an account', () => {
    const links = controls(render());
    expect(links.map(link => [link.type, link.props.href, link.props.children])).toEqual([SUPPORT, DELETE_PAGE]);
    for (const link of links) expect(link.props.className).toContain('min-h-[44px]');
  });

  it('offers a signed-in person only support, to log out or to delete the account', () => {
    const onLogout = vi.fn();
    const onDelete = vi.fn();
    const [support, ...buttons] = controls(render({ signedIn: true, onLogout, onDelete }));
    expect([support.type, support.props.href, support.props.children]).toEqual(SUPPORT);
    expect(support.props.className).toContain('min-h-[44px]');
    expect(buttons.map(button => button.props.children)).toEqual([en['age.logout'], en['settings.delete_account']]);
    act(() => buttons[0].props.onClick());
    expect([onLogout.mock.calls.length, onDelete.mock.calls.length]).toEqual([1, 0]);
    act(() => buttons[1].props.onClick());
    expect([onLogout.mock.calls.length, onDelete.mock.calls.length]).toEqual([1, 1]);
    for (const button of buttons) expect(Number(/min-h-\[(\d+)px\]/.exec(button.props.className)?.[1])).toBeGreaterThanOrEqual(44);
  });

  it('promises no silence: reminders about a parked car stay on the phone', () => {
    expect(en['age.refused_account']).toBe('You can log out or delete your account here. Parking reminders already scheduled on this iPhone may still appear.');
    expect(es['age.refused_account']).toBe('Aquí puedes cerrar sesión o eliminar tu cuenta. Los recordatorios de estacionamiento que ya programaste en este iPhone podrían seguir apareciendo.');
  });

  it('is a named dialog that starts on its title and scrolls with large text', () => {
    const tree = render({ signedIn: true });
    const dialog = tree.root.findByProps({ role: 'dialog' });
    expect([dialog.props['aria-modal'], dialog.props['aria-label']]).toEqual(['true', en['age.refused_title']]);
    expect(dialog.props.className).toContain('max-h-full overflow-y-auto');
    expect(tree.root.findByType('h2').props.tabIndex).toBe(-1);
  });

  it.each([
    ['en', en, '18 and older', true], ['es', es, '18 años o más', true], ['en', en, '18 and older', false], ['es', es, '18 años o más', false],
  ] as const)('says so in %s, without a hint about changing the age or another way in', (lang, words, rule, signedIn) => {
    setLang(lang);
    const text = texts(render({ signedIn }));
    for (const key of ['age.refused_title', 'age.refused_body', 'age.refused_appeal', signedIn ? 'age.refused_account' : 'age.refused_signed_out']) {
      expect(words[key], key).toBeTruthy();
      expect(text).toContain(words[key]);
    }
    expect(text).toContain(rule);
    expect(text).not.toContain(words['age.confirm']);
    // California Civil Code 1798.501 forbids prompting a person to change their age.
    const hints = /chang|updat|correct|edit|settings|birth|mistake|wrong|try again|cambi|actualiz|corrig|corregi|ajustes|configuraci|nacimiento|error|de nuevo/i;
    expect(text.replace(words['age.refused_appeal'], '')).not.toMatch(hints);
  });

  it.each([['en', en, 'mistake', 'birth date'], ['es', es, 'error', 'fecha de nacimiento']] as const)('takes an objection in %s and asks for no proof of age', (_lang, words, mistake, birthDate) => {
    const appeal = words['age.refused_appeal'];
    expect(appeal).toContain(mistake);
    // The only sentence that names proof says not to send it.
    expect(appeal).toMatch(new RegExp(`(don’t send|No envíes) [^.]*${birthDate}\\.$`));
    expect(appeal).not.toMatch(/chang|updat|correct|edit|settings|apple|try again|cambi|actualiz|corrig|corregi|ajustes|configuraci|de nuevo/i);
  });
});
