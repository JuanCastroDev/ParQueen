import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { AccountUnavailableNotice } from './AccountUnavailableNotice';
import en from '../i18n/en';
import es from '../i18n/es';

describe('AccountUnavailableNotice', () => {
  it('says the account cannot be used and can be closed', () => {
    const onDismiss = vi.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => { tree = TestRenderer.create(<AccountUnavailableNotice onDismiss={onDismiss} />); });
    expect(JSON.stringify(tree.toJSON())).toContain('hello@parqueen.app');
    act(() => tree.root.findByType('button').props.onClick());
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('does not say that a suspended driver can delete the account in Settings', () => {
    expect(en['account.unavailable_body']).not.toMatch(/settings/i);
    expect(es['account.unavailable_body']).not.toMatch(/configuraci/i);
    for (const text of [en, es]) expect(text['account.unavailable_body']).toContain('hello@parqueen.app');
  });

  it('appears when the own-profile listener is refused', () => {
    const app = readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf8');
    expect(app).toContain("?.code === 'permission-denied') setAccountUnavailable(true)");
  });
});
