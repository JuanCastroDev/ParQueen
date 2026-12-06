import { test } from 'vitest';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('./host-audit.ps1', import.meta.url));
const audit = readFileSync(scriptPath, 'utf8');
const isWindows = process.platform === 'win32';

const BOOLEAN_FIELDS = [
  'KEY_EXISTS', 'KEY_READABLE', 'VENDOR_KEYS_OVERRIDE', 'ADB_SERVER_SOCKET_OVERRIDE',
  'ADB_ON_PATH', 'DEFAULT_SDK_ADB_PRESENT', 'ADB_PROCESS_PRESENT',
];
const NO_GO = 'T913_HOST_BOUNDARY=NO_GO_REVIEW_POTENTIAL_AGENT_ADB_ACCESS';
const NOT_ESTABLISHED = 'T913_HOST_BOUNDARY=NOT_ESTABLISHED_MANUAL_ISOLATION_PROOF_REQUIRED';

// Code only: comments, quoted strings and $variables removed, so a remaining
// "adb" is a command or argument the script actually runs.
const code = audit.split(/\r?\n/)
  .map(line => line.replace(/(^|\s)#.*$/, ''))
  .join('\n')
  .replace(/'[^'\n]*'|"[^"\n]*"/g, "''")
  .replace(/\$\{?[A-Za-z_][\w:]*\}?/g, '$v');

const childEnv = {};
for (const [name, value] of Object.entries(process.env)) {
  // Use the machine's execution policy: never inherit a parent session's
  // -ExecutionPolicy Bypass. No PARQUEEN_* secrets reach the child either.
  // PSModulePath is left for each shell to build: PowerShell 7's breaks 5.1.
  if (/^(PSExecutionPolicyPreference|PSModulePath)$/i.test(name) || /^PARQUEEN_/i.test(name)) continue;
  childEnv[name] = value;
}
const spawnOptions = { encoding: 'utf8', env: childEnv, timeout: 60_000, windowsHide: true };

/** The shell's effective execution policy, or null when the shell is not installed. */
function effectivePolicy(shell) {
  const probe = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', 'Get-ExecutionPolicy'], spawnOptions);
  return probe.error || probe.status !== 0 ? null : probe.stdout.trim();
}

// Windows PowerShell 5.1 (what the operator doc runs) and PowerShell 7 where
// installed. Each has its own execution policy. A shell whose policy refuses
// local unsigned scripts is skipped, never bypassed.
const shells = (isWindows ? ['powershell.exe', 'pwsh'] : ['pwsh'])
  .map(shell => ({ shell, policy: effectivePolicy(shell) }))
  .filter(s => s.policy !== null)
  .map(s => ({ ...s, runnable: !/^(Restricted|AllSigned)$/i.test(s.policy) }));

function runAudit(shell) {
  return spawnSync(shell, ['-NoProfile', '-NonInteractive', '-File', scriptPath], spawnOptions);
}

test('the audit never invokes adb and only looks it up', () => {
  const mentions = [...code.matchAll(/[^\n]*\badb\b[^\n]*/gi)].map(m => m[0].trim());
  assert.ok(mentions.length > 0);
  for (const line of mentions) {
    const rest = line.replace(/Get-Command adb\.exe\b/g, '').replace(/Get-Process -Name adb\b/g, '');
    assert.doesNotMatch(rest, /\badb\b/i, `unexpected adb use: ${line}`);
  }
  // No way to start a process or evaluate text as code.
  assert.doesNotMatch(code, /(^|[\s;({|])[&.]\s*['$]|Start-Process|Invoke-|\biex\b|Start-Job|\bcmd(\.exe)?\b|Diagnostics\.Process|\.Invoke\(/i);
});

test('the audit is read-only', () => {
  assert.doesNotMatch(code, /\b(Set|New|Remove|Stop|Start|Restart|Add|Clear|Move|Copy|Rename|Out|Export|Register|Unregister|Enable|Disable|Install|Uninstall|Grant|Revoke)-[A-Za-z]+/);
  assert.doesNotMatch(code, /IO\.File\]::(Write|Append|Create|Delete|Move|Copy|Replace|Set)|FileAccess\]::(Write|ReadWrite)|FileMode\]::(?!Open\b)|[^-\s=]\s*>|\s>\s*''/);
  assert.match(code, /\[System\.IO\.File\]::Open\(\$v, \[System\.IO\.FileMode\]::Open, \[System\.IO\.FileAccess\]::Read,/);
});

test('the audit can only end in NO_GO or NOT_ESTABLISHED, never a pass', () => {
  const verdicts = [...audit.matchAll(/T913_HOST_BOUNDARY=[A-Z_]+/g)].map(m => m[0]);
  assert.deepEqual([...new Set(verdicts)].sort(), [NO_GO, NOT_ESTABLISHED].sort());
  assert.doesNotMatch(audit, /=(PASS|GO|SECURE|ISOLATED)\b/);
  const exits = [...audit.matchAll(/\bexit\s+(\S+)/g)].map(m => m[1]);
  assert.ok(exits.length > 0 && exits.every(e => e === '2'), `non-2 exit: ${exits}`);
});

test('at least one PowerShell really executes the audit', () => {
  // CI runners ship pwsh. On Windows, a policy that blocks every shell fails
  // here: allow local scripts by policy rather than adding -ExecutionPolicy Bypass.
  assert.ok(shells.some(s => s.runnable),
    `no PowerShell can run host-audit.ps1 under its execution policy: ${JSON.stringify(shells)}`);
});

for (const { shell, policy, runnable } of shells) {
  test.skipIf(!runnable)(`executes under ${shell} (policy ${policy}) and reports every T913 field`, () => {
    const result = runAudit(shell);
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.stderr.trim(), '', `PowerShell reported an error: ${result.stderr}`);
    assert.equal(result.status, 2);
    const lines = result.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);

    if (!isWindows) {
      assert.deepEqual(lines, ['T913_AUDIT=NOT_APPLICABLE_NON_WINDOWS']);
      return;
    }

    const fields = new Map(lines.map(l => l.split('=')).map(([k, ...v]) => [k, v.join('=')]));
    assert.equal(fields.size, lines.length, 'duplicate output line');
    for (const name of BOOLEAN_FIELDS) {
      assert.match(fields.get(`T913_AGENT_CONTEXT_${name}`) ?? '', /^(True|False)$/, name);
    }
    const port = fields.get('T913_AGENT_CONTEXT_LOCAL_ADB_PORT');
    assert.match(port ?? '', /^(LISTENING|NOT_LISTENING|UNKNOWN)$/);
    assert.equal(lines.length, BOOLEAN_FIELDS.length + 2, `unexpected output: ${lines.join(' | ')}`);

    // The verdict follows from the indicators and is never a pass.
    const flag = name => fields.get(`T913_AGENT_CONTEXT_${name}`) === 'True';
    const exposed = flag('KEY_READABLE') || flag('VENDOR_KEYS_OVERRIDE') || flag('ADB_SERVER_SOCKET_OVERRIDE')
      || flag('ADB_PROCESS_PRESENT') || port === 'LISTENING';
    assert.equal(lines.at(-1), exposed ? NO_GO : NOT_ESTABLISHED);
  }, 90_000);
}
