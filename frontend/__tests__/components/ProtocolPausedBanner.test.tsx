import React from 'react';
import { render, screen } from '@testing-library/react';
import ProtocolPausedBanner from '@/components/ProtocolPausedBanner';

describe('ProtocolPausedBanner (#1950)', () => {
  it('shows the pause notice and keeps repayments enabled when the protocol is paused', () => {
    render(<ProtocolPausedBanner paused={true} />);

    const banner = screen.getByTestId('protocol-pause-banner');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent('The protocol is paused.');
    expect(banner).toHaveTextContent('Repayments remain enabled.');
  });

  it('renders nothing when the protocol is not paused', () => {
    render(<ProtocolPausedBanner paused={false} />);
    expect(screen.queryByTestId('protocol-pause-banner')).not.toBeInTheDocument();
  });

  it('renders nothing while the pause state is unknown', () => {
    render(<ProtocolPausedBanner paused={null} />);
    expect(screen.queryByTestId('protocol-pause-banner')).not.toBeInTheDocument();
  });
});
