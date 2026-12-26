export const PRODUCTION_REQUIRED_CLIENT_VARS = ['VITE_MAPBOX_TOKEN'] as const;
export const ANDROID_BUILD_MARKER = 'PARQUEEN_ANDROID_BUILD';

export const VITE_ENV_DIR_OVERRIDE = 'PARQUEEN_VITE_ENV_DIR';
export const CONFIG_CONTRACT_TEST_MARKER = 'PARQUEEN_CONFIG_CONTRACT_TEST';

export type ProductionBuildEnv = Record<string, string | undefined>;

export type ProductionBuildConfigResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly missing: readonly string[] };

const isBlank = (value: string | undefined): boolean => !value?.trim();

export function missingProductionBuildConfig(env: ProductionBuildEnv): string[] {
  const required = env[ANDROID_BUILD_MARKER]?.trim() === '1'
    ? [...PRODUCTION_REQUIRED_CLIENT_VARS, 'VITE_MAPBOX_ANDROID_TOKEN']
    : PRODUCTION_REQUIRED_CLIENT_VARS;
  return required.filter((name) => isBlank(env[name]));
}

export function validateProductionBuildConfig(env: ProductionBuildEnv): ProductionBuildConfigResult {
  const missing = missingProductionBuildConfig(env);
  return missing.length === 0 ? { ok: true } : { ok: false, missing };
}

export function assertProductionBuildConfig(env: ProductionBuildEnv): void {
  const missing = missingProductionBuildConfig(env);
  if (missing.length === 0) return;
  throw new Error(`[configuration] Production build requires ${missing.join(', ')}.`);
}

/**
 * Fail-closed trigger is Vite's `command`, not `mode`.
 * `vite build --mode staging` is still a distributable build.
 * `vite` / `command === 'serve'` is the dev server and is not blocked here.
 */
export function assertPostHogReleaseDisabled(env: ProductionBuildEnv): void {
  const enabled = env.VITE_POSTHOG_ENABLED?.trim();
  const token = env.VITE_POSTHOG_PROJECT_TOKEN?.trim();
  // Until a separately approved rollout, all distributable builds must be OFF.
  // Reject even a token alongside an explicit false flag.
  if ((enabled !== undefined && enabled !== '' && enabled !== 'false') || !!token) {
    throw new Error('[configuration] PostHog release must remain OFF: unset VITE_POSTHOG_PROJECT_TOKEN and set VITE_POSTHOG_ENABLED=false (or leave unset).');
  }
}

/**
 * Development and QA switches must never reach a distributable bundle. Code that
 * passes `import.meta.env` around makes Vite inline every VITE_ value, so even a
 * switch that is ignored in production would ship inside it.
 */
export function assertNoTestSwitches(env: ProductionBuildEnv): void {
  const set = [
    env.VITE_QA_AUTH?.trim() === 'true' && 'VITE_QA_AUTH',
    !isBlank(env.VITE_APPCHECK_DEBUG_TOKEN) && 'VITE_APPCHECK_DEBUG_TOKEN',
    env.VITE_PARQUEEN_DEMO_FIREBASE?.trim() === 'local' && 'VITE_PARQUEEN_DEMO_FIREBASE',
  ].filter(Boolean);
  if (set.length === 0) return;
  throw new Error(`[configuration] Unset ${set.join(', ')} before a production build.`);
}

export function applyProductionBuildConfigGuard(command: string, env: ProductionBuildEnv): void {
  if (command !== 'build') return;
  assertProductionBuildConfig(env);
  assertPostHogReleaseDisabled(env);
  assertNoTestSwitches(env);
}

export function resolveViteEnvDir(
  env: ProductionBuildEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const contractTestActive = env[CONFIG_CONTRACT_TEST_MARKER]?.trim() === '1';
  const override = env[VITE_ENV_DIR_OVERRIDE]?.trim();
  if (contractTestActive && override) return override;
  return cwd;
}
