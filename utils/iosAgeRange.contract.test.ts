import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const KEY = 'com.apple.developer.declared-age-range';

/** Source wiring only. Compiling needs Xcode, and Apple's answer needs a real iPhone. */
describe('iOS Declared Age Range wiring', () => {
  const pbx = read('ios/App/App.xcodeproj/project.pbxproj');
  const plugin = read('ios/App/App/AgeRangePlugin.swift');

  it('compiles the plugin into the app and registers it under the name the web code asks for', () => {
    expect(pbx).toContain('AgeRangePlugin.swift in Sources */,');
    expect(pbx).toContain('path = AgeRangePlugin.swift;');
    expect(read('ios/App/App/ParQueenBridgeViewController.swift')).toContain('registerPluginInstance(AgeRangePlugin())');
    const jsName = /jsName = "(\w+)"/.exec(plugin)?.[1];
    expect(read('utils/ageRange.ts')).toContain(`registerPlugin<AgeRangePlugin>('${jsName}')`);
    for (const name of ['check', 'request']) {
      expect(plugin).toContain(`CAPPluginMethod(name: "${name}", returnType: CAPPluginReturnPromise)`);
      expect(plugin).toContain(`@objc func ${name}(_ call: CAPPluginCall)`);
    }
  });

  // California Civil Code 1798.501(e) restricts requests that no law requires. The app follows Apple's indication.
  it('asks with the one gate, 18, and only when Apple indicates that such requirements may apply', () => {
    const request = plugin.slice(plugin.indexOf('@objc func request('));
    const steps = ['guard #available(iOS 26.2, *) else', 'guard try await AgeRangeService.shared.isEligibleForAgeFeatures else {',
      'call.resolve(["notRequired": true])', 'return', 'requestAgeRange(ageGates: 18, in: viewController)'];
    let at = -1;
    for (const step of steps) {
      const next = request.indexOf(step, at + 1);
      expect(next, step).toBeGreaterThan(at);
      at = next;
    }
    // The check alone never asks for the range.
    expect(plugin.slice(0, plugin.indexOf('@objc func request('))).not.toContain('requestAgeRange(');
    expect(plugin.match(/#available\(iOS 26\.2, \*\)/g)).toHaveLength(2);
    expect(plugin.match(/#available/g)).toHaveLength(2);
    expect(plugin.match(/requestAgeRange\(/g)).toHaveLength(1);
    // These cases exist only since iOS 27 and do not compile with the Xcode 26 that GitHub uses.
    expect(plugin).not.toMatch(/invalidAccount|declinedOnboarding|\.network/);
  });

  it('answers every case, and neither logs, keeps nor explains the answer', () => {
    for (const piece of ['case .sharing(let range):', 'answer["lowerBound"] = lowerBound', 'answer["upperBound"] = upperBound',
      'case .declinedSharing:', 'call.resolve(["declined": true])', '@unknown default:', '} catch {']) expect(plugin).toContain(piece);
    expect(plugin).not.toMatch(/print\(|NSLog|os_log|Logger|UserDefaults|localizedDescription|ageRangeDeclaration|URLSession/);
  });

  it('still starts on iOS 15, where the framework does not exist', () => {
    const settings = [...pbx.matchAll(/CODE_SIGN_ENTITLEMENTS = App\/\w+\.entitlements;[\s\S]*?name = (\w+);/g)];
    expect(settings.map(match => match[1])).toEqual(['Debug', 'Release']);
    for (const [body, name] of settings) {
      expect(body, name).toMatch(/OTHER_LDFLAGS = \([^;]*"-weak_framework",\s+DeclaredAgeRange,\s+\);/);
      expect(body, name).toContain('IPHONEOS_DEPLOYMENT_TARGET = 15.0;');
    }
  });

  it.each(['App', 'AppDebug'])('has the permission in %s.entitlements', name => {
    expect(read(`ios/App/App/${name}.entitlements`)).toMatch(new RegExp(`<key>${KEY}</key>\\s*<true/>`));
  });

  it.each(['ios-signed-archive', 'ios-testflight-upload'])('%s allows the permission and stops a build without it', name => {
    const workflow = read(`.github/workflows/${name}.yml`);
    expect(/ {10}allowed = \{([^}]*)\}/.exec(workflow)?.[1]).toContain(`"${KEY}"`);
    expect(workflow).toMatch(new RegExp(`if entitlements\\.get\\("${KEY}"\\) is not True:\\s+print\\("Declared Age Range entitlement: FAIL"\\)\\s+sys\\.exit\\(1\\)`));
    // Once in the check itself and once in the list of checks the workflow looks for before it signs.
    expect(workflow.split('"Declared Age Range entitlement: TRUE"')).toHaveLength(3);
  });

  it('ios-signing-readiness looks for the permission in both files on every pull request', () => {
    const workflow = read('.github/workflows/ios-signing-readiness.yml');
    expect(workflow).toContain('for name in App AppDebug; do');
    expect(workflow).toContain(`!= *'<key>${KEY}</key><true/>'* ]]`);
  });
});
