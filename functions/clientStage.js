'use strict';

// Are installed clients from before this release still served? Unset or "on" is
// the transition; the launch configuration sets PARQUEEN_LEGACY_CLIENTS=off
// (docs/release/launch/functions.launch.env). Any other value counts as off.
// This is the server's own setting: nothing a client sends can change it.
function legacyClientsSupported(env = process.env) {
  const value = env.PARQUEEN_LEGACY_CLIENTS;
  return value === undefined || value === '' || value === 'on';
}

module.exports = { legacyClientsSupported };
