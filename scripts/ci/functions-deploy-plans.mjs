#!/usr/bin/env node
// Writes the eleven deployment plans for one reviewed source pull request.
//   node scripts/ci/functions-deploy-plans.mjs --pr <number> --head <40-hex sha> [--follow-up E1] [--write]
// With --follow-up it writes only that one plan: a follow-up has its own, later source pull request.
// Without --write it only lists what it would write. A plan authorizes nothing: the runner reads it
// from verified main, and each run still needs a signed decision.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as P from './functions-deploy-policy.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RATIONALE = Object.freeze({
  A: 'Operation A: replace the contained revision of sendMessage with the reviewed 1.0 source.',
  B: 'Operation B: replace the contained revision of generateSmartReplies, after Operation A is verified.',
});

export function planFiles({ pr, head, followUp = '' }) {
  if (!Number.isSafeInteger(pr) || pr < 1) throw new Error('--pr must be a pull request number');
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error('--head must be a full 40-character commit id');
  if (followUp && !Object.hasOwn(P.FOLLOW_UPS, followUp)) throw new Error('--follow-up must name a follow-up operation');
  const operations = followUp ? [[`release-${followUp.toLowerCase()}`, P.FOLLOW_UPS[followUp], `Follow-up ${followUp}: ${P.FOLLOW_UPS[followUp].title}, from its own reviewed source.`]] : [
    ...Object.values(P.OPERATIONS).map(op => [`operation-${op.id.toLowerCase()}`, op, RATIONALE[op.id]]),
    ...Object.values(P.RELEASE_STAGES).map(op => [`release-${op.id.toLowerCase()}`, op,
      `Release stage ${op.id} from the reviewed 1.0 source: ${op.function.split(',').length} named functions.`]),
  ];
  return operations.map(([name, op, rationale]) => {
    const plan = {
      schema: P.PLAN_SCHEMA, operation: op.id, function: op.function,
      project: { id: P.PROJECT.id, number: P.PROJECT.number }, region: P.REGION,
      sourceEvidence: { pr, head }, rationale,
    };
    return { path: `${P.PLAN_DIR}${name}.json`, text: JSON.stringify(plan, null, 2) + '\n' };
  });
}

export function main(argv, { log = console.log, base = root } = {}) {
  const value = name => { const i = argv.indexOf(name); return i < 0 ? '' : argv[i + 1] || ''; };
  const files = planFiles({ pr: Number(value('--pr')), head: value('--head'), followUp: value('--follow-up') });
  for (const file of files) {
    if (argv.includes('--write')) {
      mkdirSync(dirname(join(base, file.path)), { recursive: true });
      writeFileSync(join(base, file.path), file.text);
    }
    log(`${argv.includes('--write') ? 'wrote' : 'would write'} ${file.path}`);
  }
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(1); }
}
