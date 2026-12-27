import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MapActivityStatus } from './MapActivityStatus';

const render = (available: number, upcoming: number, showEmpty = true) =>
  renderToStaticMarkup(<MapActivityStatus counts={{ available, upcoming }} showEmpty={showEmpty} onOpenList={() => {}} />);

describe('MapActivityStatus', () => {
  it('is one button naming both counts and the list action', () => {
    const html = render(2, 1);
    expect(html).toContain('<button type="button" aria-label="2 available now, 1 upcoming. Show list"');
  });

  it('leaves out a zero count', () => {
    expect(render(0, 1)).not.toContain('available now');
  });

  it('shows a non-interactive invitation only when allowed', () => {
    const empty = render(0, 0);
    expect(empty).toContain('role="status"');
    expect(empty).not.toContain('<button');
    expect(render(0, 0, false)).toBe('');
  });
});
