import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const map = vi.hoisted(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    },
  });
  return store;
});

vi.mock('firebase/app', () => ({ getApp: () => ({}) }));
vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null }) }));

import { grantAiPhotoConsent, hasAiPhotoConsent } from '../utils/aiPhotoConsent';
import { AiPhotoConsentRow } from './AiPhotoConsentRow';

const row = (tree: TestRenderer.ReactTestRenderer) => tree.root.findByProps({ role: 'switch' });

describe('AiPhotoConsentRow', () => {
  beforeEach(() => map.clear());

  it('withdraws the permission for this account only, and cannot grant it again', () => {
    grantAiPhotoConsent('driver-a');
    grantAiPhotoConsent('driver-b');
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => { tree = TestRenderer.create(<AiPhotoConsentRow userId="driver-a" rowClass="row" />); });
    expect(row(tree).props['aria-checked']).toBe(true);

    act(() => { row(tree).props.onClick(); });

    expect(hasAiPhotoConsent('driver-a')).toBe(false);
    expect(hasAiPhotoConsent('driver-b')).toBe(true);
    expect(row(tree).props['aria-checked']).toBe(false);
    expect(row(tree).props.disabled).toBe(true);
  });

  it('is off and inert when nothing was granted', () => {
    let tree!: TestRenderer.ReactTestRenderer;
    act(() => { tree = TestRenderer.create(<AiPhotoConsentRow userId="driver-a" rowClass="row" />); });
    expect(row(tree).props['aria-checked']).toBe(false);
    expect(row(tree).props.disabled).toBe(true);
  });
});
