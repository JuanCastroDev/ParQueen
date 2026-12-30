import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
const info = read('ios/App/App/Info.plist');
const strings = read('ios/App/App/es.lproj/InfoPlist.strings');
const pbx = read('ios/App/App.xcodeproj/project.pbxproj');

const english = Object.fromEntries([...info.matchAll(/<key>(NS\w+UsageDescription)<\/key>\s*<string>([^<]+)<\/string>/g)].map(m => [m[1], m[2]]));
const spanish = Object.fromEntries([...strings.matchAll(/^"(\w+)" = "([^"\\]+)";$/gm)].map(m => [m[1], m[2]]));

describe('iOS permission texts', () => {
  it('has a Spanish text for every English one, and no other', () => {
    expect(Object.keys(english).length).toBeGreaterThan(0);
    expect(Object.keys(spanish).sort()).toEqual(Object.keys(english).sort());
    for (const key of Object.keys(english)) expect(spanish[key]).not.toBe(english[key]);
    // Every line is a comment or an entry: one bad line makes iOS ignore the whole file.
    for (const line of strings.trim().split(/\r?\n/)) expect(line).toMatch(/^(\/\*.*\*\/|"\w+" = "[^"\\]+";)$/);
  });

  it('says the location is used only while the app is open, and marks a spot you share', () => {
    for (const key of ['NSLocationWhenInUseUsageDescription', 'NSLocationAlwaysAndWhenInUseUsageDescription']) {
      expect(english[key]).toMatch(/while the app is open.*mark a spot you share/);
      expect(spanish[key]).toMatch(/mientras la app está abierta.*marcar un lugar que compartes/);
    }
  });

  it('ships the Spanish file in the app', () => {
    expect(pbx).toMatch(/knownRegions = \(\s*en,\s*es,\s*Base,\s*\);/);
    expect(pbx).toMatch(/\/\* es \*\/ = \{isa = PBXFileReference; lastKnownFileType = text\.plist\.strings; name = es; path = es\.lproj\/InfoPlist\.strings;/);
    const resources = pbx.slice(pbx.indexOf('/* Begin PBXResourcesBuildPhase section */'), pbx.indexOf('/* End PBXResourcesBuildPhase section */'));
    expect(resources).toContain('InfoPlist.strings in Resources');
  });
});
