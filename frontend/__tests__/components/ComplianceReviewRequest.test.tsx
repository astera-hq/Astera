import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import ComplianceReviewRequest from '@/components/ComplianceReviewRequest';

const baseProps = {
  reason: '',
  onReasonChange: jest.fn(),
  onSubmit: jest.fn((e: React.FormEvent) => e.preventDefault()),
  disabled: false,
};

describe('ComplianceReviewRequest (#1946)', () => {
  it('offers a review request to a flagged account', () => {
    render(<ComplianceReviewRequest {...baseProps} status="Flagged" />);
    expect(screen.getByRole('heading', { name: 'Compliance review' })).toBeInTheDocument();
    expect(screen.getByLabelText('Reason for review')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request compliance review' })).toBeEnabled();
  });

  it('submits the form through onSubmit', () => {
    const onSubmit = jest.fn((e: React.FormEvent) => e.preventDefault());
    render(<ComplianceReviewRequest {...baseProps} status="Flagged" onSubmit={onSubmit} />);
    fireEvent.submit(screen.getByRole('button', { name: 'Request compliance review' }).closest('form')!);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('is hidden for accounts that are not flagged', () => {
    const { container, rerender } = render(
      <ComplianceReviewRequest {...baseProps} status="Cleared" />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(<ComplianceReviewRequest {...baseProps} status={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('disables the request button while a transaction is pending', () => {
    render(<ComplianceReviewRequest {...baseProps} status="Flagged" disabled={true} />);
    expect(screen.getByRole('button', { name: 'Request compliance review' })).toBeDisabled();
  });
});
