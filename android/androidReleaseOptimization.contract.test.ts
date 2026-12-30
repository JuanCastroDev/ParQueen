import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const gradle = read('./app/build.gradle').replace(/^\s*\/\/.*$/gm, '');
const rules = read('./app/proguard-rules.pro').replace(/#.*$/gm, '');
const release = /buildTypes \{\s*release \{([\s\S]*?)\n {8}\}/.exec(gradle)?.[1] ?? '';

// Google Play measures shrinking, optimization and obfuscation in every uploaded bundle.
describe('Android release code optimization contract', () => {
  it('runs R8 with optimization on the release build only', () => {
    expect(release).toMatch(/^\s*minifyEnabled true\s*$/m);
    expect(release).toContain("getDefaultProguardFile('proguard-android-optimize.txt')");
    expect(gradle).not.toContain('proguard-android.txt');
    expect(gradle.match(/minifyEnabled/g)).toHaveLength(1);
  });

  it('keeps the Capacitor annotations, or asking for a permission crashes the app', () => {
    expect(rules).toMatch(/^-keep @interface com\.getcapacitor\.\*\* \{ \*; \}\s*$/m);
  });

  it('has no rule or property that switches a step off again', () => {
    expect(rules).not.toMatch(/-dont(shrink|optimize|obfuscate)\b/);
    expect(rules).not.toMatch(/-keep\S*\s+(public\s+)?(class|interface)\s+\*\*?\s/);
    expect(read('./gradle.properties').replace(/#.*$/gm, '')).not.toMatch(/android\.enableR8/);
  });
});
