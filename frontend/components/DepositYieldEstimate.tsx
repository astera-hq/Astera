'use client';

/**
 * Projected yield for the amount being deposited (#1943). Asks the pool's
 * `estimate_deposit_yield` as the amount changes, so the number always reflects the rate model.
 * It is labelled as an estimate: it is not a guaranteed return.
 */

import { useEffect, useState } from 'react';
import { estimateDepositYield } from '@/lib/contracts';

/** The projection horizon shown to the depositor: 30 days. */
export const YIELD_HORIZON_SECS = 30 * 24 * 60 * 60;

interface Props {
  source: string;
  token: string;
  /** Deposit amount in stroops (7 decimals). */
  stroops: bigint;
}

/** Stroops to a plain decimal string with two places. */
export function formatStroopsAmount(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const cents = (stroops % 10_000_000n) / 100_000n;
  return `${whole.toString()}.${cents.toString().padStart(2, '0')}`;
}

export default function DepositYieldEstimate({ source, token, stroops }: Props) {
  const [yieldStroops, setYieldStroops] = useState<bigint | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (stroops <= 0n) {
      setYieldStroops(null);
      setError(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      estimateDepositYield({ source, token, amount: stroops, horizonSecs: YIELD_HORIZON_SECS })
        .then((value) => {
          if (cancelled) return;
          setYieldStroops(value);
          setError(null);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setYieldStroops(null);
          setError(err instanceof Error ? err.message : 'Could not estimate the yield.');
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [source, token, stroops]);

  if (stroops <= 0n) return null;
  if (error) {
    return <p className="mt-1 text-xs text-brand-muted">Yield estimate unavailable right now.</p>;
  }
  if (yieldStroops === null) {
    return <p className="mt-1 text-xs text-brand-muted">Estimating yield…</p>;
  }
  return (
    <p className="mt-1 text-xs text-brand-muted" data-testid="deposit-yield-estimate">
      Estimated yield over 30 days: about {formatStroopsAmount(yieldStroops)} USDC. This is an estimate, not a guaranteed return.
    </p>
  );
}
