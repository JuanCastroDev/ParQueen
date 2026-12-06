import { test } from 'vitest';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { consumeNonce, installWithApproval, verifySignedApproval } from './gate.mjs';

const pair = generateKeyPairSync('ed25519');
const pem = pair.publicKey.export({ type: 'spki', format: 'pem' });
const fixedNow = Date.parse('2026-12-05T20:00:00.000Z');
const digest = c => createHash('sha256').update(c).digest('hex');
const signer = 'c'.repeat(64);
const commit = 'd'.repeat(40);
function claims(overrides = {}) {
  return {
    schema: 'parqueen-android-install-v1', action: 'install-replace',
    deviceSerial: 'TEST-DEVICE-01', deviceModel: 'SM-G981U1', packageId: 'app.parqueen',
    apkSha256: digest('test apk bytes'), apkSignerSha256: signer,
    installedSignerSha256: signer, sourceCommit: commit, buildVariant: 'debug',
    issuedAt: '2026-12-05T19:59:00.000Z', expiresAt: '2026-12-05T20:03:00.000Z',
    nonce: 'a'.repeat(32), ...overrides,
  };
}
function envelope(c = claims()) {
  return { claims: c, signature: sign(null, Buffer.from(JSON.stringify(c)), pair.privateKey).toString('base64') };
}
function denied(fn, message) { assert.throws(fn, e => e instanceof Error && e.message.startsWith('INSTALL_DENIED: ') && e.message.includes(message)); }

test('valid Ed25519 founder approval passes', () => {
  assert.equal(verifySignedApproval(envelope(), pem, fixedNow).packageId, 'app.parqueen');
});
test('missing, forged, and changed signatures deny', () => {
  denied(() => verifySignedApproval({ claims: claims() }, pem, fixedNow), 'approval envelope');
  const doc = envelope();
  doc.claims.apkSha256 = 'e'.repeat(64);
  denied(() => verifySignedApproval(doc, pem, fixedNow), 'signature');
  const attacker = generateKeyPairSync('ed25519');
  const forged = envelope();
  const otherPem = attacker.publicKey.export({ type: 'spki', format: 'pem' });
  denied(() => verifySignedApproval(forged, otherPem, fixedNow), 'signature');
});
test('expired, future, and excessive approvals deny', () => {
  denied(() => verifySignedApproval(envelope(), pem, fixedNow + 180_000), 'time window');
  denied(() => verifySignedApproval(envelope(), pem, fixedNow - 120_000), 'time window');
  denied(() => verifySignedApproval(envelope(claims({ expiresAt: '2026-12-05T20:10:00.000Z' })), pem, fixedNow), 'time window');
});
test('wrong device, package, operation, extra claims and invalid nonce deny', () => {
  for (const override of [
    {deviceModel:'SM-X999'}, {packageId:'app.parqueen.qa'}, {action:'uninstall'},
    {deviceSerial:'bad serial'}, {nonce:'x'.repeat(32)}, {other:'extra'},
  ]) denied(() => verifySignedApproval(envelope(claims(override)), pem, fixedNow), 'approval');
});
test('single-use nonce is atomic and rejects replay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pq-gate-used-'));
  try {
    consumeNonce('1'.repeat(32), dir);
    denied(() => consumeNonce('1'.repeat(32), dir), 'approval already used');
  } finally { rmSync(dir, { recursive:true, force:true }); }
});
function fakeRunner({ apkBytes = 'test apk bytes', badgingPackage = 'app.parqueen',
  badgingDebug = true, cert = signer, installedCert = signer, model = 'SM-G981U1',
  existing = true, failInstall = false, installOutput = 'Success' } = {}) {
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'git') return commit;
    if (cmd === 'aapt') return "package: name='" + badgingPackage + "'\n" + (badgingDebug ? 'application-debuggable\n' : '');
    if (cmd === 'apksigner') return 'Signer #1 certificate SHA-256 digest: '
      + (args.at(-1).endsWith('installed.apk') ? installedCert : cert);
    if (cmd === 'adb') {
      const action = args.slice(2);
      if (action[0] === 'get-state') return 'device';
      if (action[1] === 'getprop') return model;
      if (action[1] === 'pm') return existing ? 'package:/data/app/safe/base.apk' : '';
      if (action[0] === 'pull') { writeFileSync(action[2], apkBytes); return 'pulled'; }
      if (action[0] === 'install') { if (failInstall) throw Error('ADB failure'); return installOutput; }
    }
    throw Error('Unexpected command ' + cmd + ' ' + args.join(' '));
  };
  return { run, calls };
}
function setup(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'pq-gate-apk-'));
  const apk = join(dir, 'candidate.apk');
  writeFileSync(apk, 'test apk bytes');
  try { return fn(apk); } finally { rmSync(dir, { recursive:true, force:true }); }
}
test('approved replacement is exactly adb install -r after signer checks', () => setup(apk => {
  const fake = fakeRunner(); const consumed = [];
  const out = installWithApproval({approval:envelope(),publicKeyPem:pem,apkPath:apk,
    clock:()=>fixedNow,run:fake.run,consume:n=>consumed.push(n)});
  assert.equal(out.status, 'INSTALLED');
  assert.deepEqual(consumed, ['a'.repeat(32)]);
  assert.equal(fake.calls.filter(x=>x[0]==='adb'&&x[3]==='install').length,1);
  assert.ok(fake.calls.some(x=>x[0]==='adb'&&x[3]==='install'&&x[4]==='-r'));
  assert.ok(fake.calls.every(x=>!x.includes('uninstall')&&!x.includes('clear')));
}));
test('no mutating ADB on invalid APK hash, wrong package, bad signer or device', () => setup(apk => {
  const scenarios = [
    { claims: claims({apkSha256:'f'.repeat(64)}), fake:fakeRunner() },
    { claims: claims(), fake:fakeRunner({badgingPackage:'app.parqueen.qa'}) },
    { claims: claims(), fake:fakeRunner({cert:'e'.repeat(64)}) },
    { claims: claims(), fake:fakeRunner({installedCert:'e'.repeat(64)}) },
    { claims: claims(), fake:fakeRunner({model:'SM-G998U1'}) },
    { claims: claims(), fake:fakeRunner({existing:false}) },
  ];
  for (const s of scenarios) {
    let consumed = false;
    assert.throws(() => installWithApproval({approval:envelope(s.claims),publicKeyPem:pem,
      apkPath:apk,clock:()=>fixedNow,run:s.fake.run,consume:()=>{consumed=true;}}));
    assert.equal(consumed,false);
    assert.equal(s.fake.calls.filter(x=>x[0]==='adb'&&x[3]==='install').length,0);
  }
}));
test('failed install consumes approval before invoking adb', () => setup(apk => {
  const fake = fakeRunner({failInstall:true}); let consumed = false;
  assert.throws(() => installWithApproval({approval:envelope(),publicKeyPem:pem,apkPath:apk,
    clock:()=>fixedNow,run:fake.run,consume:()=>{consumed=true;}}), /ADB failure/);
  assert.equal(consumed,true);
}));
test('reused founder approval cannot invoke ADB install twice', () => setup(apk => {
  const fake = fakeRunner(); const seen = new Set();
  const consume = n => { if(seen.has(n)) throw Error('INSTALL_DENIED: approval already used'); seen.add(n); };
  const opts = {approval:envelope(),publicKeyPem:pem,apkPath:apk,clock:()=>fixedNow,run:fake.run,consume};
  installWithApproval(opts);
  denied(() => installWithApproval(opts), 'approval already used');
  assert.equal(fake.calls.filter(x=>x[0]==='adb'&&x[3]==='install').length,1);
}));

test('approval expiring during read-only preflight denies without consuming or installing', () => setup(apk => {
  const fake = fakeRunner(); let reads = 0; let consumed = false;
  denied(() => installWithApproval({approval:envelope(),publicKeyPem:pem,apkPath:apk,
    clock:() => ++reads === 1 ? fixedNow : fixedNow + 200_000,
    run:fake.run,consume:()=>{consumed=true;}}), 'time window');
  assert.equal(consumed, false);
  assert.equal(fake.calls.filter(x=>x[0]==='adb'&&x[3]==='install').length, 0);
}));

test('approval expiring just after nonce consumption denies and burns the nonce', () => setup(apk => {
  const fake = fakeRunner(); let reads = 0; let consumed = false;
  denied(() => installWithApproval({approval:envelope(),publicKeyPem:pem,apkPath:apk,
    clock:() => ++reads < 3 ? fixedNow : fixedNow + 200_000,
    run:fake.run,consume:()=>{consumed=true;}}), 'time window');
  assert.equal(consumed, true);
  assert.equal(fake.calls.filter(x=>x[0]==='adb'&&x[3]==='install').length, 0);
}));

test('install is not reported successful without explicit ADB Success output', () => setup(apk => {
  const fake = fakeRunner({installOutput:'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]'});
  denied(() => installWithApproval({approval:envelope(),publicKeyPem:pem,apkPath:apk,
    clock:()=>fixedNow,run:fake.run,consume:()=>{}}), 'ADB did not confirm');
}));
