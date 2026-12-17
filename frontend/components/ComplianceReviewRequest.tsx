import type { FormEvent } from 'react';
import type { ComplianceStatusUi } from '@/lib/sdk';

interface ComplianceReviewRequestProps {
  status: ComplianceStatusUi | null | undefined;
  reason: string;
  onReasonChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  disabled: boolean;
}

/**
 * Offers a compliance review request to an SME whose account is flagged.
 * Renders nothing for any other status.
 */
export default function ComplianceReviewRequest({
  status,
  reason,
  onReasonChange,
  onSubmit,
  disabled,
}: ComplianceReviewRequestProps) {
  if (status !== 'Flagged') return null;

  return (
    <section
      aria-labelledby="compliance-review-heading"
      className="space-y-3 p-6 bg-brand-card border border-brand-border rounded-2xl"
    >
      <h2 id="compliance-review-heading" className="text-xl font-bold">
        Compliance review
      </h2>
      <p className="text-sm text-brand-muted">
        Your account is flagged. Request a compliance review and explain why it should be cleared.
      </p>
      <form onSubmit={onSubmit} className="space-y-3">
        <label htmlFor="compliance-review-reason" className="block text-sm text-brand-muted">
          Reason for review
        </label>
        <textarea
          id="compliance-review-reason"
          value={reason}
          onChange={(e) => onReasonChange(e.target.value)}
          rows={3}
          className="w-full bg-brand-dark border border-brand-border rounded-xl px-4 py-2.5 text-white focus:outline-none focus:border-brand-gold text-sm"
        />
        <button
          type="submit"
          disabled={disabled}
          className="px-5 py-2.5 bg-brand-gold text-brand-dark rounded-xl text-sm font-semibold hover:bg-brand-amber transition-colors disabled:opacity-50"
        >
          Request compliance review
        </button>
      </form>
    </section>
  );
}
