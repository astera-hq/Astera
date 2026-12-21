'use client';

/**
 * Admin queue for invoice extension requests (#1942). Load an invoice to see whether an extension is
 * pending on it, then approve it. The contract has no reject entrypoint, so a request can only be
 * approved here; the owner can still cancel the invoice.
 */

import { useState } from 'react';
import toast from 'react-hot-toast';
import { buildApproveExtensionTx, getInvoice, submitTx } from '@/lib/contracts';
import { NETWORK } from '@/lib/stellar';
import { useStore } from '@/lib/store';

interface PendingExtension {
  invoiceId: number;
  currentDueDate: number;
  pendingDueDate: number;
}

/** Reads the extension fields from an invoice record, or null when none is pending. */
export function pendingExtensionOf(invoiceId: number, record: Record<string, unknown>): PendingExtension | null {
  const pending = record.pending_due_date;
  const current = record.due_date;
  if (typeof pending !== 'number' && typeof pending !== 'bigint') return null;
  if (typeof current !== 'number' && typeof current !== 'bigint') return null;
  return { invoiceId, currentDueDate: Number(current), pendingDueDate: Number(pending) };
}

export default function AdminExtensionsPage() {
  const { wallet } = useStore();
  const [idInput, setIdInput] = useState('');
  const [found, setFound] = useState<PendingExtension | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    const id = Number(idInput);
    if (!Number.isInteger(id) || id <= 0) {
      toast.error('Enter an invoice id.');
      return;
    }
    try {
      const invoice = (await getInvoice(id)) as unknown as Record<string, unknown>;
      const pending = pendingExtensionOf(id, invoice);
      setFound(pending);
      if (!pending) toast('No extension is pending on this invoice.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not load the invoice.');
    }
  }

  async function approve() {
    if (!wallet.address || !found) return;
    setBusy(true);
    try {
      const xdr = await buildApproveExtensionTx({ approver: wallet.address, invoiceId: found.invoiceId });
      const freighter = await import('@stellar/freighter-api');
      const { signedTxXdr, error } = await freighter.signTransaction(xdr, {
        networkPassphrase: NETWORK,
        address: wallet.address,
      });
      if (error) throw new Error(error.message || 'Signing rejected.');
      await submitTx(signedTxXdr);
      toast.success('Extension approved.');
      setFound(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not approve the extension.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 p-6">
      <h1 className="text-xl font-semibold">Invoice extension requests</h1>
      <div className="flex items-end gap-2">
        <label className="text-sm">
          Invoice id
          <input
            value={idInput}
            onChange={(e) => setIdInput(e.target.value)}
            inputMode="numeric"
            className="ml-2 rounded border border-brand-border bg-transparent px-2 py-1"
          />
        </label>
        <button type="button" onClick={() => void load()} className="rounded border px-3 py-1 text-sm">
          Load
        </button>
      </div>

      {found && (
        <div className="rounded-lg border border-brand-border p-4 space-y-2" data-testid="pending-extension-row">
          <p className="text-sm">Invoice {found.invoiceId}</p>
          <p className="text-xs text-brand-muted">
            Due {new Date(found.currentDueDate * 1000).toLocaleDateString()}, requested to{' '}
            {new Date(found.pendingDueDate * 1000).toLocaleDateString()}
          </p>
          <button
            type="button"
            onClick={() => void approve()}
            disabled={busy || !wallet.address}
            className="rounded bg-brand-primary px-3 py-1 text-sm disabled:opacity-50"
          >
            Approve
          </button>
        </div>
      )}
    </div>
  );
}
