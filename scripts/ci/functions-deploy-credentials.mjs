// The deploy identity on a clean runner: a Workload Identity Federation credential file, never a key.
//
// google-github-actions/auth writes an `external_account` file that exchanges the workflow run's OIDC
// token for a short-lived token of one service account. This module accepts exactly that shape, for
// exactly the reviewed pool, provider and service account, and nothing else: no service-account key,
// no user login, no executable or file credential source. It reads the file once and returns the
// principal it names; the file itself is handed to the pinned CLI by path.
//
// The pool, provider and account names are founder decision FD-G4. Nothing creates them.
import { createHash } from 'node:crypto';
import { PROJECT } from './functions-deploy-policy.mjs';

export const DEPLOY_IDENTITY = Object.freeze({
  serviceAccount: `parqueen-deployer@${PROJECT.id}.iam.gserviceaccount.com`,
  audience: `//iam.googleapis.com/projects/${PROJECT.number}/locations/global/workloadIdentityPools/parqueen-deploy/providers/github`,
  tokenUrl: 'https://sts.googleapis.com/v1/token',
  subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
});
export const impersonationUrl = account => `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${account}:generateAccessToken`;
const OIDC_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.actions\.githubusercontent\.com$/;
const ALLOWED_KEYS = new Set(['type', 'audience', 'subject_token_type', 'token_url', 'service_account_impersonation_url',
  'service_account_impersonation', 'credential_source', 'universe_domain']);

export class CredentialError extends Error {
  constructor(code, detail = '') { super(`${code}${detail ? `: ${detail}` : ''}`); this.code = code; }
}
const fail = (code, detail) => { throw new CredentialError(code, detail); };

export function parseFederationCredential(text) {
  let c; try { c = JSON.parse(String(text)); } catch { fail('credential-json'); }
  if (!c || typeof c !== 'object' || Array.isArray(c)) fail('credential-json');
  if (c.type !== 'external_account') fail('credential-type', 'only a federated external_account credential is accepted; never a key or a user login');
  const extra = Object.keys(c).filter(k => !ALLOWED_KEYS.has(k));
  if (extra.length) fail('credential-keys', extra.join(','));
  if (c.universe_domain !== undefined && c.universe_domain !== 'googleapis.com') fail('credential-universe');
  if (c.audience !== DEPLOY_IDENTITY.audience) fail('credential-audience', 'not the reviewed pool and provider');
  if (c.token_url !== DEPLOY_IDENTITY.tokenUrl) fail('credential-token-url');
  if (c.subject_token_type !== DEPLOY_IDENTITY.subjectTokenType) fail('credential-token-type');
  if (c.service_account_impersonation_url !== impersonationUrl(DEPLOY_IDENTITY.serviceAccount)) fail('credential-account', 'not the reviewed deploy account');
  const source = c.credential_source;
  if (!source || typeof source !== 'object') fail('credential-source');
  // A URL source only. `executable` would run a program and `file`/`environment_id` read other secrets.
  const sourceExtra = Object.keys(source).filter(k => !['url', 'headers', 'format'].includes(k));
  if (sourceExtra.length) fail('credential-source', sourceExtra.join(','));
  let url; try { url = new URL(source.url); } catch { fail('credential-source', 'no url'); }
  if (url.protocol !== 'https:' || !OIDC_HOST.test(url.hostname) || url.username || url.password || url.port) fail('credential-source', 'not the GitHub Actions token endpoint');
  return Object.freeze({
    account: DEPLOY_IDENTITY.serviceAccount,
    principalSha256: createHash('sha256').update(`federated:${DEPLOY_IDENTITY.serviceAccount}`).digest('hex'),
  });
}
