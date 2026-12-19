'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import toast from 'react-hot-toast';
import { useStore } from '@/lib/store';
import { getPoolClient, sdkSigner } from '@/lib/sdk';
import { useCoFundingRounds } from '@/lib/cache';
import { formatUSDC, formatDate } from '@/lib/stellar';
import type { CoFundingRound } from '@/lib/types';
import ConfirmActionModal from '@/components/ConfirmActionModal';

const STATUS_STYLES: Record<CoFundingRound['status'], string> = {
  Open: 'bg-blue-500/20 text-blue-400 border-blue-500/30',
  Filled: 'bg-green-500/20 text-green-400 border-green-500/30',
  Cancelled: 'bg-brand-dark text-brand-muted border-brand-border',
  Expired: 'bg-amber-500/20 text-amber-400 border-amber-500/30',
};

export default function AdminCoFundingPage() {
  const t = useTranslations('Admin.coFunding');
  const { wallet } = useStore();
  const [txLoading, setTxLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState<number | null>(null);
  const [modalState, setModalState] = useState<{
    isOpen: boolean;
    round: CoFundingRound | null;
    action: 'finalize' | 'refund' | null;
  }>({
    isOpen: false,
    round: null,
    action: null,
  });

  const { data: allRounds = [], isLoading } = useCoFundingRounds();

  const finalizableRounds = allRounds.filter(
    (round) => round.status === 'Filled' || round.status === 'Expired',
  );

  async function withSigner() {
    if (!wallet.address) throw new Error('Connect a wallet first.');
    return sdkSigner(wallet.address);
  }

  async function handleFinalize(round: CoFundingRound) {
    if (!wallet.address) {
      toast.error(t('connectWallet'));
      return;
    }

    setActionLoading(round.invoiceId);
    try {
      await getPoolClient().finalizeCoFunding({
        signer: await withSigner(),
        invoiceId: round.invoiceId,
      });
      toast.success(t('finalizeSuccess', { id: round.invoiceId }));
      setModalState({ isOpen: false, round: null, action: null });
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : t('txFailed'));
      console.error(e);
    } finally {
      setActionLoading(null);
    }
  }

  function openModal(round: CoFundingRound, action: 'finalize' | 'refund') {
    setModalState({
      isOpen: true,
      round,
      action,
    });
  }

  function closeModal() {
    setModalState({ isOpen: false, round: null, action: null });
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-3xl font-bold mb-2">{t('title')}</h1>
        <p className="text-brand-muted text-sm">{t('description')}</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-brand-card border border-brand-border rounded-xl p-4">
          <div className="text-2xl font-bold text-brand-gold">{finalizableRounds.length}</div>
          <div className="text-sm text-brand-muted">{t('pendingFinalization')}</div>
        </div>
        <div className="bg-brand-card border border-brand-border rounded-xl p-4">
          <div className="text-2xl font-bold text-green-400">
            {finalizableRounds.filter((r) => r.status === 'Filled').length}
          </div>
          <div className="text-sm text-brand-muted">{t('filledRounds')}</div>
        </div>
        <div className="bg-brand-card border border-brand-border rounded-xl p-4">
          <div className="text-2xl font-bold text-amber-400">
            {finalizableRounds.filter((r) => r.status === 'Expired').length}
          </div>
          <div className="text-sm text-brand-muted">{t('expiredRounds')}</div>
        </div>
      </div>

      <div className="bg-brand-card border border-brand-border rounded-2xl overflow-hidden shadow-sm">
        <div className="px-6 py-4 bg-brand-dark/30 border-b border-brand-border">
          <h2 className="text-sm font-bold uppercase tracking-widest text-brand-muted">
            {t('rounds')}
          </h2>
        </div>

        {isLoading ? (
          <div className="p-6 text-center text-brand-muted">{t('loading')}</div>
        ) : finalizableRounds.length === 0 ? (
          <div className="p-6 text-center text-brand-muted">{t('noRounds')}</div>
        ) : (
          <div className="divide-y divide-brand-border">
            {finalizableRounds.map((round) => (
              <div key={`${round.invoiceId}`} className="p-6 hover:bg-brand-dark/30 transition-colors">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-3 mb-2">
                      <span
                        className={`px-2 py-0.5 text-[10px] font-bold rounded border ${STATUS_STYLES[round.status]}`}
                      >
                        {round.status}
                      </span>
                      <span className="text-xs text-brand-muted">Invoice #{round.invoiceId}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-4 text-sm">
                      <div>
                        <div className="text-brand-muted text-xs mb-1">{t('targetPrincipal')}</div>
                        <div className="font-semibold">{formatUSDC(round.target_principal)}</div>
                      </div>
                      <div>
                        <div className="text-brand-muted text-xs mb-1">{t('committedAmount')}</div>
                        <div className="font-semibold">{formatUSDC(round.committed_amount)}</div>
                      </div>
                      <div>
                        <div className="text-brand-muted text-xs mb-1">{t('deadline')}</div>
                        <div className="font-semibold">{formatDate(Number(round.funding_deadline))}</div>
                      </div>
                      <div>
                        <div className="text-brand-muted text-xs mb-1">{t('participants')}</div>
                        <div className="font-semibold">{round.participant_count || 0}</div>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 min-w-fit">
                    {round.status === 'Filled' && (
                      <button
                        onClick={() => openModal(round, 'finalize')}
                        disabled={actionLoading === round.invoiceId}
                        className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white text-sm font-semibold rounded transition-colors disabled:opacity-50"
                      >
                        {actionLoading === round.invoiceId ? t('processing') : t('finalize')}
                      </button>
                    )}

                    {round.status === 'Expired' && (
                      <button
                        onClick={() => openModal(round, 'refund')}
                        disabled={actionLoading === round.invoiceId}
                        className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold rounded transition-colors disabled:opacity-50"
                      >
                        {actionLoading === round.invoiceId ? t('processing') : t('refund')}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {modalState.isOpen && modalState.round && (
        <ConfirmActionModal
          isOpen={modalState.isOpen}
          onClose={closeModal}
          onConfirm={() => {
            if (modalState.action === 'finalize') {
              handleFinalize(modalState.round!);
            }
          }}
          title={
            modalState.action === 'finalize'
              ? t('confirmFinalizeTitle')
              : t('confirmRefundTitle')
          }
          description={
            modalState.action === 'finalize'
              ? t('confirmFinalizeDesc', {
                  id: modalState.round.invoiceId,
                  amount: formatUSDC(modalState.round.committed_amount),
                })
              : t('confirmRefundDesc', {
                  id: modalState.round.invoiceId,
                  amount: formatUSDC(modalState.round.committed_amount),
                })
          }
          isLoading={actionLoading === modalState.round.invoiceId}
        />
      )}
    </div>
  );
}
