import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  launchRules, launchFiles, launchFirebaseJson, staleLaunchFiles, TRANSITION_SWITCHES, RETIRED_SWITCHES,
} from './launch-config.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const value = (rules, name) => new RegExp(`function ${name}\\(\\) \\{\\s*return (true|false);`).exec(rules)?.[1];

describe('launch configuration', () => {
  it('is current: regenerate with node scripts/release/launch-config.mjs', () => {
    expect(staleLaunchFiles()).toEqual([]);
  });

  it('keeps firestore.rules as the transition configuration', () => {
    const rules = read('firestore.rules');
    for (const name of TRANSITION_SWITCHES) expect(value(rules, name), name).toBe('true');
    for (const name of RETIRED_SWITCHES) expect(value(rules, name), name).toBe('false');
  });

  it('switches every legacy allowance off and changes nothing else', () => {
    const transition = read('firestore.rules');
    const launch = read('firestore.launch.rules');
    for (const name of [...TRANSITION_SWITCHES, ...RETIRED_SWITCHES]) expect(value(launch, name), name).toBe('false');
    const changed = launch.split('\n').slice(2).filter((line, i) => line !== transition.split('\n')[i]);
    expect(changed.map((line) => line.trim())).toEqual(TRANSITION_SWITCHES.map(() => 'return false;'));
  });

  it('refuses a legacy switch it does not know, so a new one cannot ship switched on', () => {
    const rules = read('firestore.rules');
    expect(() => launchRules(`${rules}\n function legacyNewAllowed() { return true; }`)).toThrow('legacyNewAllowed');
    expect(() => launchRules(rules.replace('function legacyOpenPingListAllowed() {', 'function legacyOpenPingListAllowed() { let x = 1;')))
      .toThrow('do not match');
  });

  it('differs from firebase.json only in the rules file, and requires scan consent', () => {
    const files = launchFiles();
    const launch = JSON.parse(launchFirebaseJson(read('firebase.json')));
    const base = JSON.parse(read('firebase.json'));
    expect({ ...launch, firestore: { ...launch.firestore, rules: 'firestore.rules' } }).toEqual(base);
    expect(launch.firestore.rules).toBe('firestore.launch.rules');
    expect(files['docs/release/launch/functions.launch.env']).toBe('PARQUEEN_LEGACY_CLIENTS=off\n');
    expect(Object.keys(files)).not.toContain('firebase.launch.json');
  });
});
