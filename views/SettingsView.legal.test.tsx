import React from 'react';
import TestRenderer from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
    },
  });
});

vi.mock('../utils/nativeBridge', () => ({ getAppInfo: vi.fn(async () => null) }));
vi.mock('../hooks/useFocusOnMount', () => ({ useFocusOnMount: vi.fn() }));
vi.mock('../firebase', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({ doc: vi.fn(), updateDoc: vi.fn() }));
vi.mock('firebase/functions', () => ({ getFunctions: vi.fn(), httpsCallable: vi.fn() }));
vi.mock('firebase/app', () => ({ getApp: vi.fn() }));

import { SettingsView } from './SettingsView';
import { t } from '../i18n';

const settings = () => TestRenderer.create(
  <SettingsView
    user={{}}
    setView={vi.fn()}
    onBack={vi.fn()}
    onLogout={vi.fn()}
    onDeleteAccount={vi.fn()}
    themePreference="dark"
    onThemeChange={vi.fn()}
  />,
);

describe('SettingsView analytics row', () => {
  // The Privacy Policy says that this version has no usage analytics. A switch for it would contradict that.
  it('exists only in a build that can send analytics', () => {
    const switches = () => settings().root.findAll(node => node.props.role === 'switch' && node.props['aria-label'] === t('settings.analytics_title') && typeof node.type === 'string');
    expect(switches()).toHaveLength(0);
    vi.stubEnv('VITE_POSTHOG_ENABLED', 'true');
    try {
      expect(switches()).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('SettingsView legal links', () => {
  it('uses the reachable same-origin canonical legal routes', () => {
    const links = settings().root.findAll(node => node.type === 'a').map(node => node.props.href);
    expect(links).toEqual(['/privacy', '/terms']);
  });
});
