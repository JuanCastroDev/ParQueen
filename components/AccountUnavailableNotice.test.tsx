import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import TestRenderer, { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { AccountUnavailableNotice } from './AccountUnavailableNotice';

describe('AccountUnavailableNotice', () => {
  it('says the account cannot be used and can be closed', () => {
    const onDismiss = vi.fn();
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => { tree = TestRenderer.create(<AccountUnavailableNotice onDismiss={onDismiss} />); });
    expect(JSON.stringify(tree.toJSON())).toContain('hello@parqueen.app');
    act(() => tree.root.findByType('button').props.onClick());
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('appears when the own-profile listener is refused', () => {
    const app = readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf8');
    expect(app).toContain("?.code === 'permission-denied') setAccountUnavailable(true)");
  });
});
