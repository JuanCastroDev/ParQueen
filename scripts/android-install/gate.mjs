// T912 — founder-authorized replacement of the physical ParQueen Android app.
// This is a defense-in-depth launcher. A process allowed to invoke adb directly
// can bypass it; see docs/security/ANDROID_APK_INSTALL_GATE.md.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const GATE_HOME = join(homedir(), '.parqueen', 'install-gate');
const PUBLIC_KEY_FILE = join(GATE_HOME, 'founder-public-key.pem');
const USED_DIRECTORY = join(GATE_HOME, 'used');
const FIELDS = Object.freeze([
  'schema', 'action', 'deviceSerial', 'deviceModel', 'packageId',
  'apkSha256', 'apkSignerSha256', 'installedSignerSha256',
  'sourceCommit', 'buildVariant', 'issuedAt', 'expiresAt', 'nonce',
]);
const HEX64 = /^[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}$/;
const NONCE = /^[0-9a-f]{32,64}$/;
const MAX_LIFETIME_MS = 5 * 60 * 1000;

function deny(reason) { throw new Error('INSTALL_DENIED: ' + reason); }
function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every(k => Object.hasOwn(value, k));
}
function validInstant(value) {
  if (typeof value !== 'string') return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}
function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function command(program, args) {
  return execFileSync(program, args, {
    cwd: ROOT, encoding: 'utf8', shell: false, maxBuffer: 1024 * 1024,
    windowsHide: true,
  }).trim();
}

export function assertApprovalWindow(c, now = Date.now()) {
  // A signed approval is not sufficient once its brief UTC window has elapsed.
  // Always recheck with a FRESH clock reading at the device-mutation boundary.
  const issued = validInstant(c?.issuedAt);
  const expiry = validInstant(c?.expiresAt);
  if (!Number.isFinite(now) || !Number.isFinite(issued) || !Number.isFinite(expiry)
      || issued > now + 30_000 || expiry <= now
      || expiry <= issued || expiry - issued > MAX_LIFETIME_MS) {
    deny('approval time window');
  }
}

export function verifySignedApproval(doc, publicKeyPem, now = Date.now()) {
  if (!exactKeys(doc, ['claims', 'signature'])) deny('approval envelope shape');
  const c = doc.claims;
  if (!exactKeys(c, FIELDS) || FIELDS.some(k => typeof c[k] !== 'string')) {
    deny('approval fields');
  }
  if (c.schema !== 'parqueen-android-install-v1' || c.action !== 'install-replace'
      || c.packageId !== 'app.parqueen' || c.deviceModel !== 'SM-G981U1'
      || !/^[A-Za-z0-9._:-]{4,128}$/.test(c.deviceSerial)
      || !HEX64.test(c.apkSha256) || !HEX64.test(c.apkSignerSha256)
      || !HEX64.test(c.installedSignerSha256) || !SHA.test(c.sourceCommit)
      || !['debug', 'release'].includes(c.buildVariant) || !NONCE.test(c.nonce)) {
    deny('approval identity or action');
  }
  assertApprovalWindow(c, now);
  if (typeof doc.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(doc.signature)) {
    deny('signature encoding');
  }
  let key;
  try { key = createPublicKey(publicKeyPem); } catch { deny('invalid founder public key'); }
  if (key.asymmetricKeyType !== 'ed25519') deny('expected Ed25519 public key');
  const signature = Buffer.from(doc.signature, 'base64');
  if (signature.length !== 64
      || !verify(null, Buffer.from(JSON.stringify(c), 'utf8'), key, signature)) {
    deny('founder signature invalid');
  }
  return c;
}

function signerDigest(text) {
  const digests = [...text.matchAll(/Signer #\d+ certificate SHA-256 digest:\s*([a-f0-9:]+)/gi)]
    .map(m => m[1].replaceAll(':', '').toLowerCase());
  if (digests.length !== 1 || !HEX64.test(digests[0])) deny('signer identity unavailable');
  return digests[0];
}
function apkMetadata(apk, run) {
  const badging = run('aapt', ['dump', 'badging', apk]);
  const packageId = badging.match(/package:\s+name='([^']+)'/)?.[1];
  if (packageId !== 'app.parqueen') deny('APK package is not app.parqueen');
  return { packageId, buildVariant: /(^|\n)application-debuggable(\r?\n|$)/.test(badging) ? 'debug' : 'release' };
}
function installedBasePath(text) {
  const paths = text.split(/\r?\n/).map(s => s.trim())
    .filter(s => s.startsWith('package:')).map(s => s.slice(8));
  const bases = paths.filter(s => /\/base\.apk$/.test(s));
  if (bases.length !== 1 || bases[0].includes('\0')) deny('existing app base APK unavailable');
  return bases[0];
}
function secureUsedDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) {
    deny('replay store must be a real directory');
  }
}
export function consumeNonce(nonce, directory = USED_DIRECTORY) {
  if (!NONCE.test(nonce)) deny('invalid approval nonce');
  secureUsedDirectory(directory);
  const receipt = join(directory, nonce + '.used');
  let fd;
  try {
    fd = openSync(receipt, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, 'consumed\n');
    fsyncSync(fd); // Do not issue an install before the replay receipt is flushed.
  } catch (error) {
    deny(error?.code === 'EEXIST' ? 'approval already used' : 'cannot persist single-use approval');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// run and consume are injectable solely for offline tests; the CLI does not
// expose them or accept executable paths, device overrides, or key overrides.
export function installWithApproval({
  approval, publicKeyPem, apkPath, run = command, consume = consumeNonce,
  clock = Date.now,
}) {
  // Verify the founder signature before any ADB call or install-related action.
  if (typeof clock !== 'function') deny('clock source unavailable');
  const c = verifySignedApproval(approval, publicKeyPem, clock());
  if (typeof apkPath !== 'string' || !apkPath.toLowerCase().endsWith('.apk')) deny('APK path');
  if (!existsSync(apkPath) || !lstatSync(apkPath).isFile() || lstatSync(apkPath).isSymbolicLink()) {
    deny('APK must be a regular file');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'parqueen-t912-'));
  try {
    const snapshot = join(scratch, 'candidate.apk');
    copyFileSync(apkPath, snapshot, constants.COPYFILE_EXCL);
    if (sha256(snapshot) !== c.apkSha256) deny('APK hash mismatch');
    if (run('git', ['rev-parse', 'HEAD']) !== c.sourceCommit) deny('source commit mismatch');
    const metadata = apkMetadata(snapshot, run);
    if (metadata.packageId !== c.packageId || metadata.buildVariant !== c.buildVariant) {
      deny('APK variant mismatch');
    }
    const candidateSigner = signerDigest(run('apksigner', ['verify', '--print-certs', snapshot]));
    if (candidateSigner !== c.apkSignerSha256) deny('APK signer differs from approval');

    const adb = args => run('adb', ['-s', c.deviceSerial, ...args]);
    if (adb(['get-state']) !== 'device') deny('target device unavailable');
    if (adb(['shell', 'getprop', 'ro.product.model']) !== c.deviceModel) {
      deny('unexpected Android device model');
    }
    const base = installedBasePath(adb(['shell', 'pm', 'path', c.packageId]));
    const installed = join(scratch, 'installed.apk');
    adb(['pull', base, installed]); // Reads installed APK; never clears app data.
    if (!existsSync(installed)) deny('installed package could not be inspected');
    const installedSigner = signerDigest(run('apksigner', ['verify', '--print-certs', installed]));
    if (installedSigner !== c.installedSignerSha256 || installedSigner !== candidateSigner) {
      deny('installed signer mismatch; uninstall is forbidden');
    }
    if (sha256(snapshot) !== c.apkSha256) deny('APK changed during preflight');
    // Slow read-only preflight MUST NOT turn an expired approval into permission.
    assertApprovalWindow(c, clock());
    // A denied or failed install cannot be retried with the same signed approval.
    consume(c.nonce);
    // Consumption may also take time. If expiry crosses this boundary, DENY
    // without sending any install, and require a fresh founder authorization.
    assertApprovalWindow(c, clock());
    const installResult = adb(['install', '-r', snapshot]); // The only device mutation performed.
    if (!/(^|\n)Success\s*$/.test(installResult)) deny('ADB did not confirm a successful install');
    return { status: 'INSTALLED', sourceCommit: c.sourceCommit, apkSha256: c.apkSha256 };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function cli() {
  if (process.argv.length !== 6 || process.argv[2] !== '--apk' || process.argv[4] !== '--approval') {
    deny('usage: node scripts/android-install/gate.mjs --apk ABSOLUTE_APK --approval ABSOLUTE_JSON');
  }
  const apkPath = process.argv[3];
  const approvalPath = process.argv[5];
  if (!isAbsolute(apkPath) || !isAbsolute(approvalPath)) deny('APK and approval paths must be absolute');
  // Key is pinned to a founder-controlled host location; no CLI override exists.
  if (!existsSync(PUBLIC_KEY_FILE) || lstatSync(PUBLIC_KEY_FILE).isSymbolicLink()) {
    deny('founder public key missing or linked; enrollment required');
  }
  const key = readFileSync(PUBLIC_KEY_FILE, 'utf8');
  const doc = JSON.parse(readFileSync(approvalPath, 'utf8'));
  const result = installWithApproval({ approval: doc, publicKeyPem: key, apkPath });
  console.log('T912 installation complete. APK SHA-256: ' + result.apkSha256);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { cli(); } catch (error) {
    console.error(error?.message?.startsWith('INSTALL_DENIED:')
      ? error.message : 'INSTALL_DENIED: failed closed (inspect local private logs)');
    process.exitCode = 1;
  }
}
