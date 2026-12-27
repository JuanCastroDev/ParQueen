import { useEffect, useState } from 'react';

/** Keeps relative times ("in 25 min") current while a sheet is open. */
export function useMinuteTick(everyMs = 15_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}
