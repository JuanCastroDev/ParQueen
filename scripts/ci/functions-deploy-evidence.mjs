// The complete evidence behind one deployment: which signed documents were accepted, for which pull
// requests, and that together they cover every file of the sealed deployment workspace.
//
// Used by functions-single-deploy.mjs only. Reads Git objects and the GitHub API through its caller;
// writes nothing. See docs/PROVENANCE_RENEWAL.md.
import * as P from './functions-deploy-policy.mjs';
import { digestOf } from './functions-deploy-artifact.mjs';
import { fileVersions, trustHistoryProblems, WITHDRAWALS_PATH } from './provenance-renewal.mjs';

export class EvidenceError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const refuse = (code, detail) => { throw new EvidenceError(code, detail); };

// ── Protected mirrors (IR-A1) ─────────────────────────────────────────────────────────────────────
// The rulesets GitHub reports for tags. One active ruleset must cover the mirror tags, exclude nothing,
// and block both update and deletion. Bypass actors are shown only to administrators: when they are
// visible the list must be empty; otherwise the founder's setup check covers it (FD-G4).
export function mirrorRuleProblems(rulesets) {
  if (!Array.isArray(rulesets)) return ['tag rulesets unreadable'];
  const ok = rulesets.some((r) => {
    const names = r?.conditions?.ref_name;
    const types = new Set((Array.isArray(r?.rules) ? r.rules : []).map(x => x?.type));
    return r?.target === 'tag' && r.enforcement === 'active' && Array.isArray(names?.include) && Array.isArray(names.exclude)
      && names.include.some(p => P.MIRROR_RULES.patterns.includes(p)) && names.exclude.length === 0
      && P.MIRROR_RULES.ruleTypes.every(t => types.has(t)) && (r.bypass_actors === undefined || (Array.isArray(r.bypass_actors) && r.bypass_actors.length === 0));
  });
  return ok ? [] : [`no active tag ruleset protects ${P.MIRROR_RULES.patterns[0]} from ${P.MIRROR_RULES.ruleTypes.join(' and ')}`];
}
export async function readMirrorRules(get) {
  const list = await get(`/repos/${P.REPOSITORY}/rulesets?includes_parents=true&per_page=100`);
  if (!Array.isArray(list) || list.length >= 100) return null;
  const out = [];
  for (const r of list.filter(x => x?.target === 'tag' && x.enforcement === 'active')) {
    if (!Number.isSafeInteger(r.id)) return null;
    out.push(await get(`/repos/${P.REPOSITORY}/rulesets/${r.id}?includes_parents=true`));
  }
  return out;
}

// Revocations and withdrawals on main were never taken back.
export const trustFileProblems = (git, main) => trustHistoryProblems({
  anchors: fileVersions(git, main, P.TRUST_ANCHOR_PATH), withdrawals: fileVersions(git, main, WITHDRAWALS_PATH) });

// ── The accepted evidence set (IR-A2) ─────────────────────────────────────────────────────────────
// Every identity that made one pull request acceptable. The digest of the ordered rows is what the
// founder's decision signs, what the journal intent and the receipt keep, and what dispatch re-derives.
export const evidenceRow = (role, v) => Object.freeze({ role, pr: v.pr, head: v.head, base: v.base, tree: v.tree, merge: v.merge, keyId: v.evidence.keyId,
  originalCommit: v.evidence.originalCommit, originalSha256: v.evidence.originalSha256, sequence: v.evidence.sequence, commit: v.evidence.commit,
  documentSha256: v.evidence.documentSha256, attestationId: v.evidence.attestationId, expiresAt: new Date(v.evidence.expiresAt).toISOString() });
export const evidenceSet = ({ source, plan, transitions }) => {
  const rows = Object.freeze([evidenceRow('source', source), evidenceRow('plan', plan), ...transitions.map(t => evidenceRow('transition', t))]);
  return Object.freeze({ rows, sha256: digestOf(rows) });
};
// Refs can be deleted; the journal cannot. An attempt that already relied on a later link, or on other
// bytes for the same link, refuses an older or different history for that head.
export function assertNoRollback(rows, attempts) {
  for (const old of attempts.flatMap(a => a.intent.evidence || [])) {
    for (const now of rows.filter(r => r.head === old.head)) {
      if (now.originalCommit !== old.originalCommit || now.originalSha256 !== old.originalSha256) refuse('evidence-substituted', `PR ${now.pr}: another original than the journal recorded`);
      if (now.sequence < old.sequence) refuse('evidence-rollback', `PR ${now.pr}: link ${now.sequence}, the journal recorded ${old.sequence}`);
      if (now.sequence === old.sequence && (now.commit !== old.commit || now.documentSha256 !== old.documentSha256)) refuse('evidence-substituted', `PR ${now.pr}: link ${now.sequence} differs from the journal`);
    }
  }
}

// ── The whole sealed workspace (IR-A3) ────────────────────────────────────────────────────────────
// The source pull request's evidence covers the tree it merged. Main may have moved since: enabling
// production edits the session guard, for example. Every workspace file that differs must be explained,
// step by step and without a gap, by pull requests that carry their own evidence: the named transition
// pull requests, and the plan's own.
const listWorkspace = (git, commit) => new Map(git(['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...P.WORKSPACE_PATHS]).split('\0').filter(Boolean)
  .map((line) => { const i = line.indexOf('\t'); return [line.slice(i + 1), line.slice(0, i)]; }));
const differences = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter(p => a.get(p) !== b.get(p)).sort();

export const workspaceChanges = (git, pr) => differences(listWorkspace(git, pr.base), listWorkspace(git, pr.merge));

export function coverWorkspace(git, { source, main, plan, transitions }) {
  const order = git(['rev-list', '--first-parent', '--reverse', `${source.merge}..${main}`]).split('\n').filter(Boolean);
  const seen = new Map(); // one listing per commit: merges are the next pull request's base
  const workspaceAt = commit => { if (!seen.has(commit)) seen.set(commit, listWorkspace(git, commit)); return seen.get(commit); };
  const steps = [...transitions, plan].map(t => ({ t, at: order.indexOf(t.merge), changes: differences(workspaceAt(t.base), workspaceAt(t.merge)), named: t !== plan }));
  for (const s of steps.filter(x => x.named)) {
    if (s.at < 0) refuse('transition-order', `PR ${s.t.pr} was not merged after the source`);
    if (!s.changes.length) refuse('transition-unneeded', `PR ${s.t.pr} changes nothing that is deployed`);
  }
  const state = new Map(workspaceAt(source.merge));
  for (const s of steps.filter(x => x.at >= 0).sort((a, b) => a.at - b.at)) {
    const before = workspaceAt(s.t.base); const after = workspaceAt(s.t.merge);
    for (const p of s.changes) {
      if (state.get(p) !== before.get(p)) refuse('workspace-uncovered', `${p} changed before PR ${s.t.pr} without a named transition`);
      if (after.has(p)) state.set(p, after.get(p)); else state.delete(p);
    }
  }
  const open = differences(state, workspaceAt(main));
  if (open.length) refuse('workspace-uncovered', `${open.join(', ')}: name the merged pull request that changed it with --transition-prs`);
}
