#!/usr/bin/env node
// The launch configuration: every installed-client allowance off.
//
// firestore.rules is the only hand-written rules file. It carries the
// transition (STEP 1) values. This script derives the launch files from it, and
// scripts/release/launch-config.test.mjs fails when they are stale or when a
// new legacy switch is not accounted for here.
//
//   node scripts/release/launch-config.mjs           write the launch files
//   node scripts/release/launch-config.mjs --check   exit 1 if they are stale
//   node scripts/release/launch-config.mjs --config  write firebase.launch.json
//
// firebase.launch.json is written at deploy time and never committed: the deploy
// surface guard allows no second Firebase configuration in the repository.
//
// It only writes local files. It deploys nothing.

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Rules switches that are `true` during the transition and `false` at launch.
export const TRANSITION_SWITCHES = [
  'legacyPeerUserReadAllowed',
  'legacyClientReportCreateAllowed',
  'legacyClientChatCreateAllowed',
  'legacyClaimedPingListAllowed',
  'legacyOpenPingListAllowed',
];
// Already `false` in both configurations.
export const RETIRED_SWITCHES = ['legacyHoldClientWriteAllowed'];

// Cloud Functions parameter read by functions/clientStage.js (AI photo consent).
export const LAUNCH_FUNCTIONS_ENV = 'PARQUEEN_LEGACY_CLIENTS=off\n';

const HEADER = '// GENERATED from firestore.rules by scripts/release/launch-config.mjs. Do not edit.\n'
  + '// Launch configuration: every installed-client allowance is off.\n';
const SWITCH = /(function (legacy\w*)\(\) \{\s*return )(true|false)(;\s*\})/g;

export function launchRules(rules) {
  const source = rules.replace(/\r\n/g, '\n');
  const declared = [...source.matchAll(/function (legacy\w*)\s*\(/g)].map((match) => match[1]).sort();
  const known = [...TRANSITION_SWITCHES, ...RETIRED_SWITCHES].sort();
  const plain = [...source.matchAll(SWITCH)].map((match) => match[2]).sort();
  if (declared.join() !== known.join() || plain.join() !== known.join()) {
    throw new Error(`firestore.rules legacy switches do not match the launch list: ${declared.join(', ')}`);
  }
  return HEADER + source.replace(SWITCH, '$1false$4');
}

export function launchFirebaseJson(text) {
  const config = JSON.parse(text);
  config.firestore.rules = 'firestore.launch.rules';
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function launchFiles(read = (path) => readFileSync(resolve(ROOT, path), 'utf8')) {
  return {
    'firestore.launch.rules': launchRules(read('firestore.rules')),
    'docs/release/launch/functions.launch.env': LAUNCH_FUNCTIONS_ENV,
  };
}

export function staleLaunchFiles() {
  return Object.entries(launchFiles()).filter(([path, expected]) => {
    try {
      return readFileSync(resolve(ROOT, path), 'utf8').replace(/\r\n/g, '\n') !== expected;
    } catch {
      return true;
    }
  }).map(([path]) => path);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const stale = staleLaunchFiles();
    if (stale.length) {
      console.error(`Stale launch files: ${stale.join(', ')}. Run node scripts/release/launch-config.mjs.`);
      process.exit(1);
    }
    console.log('Launch files are current.');
  } else if (process.argv.includes('--config')) {
    writeFileSync(resolve(ROOT, 'firebase.launch.json'), launchFirebaseJson(readFileSync(resolve(ROOT, 'firebase.json'), 'utf8')));
    console.log('firebase.launch.json written. Do not commit it.');
  } else {
    for (const [path, text] of Object.entries(launchFiles())) writeFileSync(resolve(ROOT, path), text);
    console.log('Launch files written.');
  }
}
