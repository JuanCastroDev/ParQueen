import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as P from './functions-deploy-policy.mjs';
import { planFiles, main } from './functions-deploy-plans.mjs';
import { readPlan } from './functions-single-deploy.mjs';
import { tmp } from './functions-deploy-fixtures.mjs';

const head = 'a'.repeat(40);

describe('deployment plan writer', () => {
  it('writes eleven plans, each accepted by the runner\'s own plan check', () => {
    const files = planFiles({ pr: 500, head });
    expect(files.map(f => f.path.slice(P.PLAN_DIR.length))).toEqual([
      'operation-a.json', 'operation-b.json',
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `release-r${n}.json`),
    ]);
    for (const file of files) {
      const cache = { blob: () => Buffer.from(file.text), blobId: () => 'b'.repeat(40) };
      const { plan } = readPlan(cache, { commit: head }, file.path);
      expect(plan.sourceEvidence).toEqual({ pr: 500, head });
    }
  });
  it('writes a follow-up plan alone, never with the release plans', () => {
    const files = planFiles({ pr: 501, head, followUp: 'E1' });
    expect(files.map(f => f.path.slice(P.PLAN_DIR.length))).toEqual(['release-e1.json']);
    expect(readPlan({ blob: () => Buffer.from(files[0].text), blobId: () => 'b'.repeat(40) }, { commit: head }, files[0].path).plan).toMatchObject({ operation: 'E1', function: 'deleteAccount,adminEraseAccount' });
    expect(() => planFiles({ pr: 501, head, followUp: 'R5' })).toThrow(/follow-up/);
  });
  it('refuses a short or missing head and pull request number', () => {
    expect(() => planFiles({ pr: 500, head: 'abc1234' })).toThrow(/40-character/);
    expect(() => planFiles({ pr: NaN, head })).toThrow(/pull request number/);
  });
  it('writes nothing unless asked to', () => {
    const base = tmp('plans-');
    const argv = ['--pr', '500', '--head', head];
    const [first] = main(argv, { log: () => {}, base });
    expect(existsSync(join(base, first.path))).toBe(false);
    main([...argv, '--write'], { log: () => {}, base });
    expect(existsSync(join(base, first.path))).toBe(true);
  });
});
