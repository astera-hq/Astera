import { useEffect, useState } from 'react';
import { isProtocolPaused } from '@/lib/sdk';

/**
 * The protocol pause flag. Returns `null` while loading or when the check
 * fails, so callers can tell "unknown" apart from "not paused".
 */
export function useProtocolPaused(): boolean | null {
  const [paused, setPaused] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    isProtocolPaused()
      .then((value) => {
        if (!cancelled) setPaused(value);
      })
      .catch(() => {
        if (!cancelled) setPaused(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return paused;
}
