/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react';
import NewInvoicePage from '../page';
import { hashInvoiceTerms } from '@/lib/invoiceDocumentHash';

const mockCreateInvoice = jest.fn().mockResolvedValue('tx-hash');
const FIXED_HASH = 'a'.repeat(64);

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock('@/lib/store', () => ({
  useStore: () => ({
    wallet: {
      connected: true,
      address: 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFXYCZTM6WPIXY6OROLET',
    },
  }),
}));

jest.mock('@/lib/sdk', () => ({
  getMaxInvoiceAmount: jest.fn().mockResolvedValue(1000000),
  getInvoiceClient: () => ({ createInvoice: mockCreateInvoice }),
  sdkSigner: jest.fn().mockResolvedValue({ sign: jest.fn() }),
}));

jest.mock('@/lib/invoiceDocumentHash', () => ({
  hashInvoiceTerms: jest.fn().mockResolvedValue('a'.repeat(64)),
}));

jest.mock('@/lib/stellar', () => ({
  toStroops: jest.fn((v: number) => BigInt(Math.round(v * 10_000_000))),
  nativeToScVal: jest.fn(),
  Address: jest.fn().mockImplementation(() => ({ toScVal: jest.fn() })),
  xdr: { ScVal: { scvVoid: jest.fn() } },
  INVOICE_CONTRACT_ID: 'CTEST',
}));

jest.mock('@/lib/simulateFee', () => ({
  simulateContractCall: jest.fn(),
}));

jest.mock('@/hooks/useTransactionSimulation', () => ({
  useTransactionSimulation: jest.fn(() => ({ status: 'idle', fee: null, error: null })),
}));

jest.mock('@/components/EstimatedFee', () => {
  return function MockEstimatedFee() {
    return <div data-testid="estimated-fee" />;
  };
});

jest.mock('@/components/GlossaryTerm', () => {
  return function MockGlossaryTerm({ children }: { children?: React.ReactNode }) {
    return <span>{children}</span>;
  };
});

jest.mock('@/lib/invoiceTemplates', () => ({
  getInvoiceTemplate: jest.fn(),
  upsertInvoiceTemplate: jest.fn(),
}));

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
}));

describe('NewInvoicePage submit payload (#1951)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sends the document hash and metadata URI, not the placeholder hash', async () => {
    const { container } = render(<NewInvoicePage />);

    const dueDate = new Date(Date.now() + 30 * 86_400_000).toISOString().split('T')[0]!;
    fireEvent.change(container.querySelector('[name="debtor"]')!, { target: { value: 'ACME Corp' } });
    fireEvent.change(container.querySelector('[name="amount"]')!, { target: { value: '500' } });
    fireEvent.change(container.querySelector('[name="dueDate"]')!, { target: { value: dueDate } });
    fireEvent.change(container.querySelector('[name="description"]')!, {
      target: { value: 'Goods delivery' },
    });
    fireEvent.change(container.querySelector('[name="metadataUri"]')!, {
      target: { value: 'ipfs://bafybeigdyrzt' },
    });

    fireEvent.submit(container.querySelector('form')!);

    await waitFor(() => expect(mockCreateInvoice).toHaveBeenCalledTimes(1));

    expect(hashInvoiceTerms).toHaveBeenCalledWith(
      expect.objectContaining({
        debtor: 'ACME Corp',
        description: 'Goods delivery',
        metadataUri: 'ipfs://bafybeigdyrzt',
      }),
    );

    const payload = mockCreateInvoice.mock.calls[0]![0];
    expect(payload.documentHash).toBe(FIXED_HASH);
    expect(payload.documentHash).not.toBe('frontend-placeholder-hash');
    expect(payload.metadataUri).toBe('ipfs://bafybeigdyrzt');
    expect(payload.verificationHash).toBeUndefined();
    expect(payload.owner).toBe('GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFXYCZTM6WPIXY6OROLET');
  });

  it('omits the metadata URI when the field is left blank but still sends the hash', async () => {
    const { container } = render(<NewInvoicePage />);

    const dueDate = new Date(Date.now() + 30 * 86_400_000).toISOString().split('T')[0]!;
    fireEvent.change(container.querySelector('[name="debtor"]')!, { target: { value: 'ACME Corp' } });
    fireEvent.change(container.querySelector('[name="amount"]')!, { target: { value: '500' } });
    fireEvent.change(container.querySelector('[name="dueDate"]')!, { target: { value: dueDate } });
    fireEvent.change(container.querySelector('[name="description"]')!, {
      target: { value: 'Goods delivery' },
    });

    fireEvent.submit(container.querySelector('form')!);

    await waitFor(() => expect(mockCreateInvoice).toHaveBeenCalledTimes(1));
    const payload = mockCreateInvoice.mock.calls[0]![0];
    expect(payload.metadataUri).toBeUndefined();
    expect(payload.documentHash).toBe(FIXED_HASH);
  });
});
