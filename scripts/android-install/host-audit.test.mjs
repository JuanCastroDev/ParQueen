import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const audit = readFileSync(new URL('./host-audit.ps1', import.meta.url), 'utf8');
test('T913 host audit remains read-only and avoids device connections', () => {
  assert.match(audit, /T913_HOST_BOUNDARY=NOT_ESTABLISHED/);
  assert.match(audit, /Get-Command adb\.exe/);
  assert.doesNotMatch(audit, /&\s*adb\b|Start-Process\s+adb\b|Invoke-Expression\b|Set-Acl\b|Set-ItemProperty\b|Remove-Item\b|Stop-Process\b/);
  assert.match(audit, /T913_HOST_BOUNDARY=NO_GO/);
});
