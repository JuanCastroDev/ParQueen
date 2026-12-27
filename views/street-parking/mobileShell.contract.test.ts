import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const ruleBetween = (css: string, startMarker: string, endMarker: string, selector: string) => {
  const start = css.indexOf(startMarker);
  const end = css.indexOf(endMarker, start + startMarker.length);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const match = css.slice(start, end).match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`, 's'));
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
};

describe('mobile shell layout contract', () => {
  it('reserves the complete safe-area-aware navigation footprint for primary content and map controls', () => {
    const css = read('index.css');
    expect(css).toContain('--mobile-primary-nav-space: calc(88px + env(safe-area-inset-bottom, 0px))');
    expect(css).toMatch(/\.mobile-primary-screen\s*\{[^}]*padding-bottom:\s*var\(--mobile-primary-nav-space\)/s);
    expect(css).toMatch(/\.mobile-map-controls\s*\{[^}]*padding-bottom:\s*var\(--mobile-primary-nav-space\)/s);
    expect(css).toContain('env(safe-area-inset-top, 0px)');
  });

  it('keeps centre map chrome at least 8px clear of the raised Ping button', () => {
    const css = read('index.css');
    const px = (pattern: RegExp) => Number(css.match(pattern)![1]);
    const dock = px(/\.mobile-primary-nav-surface\s*\{[^}]*height:\s*calc\((\d+)px/s);
    const inset = px(/\.mobile-primary-nav-surface\s*\{[^}]*padding:\s*(\d+)px/s);
    const rise = -px(/\.mobile-primary-nav-ping-orbit\s*\{[^}]*top:\s*(-\d+)px/s) - inset;
    const space = px(/--mobile-primary-nav-space:\s*calc\((\d+)px/);
    for (const selector of [
      /@media \(max-width: 767px\) and \(min-height: 501px\)[\s\S]*?\.map-timer-chip\s*\{[^}]*bottom:[^;]*\+ (\d+)px/,
      /\.mobile-map-controls \.handoff-action-card\s*\{[^}]*bottom:[^;]*\+ (\d+)px/,
      /\.mobile-map-controls\.mobile-map-controls\s*\{[^}]*\+ (\d+)px/,
    ]) expect(space + px(selector)).toBeGreaterThanOrEqual(dock + rise + 8);
  });

  it('keeps mobile targets large and keyboard focus visible while desktop retains its header controls', () => {
    const css = read('index.css');
    const header = read('views/street-parking/HeaderBar.tsx');
    expect(css).toMatch(/\.mobile-primary-nav-item\s*\{[^}]*min-height:\s*64px/s);
    // Docked (not floating) bottom navigation: flush to the viewport, full width, safe-area inset inside the surface.
    expect(css).toMatch(/\.mobile-primary-nav\s*\{[^}]*bottom:\s*0;[^}]*padding:\s*0;/s);
    expect(css).toMatch(/\.mobile-primary-nav-surface\s*\{[^}]*width:\s*100%[^}]*padding:[^;]*calc\(6px \+ env\(safe-area-inset-bottom, 0px\)\)[^}]*border-radius:\s*20px 20px 0 0/s);
    expect(css).not.toContain('width: min(92vw, 398px)');
    expect(css).toContain('.mobile-primary-nav-item:focus-visible');
    // Stage A: header avatar/chat/bell are replaced by the always-visible nav; kept hidden so tour targets survive.
    expect(header).toMatch(/data-tour="profile" className="hidden /);
    expect(header).not.toContain('hidden md:inline-flex');
  });

  it('suppresses the map navigation copy while the Messages overlay owns the visible primary navigation', () => {
    const app = read('App.tsx');
    expect(app).toContain('showPrimaryNavigation={currentView === AppView.MAP}');
    expect(app).toContain('setView={navigatePrimary}');
  });

  it('keeps MapView mounted under Messages but marks that background layer inert and accessibility-hidden', () => {
    const app = read('App.tsx');
    expect(app).toContain('currentView === AppView.MAP || currentView === AppView.MESSAGES');
    expect(app).toContain('const messagesObscuresMap = currentView === AppView.MESSAGES');
    expect(app).toContain('showPrimaryNavigation={currentView === AppView.MAP}');
    expect(app).toContain('aria-hidden={messagesObscuresMap ? true : undefined}');
    expect(app).toContain("messagesObscuresMap ? ({ inert: '' } as Record<string, string>) : {}");
    expect(app).toMatch(/<div[\s\S]*messagesObscuresMap[\s\S]*<MapView[\s\S]*<\/div>\s*\{currentView === AppView\.MESSAGES && \(/);
    expect(app).toContain('className="fixed inset-0 z-50 bg-[var(--color-bg)]"');
    expect(app).not.toContain('setSelectedItem(null)');
    expect(app).toMatch(/setActiveChatContext\(\{ userId, context \}\)[\s\S]*setCurrentView\(AppView\.MESSAGES\)/);
  });

  it('treats an ancestor-inert modal as suspended so it cannot reclaim focus from a foreground overlay', () => {
    const hook = read('hooks/useModalAccessibility.ts');
    expect(hook).toContain("return Boolean(modalRoot.closest?.('[inert]'))");
    expect(hook).toMatch(/if \(!modalRootIsSuspended\(modalRoot\)\) \{\s*focusInsideDialog\(/);
    expect(hook).toMatch(/if \(modalRootIsSuspended\(modalRoot\)\) return;\s*const active = document\.activeElement/);
  });

  it('wires every map sheet/dialog state into the idle-root visibility guard', () => {
    const map = read('views/StreetParkingView.tsx');
    for (const mapping of [
      'spotModalOpen: isSpotModalOpen',
      'spotDetailsOpen: !!selectedItem',
      'sessionSheetOpen: showSessionSheet',
      'postSaveOfferOpen: showPostSaveOffer',
      'departureSheetOpen: showDepartureSheet',
      'handoffSheetOpen: interestFlow.handoffStep !== null',
      'stackSheetOpen: !!stackGroup',
      'deleteDialogOpen: showDeleteConfirm',
      'destinationActivitySheetOpen: !!search.selectedDestination',
    ]) expect(map).toContain(mapping);
    expect(map).toContain('{mapPrimaryNavigationVisible && (');
  });

  it('keeps the mobile map hierarchy on shared quiet-premium surface treatments', () => {
    const css = read('index.css');
    const header = read('views/street-parking/HeaderBar.tsx');
    const map = read('views/StreetParkingView.tsx');

    expect(css).toContain('--mobile-shell-surface:');
    expect(css).toContain('--mobile-shell-border:');
    expect(css).toContain('--mobile-shell-accent:');
    expect(ruleBetween(css, ':root {', '.dark {', ':root'))
      .toContain('--mobile-shell-focus: #3d8fff');

    expect(ruleBetween(css, '.dark {', 'html, body, #root', '\\.dark'))
      .toContain('--mobile-shell-focus: #86c2ff');
    expect(css).toMatch(/\.map-search-shell,[^}]*backdrop-filter:\s*blur\(/s);
    expect(css).toMatch(/\.map-ai-action\s*\{[^}]*min-height:\s*44px/s);
    expect(ruleBetween(css, ':root {', '.dark {', ':root')).toContain('--map-chrome-focus: #0b63e6');
    expect(ruleBetween(css, '.dark {', 'html, body, #root', '\\.dark')).toContain('--map-chrome-focus: #86c2ff');
    expect(css).toMatch(/\.map-ai-action:focus-visible,\s*\.map-control-button:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--map-chrome-focus\)/s);
    // The floating desktop CTA was retired with the redesign; the centre Ping is the one share action.
    expect(css).not.toContain('.map-primary-cta');
    const activityCss = read('views/street-parking/mapActivityStatus.css');
    expect(css).toContain('.map-status-chip');
    expect(activityCss).toMatch(/\.map-status-chip\.is-available\s*\{[^}]*min-height:\s*48px/s);
    expect(activityCss).toMatch(/\.map-status-chip\.is-available:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--map-chrome-focus\)/s);
    expect(activityCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.map-status-chip\.map-empty-card\s*\{\s*animation:\s*none/);
    expect(css).toContain('.map-control-button');
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.map-search-shell,\s*\.map-ai-action,\s*\.map-control-button\s*\{\s*transition:\s*none/);

    expect(header).toContain('map-header-search-row');
    expect(header).toContain('map-search-shell');
    expect(header).toContain('map-ai-action');
    expect(header).toContain("{t('scanner.entry_label')}");
    expect(header).toContain("aria-label={t('scanner.entry_aria')}");
    expect(map).toContain('<MapActivityStatus');
    expect(read('views/street-parking/MapActivityStatus.tsx')).toContain('map-status-chip');
    expect(map).toContain('map-control-button');
    expect(map).not.toContain('map-primary-cta');
  });

  it('uses one 48px header grid with a shared 16px inset while retaining touch and responsive geometry', () => {
    const css = read('index.css');

    expect(css).toMatch(/--map-chrome-inset:\s*16px;/);
    expect(css).toMatch(/--map-chrome-max:\s*398px;/);
    expect(css).toContain('--mobile-map-header-width: min(calc(100% - var(--map-chrome-inset) * 2), var(--map-chrome-max))');
    expect(css).toMatch(/\.map-header-search-row\s*\{[^}]*width:\s*var\(--mobile-map-header-width\)/s);
    expect(css).toMatch(/\.map-search-shell\s*\{[^}]*flex:\s*1 1 auto[^}]*height:\s*48px/s);
    expect(css).toMatch(/\.map-status-row\s*\{[^}]*width:\s*var\(--mobile-map-header-width\)/s);
    expect(css).toMatch(/\.map-ai-action\s*\{[^}]*height:\s*48px[^}]*min-height:\s*44px/s);
    expect(css).toMatch(/\.map-search-input\s*\{[^}]*height:\s*44px[^}]*font-size:\s*16px/s);
    expect(css).toMatch(/\.map-search-cancel\s*\{[^}]*min-height:\s*44px/s);
    // No breakpoint may override the header control heights.
    expect(css.match(/\.map-(search-shell|ai-action)\s*\{[^}]*\bheight:/g)).toHaveLength(2);
  });

  it('provides intentional light and dark mobile shell palettes with theme-aware map visibility', () => {
    const css = read('index.css');

    for (const token of [
      '--mobile-shell-surface-strong:',
      '--mobile-shell-text:',
      '--mobile-shell-text-muted:',
      '--mobile-map-overlay:',
      '--mobile-map-edge:',
      '--mobile-ping-cradle:',
      '--map-chrome-surface:',
      '--map-chrome-text:',
      '--map-chrome-muted:',
      '--map-ping-label:',
      '--map-control-surface:',
    ]) {
      expect(ruleBetween(css, ':root {', '.dark {', ':root')).toContain(token);
      expect(ruleBetween(css, '.dark {', 'html, body, #root', '\\.dark')).toContain(token);
    }

    expect(css).toMatch(/\.map-search-icon\s*\{[^}]*color:\s*var\(--map-chrome-muted\)/s);
    expect(css).toMatch(/\.map-search-input\s*\{[^}]*color:\s*var\(--map-chrome-text\)/s);
    expect(css).toMatch(/\.map-status-chip\s*\{[^}]*color:\s*var\(--map-chrome-text\)/s);
    expect(css).toMatch(/\.mobile-primary-nav-surface\s*\{[^}]*color:\s*var\(--map-chrome-muted\)/s);
    // The map is never dimmed: the overlay is transparent in both themes and only the edge fades remain.
    expect(css.match(/--mobile-map-overlay:\s*transparent;/g)).toHaveLength(2);
    expect(css).toMatch(/\.map-blue-tint-overlay\s*\{\s*background:\s*var\(--mobile-map-overlay\)/);
    expect(css).toMatch(/\.map-blue-tint-soft\s*\{\s*background:\s*var\(--mobile-map-edge\)/);
  });

  it('keeps production Tailwind utilities from overriding semantic shell geometry and foregrounds', () => {
    const header = read('views/street-parking/HeaderBar.tsx');
    const map = read('views/StreetParkingView.tsx');
    const classNames = (source: string, semanticClass: string) => {
      const match = source.match(new RegExp(`className="([^"]*\\b${semanticClass}\\b[^"]*)"`));
      expect(match).not.toBeNull();
      return match?.[1] ?? '';
    };

    const searchShell = classNames(header, 'map-search-shell');
    expect(searchShell).not.toContain('w-full');
    expect(searchShell).not.toMatch(/(?:^|\s)(?:md:)?h-\[/);

    const searchIcon = classNames(header, 'map-search-icon');
    expect(searchIcon).not.toContain('text-[var(--color-text-secondary)]');

    const searchInput = classNames(header, 'map-search-input');
    expect(searchInput).not.toContain('text-[var(--color-text)]');
    expect(searchInput).not.toContain('placeholder-[var(--color-text-secondary)]');

    const activity = read('views/street-parking/MapActivityStatus.tsx');
    const statusRow = classNames(map, 'map-status-row');
    expect(statusRow).not.toMatch(/(?:^|\s)w-full(?:\s|$)/);
    expect(statusRow).toContain('md:w-full');

    for (const statusClass of ['is-available', 'map-empty-card']) {
      const statusChip = classNames(activity, `map-status-chip ${statusClass}`);
      expect(statusChip).not.toMatch(/(?:^|\s)text-(?:emerald-400|\[var\(--color-text-secondary\)\])(?:\s|$)/);
    }
  });

  it('keeps the centered Ping geometry while using the lighter theme-aware cradle', () => {
    const css = read('index.css');
    const orbit = css.match(/\.mobile-primary-nav-ping-orbit\s*\{([^}]*)\}/s)?.[1] ?? '';

    expect(orbit).toMatch(/width:\s*72px/);
    expect(orbit).toMatch(/height:\s*72px/);
    expect(orbit).toMatch(/background:\s*var\(--mobile-ping-cradle\)/);
    expect(orbit).toMatch(/border:\s*1px solid var\(--mobile-ping-cradle-border\)/);
  });

  it('keeps the car and Locate controls in one aligned vertical utility stack at every mobile viewport', () => {
    const css = read('index.css');
    const map = read('views/StreetParkingView.tsx');
    expect(map).toContain('map-secondary-controls flex flex-col items-end');
    expect(css).toMatch(/@media \(max-height: 500px\) \{/);
    expect(css).toMatch(/@media \(max-height: 500px\)[\s\S]*?\.mobile-map-controls \.map-secondary-controls\s*\{[^}]*position:\s*fixed[^}]*right:\s*max\(var\(--map-chrome-inset\),\s*env\(safe-area-inset-right,\s*0px\)\);[^}]*bottom:\s*calc\(var\(--mobile-primary-nav-space\) \+ 10px\)[^}]*flex-direction:\s*column[^}]*gap:\s*10px/s);
    expect(css).toMatch(/\.map-control-button\s*\{[^}]*width:\s*48px[^}]*height:\s*48px/s);
    expect(css).toMatch(/@media \(max-height: 500px\)[\s\S]*?\.map-timer-chip\s*\{[^}]*position:\s*fixed/s);
    expect(map).toContain('map-timer-chip');
  });

  it('anchors portrait map controls above the complete safe-area-aware centered-Ping footprint', () => {
    const css = read('index.css');
    const portraitControls = ruleBetween(
      css,
      '@media (max-width: 767px)',
      '.mobile-primary-nav-ping',
      '\\.mobile-map-controls \\.map-secondary-controls',
    );

    expect(portraitControls).toMatch(/position:\s*fixed/);
    expect(portraitControls).toMatch(/right:\s*max\(var\(--map-chrome-inset\),\s*env\(safe-area-inset-right,\s*0px\),\s*calc\(50% - var\(--map-chrome-max\) \/ 2\)\)/);
    expect(portraitControls).toMatch(/bottom:\s*calc\(var\(--mobile-primary-nav-space\) \+ 14px\)/);
    expect(portraitControls).toMatch(/width:\s*auto/);
    expect(portraitControls).toMatch(/margin:\s*0/);
    expect(portraitControls).toMatch(/flex-direction:\s*column/);
    expect(portraitControls).toMatch(/gap:\s*10px/);
  });

  it('keeps the center Ping core stationary while suppressing its idle halo for reduced motion', () => {
    const css = read('index.css');
    expect(css).toMatch(/\.mobile-primary-nav-ping-orbit::before\s*\{[^}]*animation:\s*mobile-primary-nav-ping-pulse 2\.8s/s);
    expect(css).toMatch(/@keyframes mobile-primary-nav-ping-pulse\s*\{[\s\S]*transform:\s*scale\(1\.28\)[\s\S]*opacity:\s*0/s);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.mobile-primary-nav-ping-orbit::before\s*\{[^}]*animation:\s*none[^}]*opacity:\s*0/s);
    expect(css).not.toMatch(/\.mobile-primary-nav-ping-core\s*\{[^}]*animation:/s);
  });

  it('keeps the compact 44px Locate control at the desktop breakpoint', () => {
    const css = read('index.css');
    expect(css).toMatch(/@media \(min-width: 768px\)[\s\S]*?\.map-control-button\s*\{[^}]*width:\s*44px[^}]*height:\s*44px/s);
  });
});
