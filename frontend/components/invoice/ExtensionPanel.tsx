'use client';

/**
 * Owner actions for an invoice: request a due-date extension, or cancel it (#1942). Each action
 * builds the transaction, asks Freighter to sign it, then submits it. Nothing is signed here.
 */

import { useState } from 'react';
import toast from 'react-hot-toast';
import { buildCancelInvoiceTx, buildRequestExtensionTx, submitTx } from '@/lib/contracts';
import { NETWORK } from '@/lib/stellar';

interface Props {
  invoiceId: number;
  owner: string;
  status: string;
  /** Current due date, unix seconds. */
  dueDate: number;
  /** A requested-but-unapproved due date, unix seconds, if any. */
  pendingDueDate: number | null;
}

async function signAndSubmit(xdr: string, address: string): Promise<void> {
  const freighter = await import('@stellar/freighter-api');
  const { signedTxXdr, error } = await freighter.signTransaction(xdr, { networkPassphrase: NETWORK, address });
  if (error) throw new Error(error.message || 'Signing rejected.');
  await submitTx(signedTxXdr);
}

/** The extension request needs a date strictly after the current due date. */
export function isValidNewDueDate(newDueDate: number, currentDueDate: number, nowSecs: number): boolean {
  return Number.isFinite(newDueDate) && newDueDate > currentDueDate && newDueDate > nowSecs;
}

export default function ExtensionPanel({ invoiceId, owner, status, dueDate, pendingDueDate }: Props) {
  const [dateInput, setDateInput] = useState('');
  const [busy, setBusy] = useState(false);

  const canAct = status === 'Funded';
  const canCancel = status === 'Pending';

  async function requestExtension() {
    const newDueDate = Math.floor(new Date(dateInput).getTime() / 1000);
    if (!isValidNewDueDate(newDueDate, dueDate, Math.floor(Date.now() / 1000))) {
      toast.error('Choose a date after the current due date.');
      return;
    }
    setBusy(true);
    try {
      const xdr = await buildRequestExtensionTx({ owner, invoiceId, newDueDate });
      await signAndSubmit(xdr, owner);
      toast.success('Extension requested. An admin will review it.');
      setDateInput('');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not request the extension.');
    } finally {
      setBusy(false);
    }
  }

  async function cancelInvoice() {
    if (!window.confirm('Cancel this invoice? This cannot be undone.')) return;
    setBusy(true);
    try {
      const xdr = await buildCancelInvoiceTx({ caller: owner, invoiceId });
      await signAndSubmit(xdr, owner);
      toast.success('Invoice cancelled.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not cancel the invoice.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-lg border border-brand-border p-4 space-y-3" aria-label="Invoice actions">
      <h3 className="text-sm font-semibold">Due date and cancellation</h3>

      {pendingDueDate !== null && (
        <p className="text-xs text-brand-muted" data-testid="pending-extension">
          Extension requested to {new Date(pendingDueDate * 1000).toLocaleDateString()}, awaiting admin approval.
        </p>
      )}

      {canAct && pendingDueDate === null && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-brand-muted">
            New due date
            <input
              type="date"
              value={dateInput}
              onChange={(e) => setDateInput(e.target.value)}
              className="ml-2 rounded border border-brand-border bg-transparent px-2 py-1"
            />
          </label>
          <button
            type="button"
            onClick={() => void requestExtension()}
            disabled={busy || !dateInput}
            className="rounded bg-brand-primary px-3 py-1 text-sm disabled:opacity-50"
          >
            Request extension
          </button>
        </div>
      )}

      {canCancel && (
        <button
          type="button"
          onClick={() => void cancelInvoice()}
          disabled={busy}
          className="rounded border border-red-400 px-3 py-1 text-sm text-red-400 disabled:opacity-50"
        >
          Cancel invoice
        </button>
      )}

      {!canAct && !canCancel && <p className="text-xs text-brand-muted">No actions are available in this status.</p>}
    </section>
  );
}
