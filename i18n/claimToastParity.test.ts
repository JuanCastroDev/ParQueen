import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import en from './en';
import es from './es';

const keys = Object.keys(en).filter(key => key.startsWith('claim_toast.'));

describe('claim and handoff toast copy', () => {
  it('is translated in Spanish', () => {
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect((es as Record<string, string>)[key], key).toBeTruthy();
      expect((es as Record<string, string>)[key], key).not.toBe((en as Record<string, string>)[key]);
    }
  });

  it('leaves no literal toast title in the claim flow', () => {
    const source = readFileSync(resolve(__dirname, '../views/street-parking/useInterestFlow.ts'), 'utf-8');
    expect(source).not.toMatch(/(NotifTitle|ToastTitle)\(['"`]|title: ['"`]/);
    for (const key of keys) expect(source, key).toContain(`t('${key}')`);
  });
});
