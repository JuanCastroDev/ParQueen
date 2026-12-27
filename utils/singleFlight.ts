/**
 * Runs `task` only when no earlier run is still in progress. The guard is a ref,
 * not state: a second tap arrives before the first tap's state has rendered.
 */
export async function singleFlight(guard: { current: boolean }, task: () => Promise<unknown>): Promise<void> {
  if (guard.current) return;
  guard.current = true;
  try {
    await task();
  } finally {
    guard.current = false;
  }
}
