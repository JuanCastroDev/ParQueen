import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('index.css', 'utf8');

describe('My Car active-Ping card in light theme', () => {
  it('does not keep the navy card under theme-coloured text', () => {
    const rule = /:root:not\(\.dark\) \.pq-mycar-ping-active \{([^}]*)\}/.exec(css);
    expect(rule?.[1]).toContain('background: var(--color-card);');
    // The override must follow the navy default, or equal-weight rules added later would win.
    expect(rule!.index).toBeGreaterThan(css.indexOf('.pq-mycar-ping-active {'));
  });

  it('keeps the curb retry link readable on the light card', () => {
    expect(css).toMatch(/:root:not\(\.dark\) \.pq-mycar-intel-retry \{ color: var\(--color-brand\); \}/);
  });
});
