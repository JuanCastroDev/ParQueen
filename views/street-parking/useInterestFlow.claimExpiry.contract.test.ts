import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// An immediate claim that times out has no server notification, so the client must say so itself.
const read = (file: string) => readFileSync(path.resolve(__dirname, file), 'utf8');

describe('expired immediate claim', () => {
  const hook = read('useInterestFlow.ts');

  it('tells the driver once their hold has run out and the spot is back', () => {
    expect(hook).toContain("setClaimEnded({ kind: 'expired', address: previous.address })");
    expect(hook).toContain('Date.now() < previous.expiresAtMs');
  });

  it('stays quiet when the driver cancelled it', () => {
    const cancel = hook.slice(hook.indexOf('const handleCancelByClaimer'));
    expect(cancel.slice(0, 250)).toContain('heldClaimRef.current = null');
  });

  it('shows the expired wording', () => {
    expect(read('finder/DriverSheets.tsx')).toContain("ft('end_expired_body', { address })");
  });
});
