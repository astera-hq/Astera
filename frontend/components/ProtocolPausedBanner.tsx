/**
 * Shown on investor and SME pages while the protocol is paused. Deposits,
 * funding and withdrawals are blocked by the contract; repayment is exempt
 * under the pause policy (#779), so the banner says so.
 */
export default function ProtocolPausedBanner({ paused }: { paused: boolean | null }) {
  if (paused !== true) return null;

  return (
    <div
      role="status"
      data-testid="protocol-pause-banner"
      className="mb-6 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200"
    >
      <p className="font-semibold">The protocol is paused.</p>
      <p>
        Deposits, funding and withdrawals are unavailable until it is unpaused. Repayments remain
        enabled.
      </p>
    </div>
  );
}
