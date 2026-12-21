'use client';

/**
 * Oracle operator dashboard (#1941): register with a stake, look up a verification round and vote on it,
 * see stake and slashing counts, and deregister. The registry has no list of open rounds, so a round is
 * looked up by invoice id.
 */

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import {
  buildDeregisterOracleTx,
  buildRegisterOracleTx,
  buildSubmitVoteTx,
  readOracleInfo,
  readVerificationRound,
  submitTx,
} from '@/lib/contracts';
import { NETWORK } from '@/lib/stellar';
import { useStore } from '@/lib/store';

const HASH = /^[0-9a-f]{64}$/;

/** Stake given as a decimal amount of the token, converted to stroops. */
export function stakeToStroops(amount: string): bigint | null {
  if (!/^\d+(\.\d{1,7})?$/.test(amount.trim())) return null;
  const [whole, frac = ''] = amount.trim().split('.');
  return BigInt(whole!) * 10_000_000n + BigInt((frac + '0000000').slice(0, 7));
}

async function signAndSubmit(xdr: string, address: string): Promise<void> {
  const freighter = await import('@stellar/freighter-api');
  const { signedTxXdr, error } = await freighter.signTransaction(xdr, { networkPassphrase: NETWORK, address });
  if (error) throw new Error(error.message || 'Signing rejected.');
  await submitTx(signedTxXdr);
}

export default function OracleOperatorPage() {
  const { wallet } = useStore();
  const operator = wallet.address ?? '';
  const [info, setInfo] = useState<Record<string, unknown> | null>(null);
  const [stakeInput, setStakeInput] = useState('');
  const [invoiceInput, setInvoiceInput] = useState('');
  const [round, setRound] = useState<Record<string, unknown> | null>(null);
  const [evidence, setEvidence] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!operator) return;
    readOracleInfo({ source: operator, operator })
      .then(setInfo)
      .catch(() => setInfo(null));
  }, [operator]);

  async function register() {
    const stake = stakeToStroops(stakeInput);
    if (!operator || stake === null || stake <= 0n) {
      toast.error('Enter a stake amount.');
      return;
    }
    setBusy(true);
    try {
      await signAndSubmit(await buildRegisterOracleTx({ operator, stake }), operator);
      toast.success('Registered as an oracle.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not register.');
    } finally {
      setBusy(false);
    }
  }

  async function deregister() {
    if (!operator || !window.confirm('Request deregistration? The registry releases your stake only after its cooldown.')) return;
    setBusy(true);
    try {
      await signAndSubmit(await buildDeregisterOracleTx({ operator }), operator);
      toast.success('Deregistration requested.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not deregister.');
    } finally {
      setBusy(false);
    }
  }

  async function lookUpRound() {
    const invoiceId = Number(invoiceInput);
    if (!Number.isInteger(invoiceId) || invoiceId <= 0 || !operator) {
      toast.error('Enter an invoice id.');
      return;
    }
    try {
      const found = await readVerificationRound({ source: operator, invoiceId });
      setRound(found);
      if (!found) toast('No verification round for that invoice.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not load the round.');
    }
  }

  async function vote(approved: boolean) {
    const invoiceId = Number(invoiceInput);
    if (!HASH.test(evidence.trim())) {
      toast.error('Evidence hash must be 64 lowercase hex characters.');
      return;
    }
    setBusy(true);
    try {
      const xdr = await buildSubmitVoteTx({
        oracle: operator,
        invoiceId,
        approved,
        evidenceHash: evidence.trim(),
      });
      await signAndSubmit(xdr, operator);
      toast.success(approved ? 'Approve vote submitted.' : 'Reject vote submitted.');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not submit the vote.');
    } finally {
      setBusy(false);
    }
  }

  if (!operator) {
    return <p className="p-6 text-sm">Connect a wallet to use the oracle dashboard.</p>;
  }

  return (
    <div className="space-y-6 p-6">
      <h1 className="text-xl font-semibold">Oracle operator</h1>

      <section className="space-y-2" aria-label="Registration">
        <h2 className="text-sm font-semibold">Registration and stake</h2>
        {info ? (
          <dl className="grid grid-cols-2 gap-x-4 text-xs">
            <dt className="text-brand-muted">Active</dt>
            <dd>{String(info.is_active)}</dd>
            <dt className="text-brand-muted">Stake (stroops)</dt>
            <dd>{String(info.stake_amount)}</dd>
            <dt className="text-brand-muted">Verifications</dt>
            <dd>{String(info.total_verifications)}</dd>
            <dt className="text-brand-muted">Slashes</dt>
            <dd>{String(info.total_slashes)}</dd>
            <dt className="text-brand-muted">Deregistration requested</dt>
            <dd>{info.deregister_requested_at ? 'Yes' : 'No'}</dd>
          </dl>
        ) : (
          <div className="flex items-end gap-2">
            <label className="text-xs text-brand-muted">
              Stake
              <input
                value={stakeInput}
                onChange={(e) => setStakeInput(e.target.value)}
                className="ml-2 rounded border border-brand-border bg-transparent px-2 py-1"
              />
            </label>
            <button type="button" onClick={() => void register()} disabled={busy} className="rounded bg-brand-primary px-3 py-1 text-sm">
              Register
            </button>
          </div>
        )}
        {info && (
          <button type="button" onClick={() => void deregister()} disabled={busy} className="rounded border border-red-400 px-3 py-1 text-sm text-red-400">
            Deregister
          </button>
        )}
      </section>

      <section className="space-y-2" aria-label="Verification rounds">
        <h2 className="text-sm font-semibold">Verification round</h2>
        <div className="flex items-end gap-2">
          <label className="text-xs text-brand-muted">
            Invoice id
            <input
              value={invoiceInput}
              onChange={(e) => setInvoiceInput(e.target.value)}
              inputMode="numeric"
              className="ml-2 rounded border border-brand-border bg-transparent px-2 py-1"
            />
          </label>
          <button type="button" onClick={() => void lookUpRound()} className="rounded border px-3 py-1 text-sm">
            Look up
          </button>
        </div>
        {round && (
          <div className="space-y-2">
            <p className="text-xs text-brand-muted">
              Status {String(round.status)}, required votes {String(round.required_votes)}
            </p>
            <label className="block text-xs text-brand-muted">
              Evidence hash
              <input
                value={evidence}
                onChange={(e) => setEvidence(e.target.value)}
                className="mt-1 w-full rounded border border-brand-border bg-transparent px-2 py-1 font-mono text-xs"
              />
            </label>
            <div className="flex gap-2">
              <button type="button" onClick={() => void vote(true)} disabled={busy} className="rounded bg-brand-primary px-3 py-1 text-sm">
                Approve
              </button>
              <button type="button" onClick={() => void vote(false)} disabled={busy} className="rounded border border-red-400 px-3 py-1 text-sm text-red-400">
                Reject
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
