'use client';

import { useEffect, useState, useCallback } from 'react';
import type { FormEvent } from 'react';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { useStore } from '@/lib/store';
import { PoolStatsSkeleton } from '@/components/PoolStats';
import PoolStats from '@/components/PoolStats';
import { APYCalculator } from '@/components/APYCalculator';
import { ScenarioModeler } from '@/components/ScenarioModeler';
import ConfirmActionModal from '@/components/ConfirmActionModal';
import ProtocolPausedBanner from '@/components/ProtocolPausedBanner';
import { useProtocolPaused } from '@/hooks/useProtocolPaused';
import {
  getPoolConfig,
  getInvestorPosition,
  getAcceptedTokens,
  getPoolTokenTotals,
  getTokenDepositCap,
  getKycRequired,
  getInvestorKyc,
  getRateModelConfig,
  getCurrentRate,
  getPoolClient,
  sdkSigner,
} from '@/lib/sdk';
import { parseStellarAddress } from '@/lib/types';
import {
  toStroops,
  formatUSDC,
  stablecoinLabel,
  USDC_TOKEN_ID,
  POOL_CONTRACT_ID,
  nativeToScVal,
  Address,
} from '@/lib/stellar';
import type { PoolTokenTotals, RateModelConfig } from '@/lib/types';
import { simulateContractCall } from '@/lib/simulateFee';
import { useTransactionSimulation } from '@/hooks/useTransactionSimulation';
import EstimatedFee from '@/components/EstimatedFee';
import DepositYieldEstimate from '@/components/DepositYieldEstimate';
import { RateCurveChart } from '@/components/analytics';
import { useTranslations } from 'next-intl';

export default function InvestPage() {
  const t = useTranslations('Invest');
  const { wallet, poolConfig, setPoolConfig, position, setPosition } = useStore();
  const [amount, setAmount] = useState('');
  const [mode, setMode] = useState<'deposit' | 'withdraw'>('deposit');
  const [loading, setLoading] = useState(false);
  const [txLoading, setTxLoading] = useState(false);
  const [txStatus, setTxStatus] = useState<'idle' | 'pending' | 'confirmed' | 'failed'>('idle');
  const [txHash, setTxHash] = useState<string | null>(null);
  const [txError, setTxError] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [minApyBps, setMinApyBps] = useState<number | null>(null);
  // #780: withdrawals sign and submit immediately with no chance to back out —
  // route them through a confirmation dialog first (deposits stay direct, since
  // they're easily reversed by a later withdrawal).
  const [confirmWithdrawOpen, setConfirmWithdrawOpen] = useState(false);
  const protocolPaused = useProtocolPaused();
  const pauseBlocksActions = protocolPaused === true;

  const [acceptedTokens, setAcceptedTokens] = useState<string[]>([]);
  const [selectedToken, setSelectedToken] = useState<string>('');
  const [tokenTotals, setTokenTotals] = useState<PoolTokenTotals | null>(null);
  const [tokenDepositCap, setTokenDepositCap] = useState<bigint>(0n);

  // #863: utilization-driven rate model for the selected token (null when
  // the token has no curve configured — the static yield_bps applies).
  const [rateModel, setRateModel] = useState<RateModelConfig | null>(null);
  const [liveRateBps, setLiveRateBps] = useState<number | null>(null);

  // #109: KYC status
  const [kycRequired, setKycRequired] = useState(false);
  const [kycApproved, setKycApproved] = useState(false);

  useEffect(() => {
    loadPool();
  }, []);

  useEffect(() => {
    if (!selectedToken) return;
    loadTokenTotals(selectedToken);
    loadRateModel(selectedToken);
  }, [selectedToken, poolConfig]);

  useEffect(() => {
    if (liveRateBps !== null && minApyBps === null) {
      const tolerance = Math.max(10, Math.floor(liveRateBps * 0.02));
      setMinApyBps(Math.max(0, liveRateBps - tolerance));
    }
  }, [liveRateBps, minApyBps]);

  useEffect(() => {
    if (wallet.connected && wallet.address && selectedToken) {
      loadPosition(wallet.address, selectedToken);
    }
  }, [wallet.address, wallet.connected, selectedToken]);

  useEffect(() => {
    async function loadKyc() {
      try {
        const required = await getKycRequired();
        setKycRequired(required);
        if (required && wallet.address) {
          const approved = await getInvestorKyc(parseStellarAddress(wallet.address));
          setKycApproved(approved);
        } else {
          setKycApproved(true);
        }
      } catch {
        // non-fatal — KYC state is informational
      }
    }
    if (POOL_CONFIGURED) loadKyc();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet.address, wallet.connected]);

  function pickDefaultToken(tokens: string[]): string {
    if (tokens.length === 0) return '';
    if (USDC_TOKEN_ID && tokens.includes(USDC_TOKEN_ID)) return USDC_TOKEN_ID;
    return tokens[0] ?? '';
  }

  async function loadPool() {
    setLoading(true);
    try {
      const [config, tokens] = await Promise.all([getPoolConfig(), getAcceptedTokens()]);
      setPoolConfig(config);
      setAcceptedTokens(tokens);
      setSelectedToken((prev) => {
        if (prev && tokens.includes(prev)) return prev;
        return pickDefaultToken(tokens);
      });
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  async function loadTokenTotals(token: string) {
    if (!POOL_CONFIGURED) return;
    try {
      const [tt, cap] = await Promise.all([getPoolTokenTotals(token), getTokenDepositCap(token)]);
      setTokenTotals(tt);
      setTokenDepositCap(cap);
    } catch {
      setTokenTotals(null);
      setTokenDepositCap(0n);
    }
  }

  // #863: live curve for the selected token; falls back to the static yield
  // when no rate model is configured for it.
  async function loadRateModel(token: string) {
    if (!POOL_CONFIGURED) return;
    try {
      const model = await getRateModelConfig(token);
      setRateModel(model);
      setLiveRateBps(model ? await getCurrentRate(token) : null);
    } catch {
      setRateModel(null);
      setLiveRateBps(null);
    }
  }

  async function loadPosition(addr: string, token: string) {
    try {
      const pos = await getInvestorPosition(addr, token);
      setPosition(pos);
    } catch (e) {
      console.error(e);
    }
  }

  const POOL_CONFIGURED = Boolean(process.env.NEXT_PUBLIC_POOL_CONTRACT_ID);
  const remainingTokenCapacity =
    tokenDepositCap > 0n && tokenTotals
      ? tokenDepositCap > tokenTotals.totalDeposited
        ? tokenDepositCap - tokenTotals.totalDeposited
        : 0n
      : null;
  const depositAtCapacity =
    mode === 'deposit' && tokenDepositCap > 0n && tokenTotals
      ? tokenTotals.totalDeposited >= tokenDepositCap
      : false;
  const depositExceedsCap =
    mode === 'deposit' &&
    tokenDepositCap > 0n &&
    remainingTokenCapacity !== null &&
    amount !== '' &&
    toStroops(parseFloat(amount)) > remainingTokenCapacity;

  const showDepositWarning = mode === 'deposit' && kycRequired && !kycApproved;

  const simulateDeposit = useCallback(() => {
    if (
      !wallet.address ||
      !selectedToken ||
      !amount ||
      parseFloat(amount) <= 0 ||
      depositExceedsCap
    )
      return null;
    if (mode !== 'deposit') return null;
    const stroops = toStroops(parseFloat(amount));
    return simulateContractCall(
      POOL_CONTRACT_ID,
      'deposit',
      [
        new Address(wallet.address).toScVal(),
        new Address(selectedToken).toScVal(),
        nativeToScVal(stroops, { type: 'i128' }),
        nativeToScVal(null, { type: 'u32' }),
      ],
      wallet.address,
    );
  }, [wallet.address, selectedToken, amount, mode, depositExceedsCap]);

  const simulation = useTransactionSimulation(
    simulateDeposit,
    !!wallet.address &&
      !!selectedToken &&
      !!amount &&
      parseFloat(amount) > 0 &&
      mode === 'deposit' &&
      !depositExceedsCap &&
      !showDepositWarning,
  );

  async function submitTransaction() {
    if (!wallet.address || !amount || !selectedToken) return;

    setTxLoading(true);
    setTxStatus('pending');
    setTxHash(null);
    setTxError(null);

    try {
      const stroops = toStroops(parseFloat(amount));
      const signer = await sdkSigner(wallet.address);
      const onProgress = (progress: { status: 'pending' | 'confirmed' | 'failed'; hash: string; error?: string }) => {
        setTxStatus(progress.status);
        setTxHash(progress.hash);
        setTxError(progress.error ?? null);
      };

      if (mode === 'deposit') {
        await getPoolClient().deposit({
          signer,
          investor: wallet.address,
          token: selectedToken,
          amount: stroops,
          minRate: minApyBps ?? undefined,
          onProgress,
        });
      } else {
        // Withdrawals are queue-based on-chain; request_withdrawal is the SDK path.
        await getPoolClient().requestWithdrawal({
          signer,
          investor: wallet.address,
          token: selectedToken,
          shares: stroops,
          onProgress,
        });
      }
      const sym = stablecoinLabel(selectedToken);
      toast.success(
        `${mode === 'deposit' ? 'Deposited' : 'Withdrew'} ${formatUSDC(stroops)} ${sym} successfully.`,
      );
      setTxStatus('confirmed');
      setAmount('');
      await loadPool();
      await loadTokenTotals(selectedToken);
      await loadPosition(wallet.address, selectedToken);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Transaction failed.';
      const displayMsg = msg.includes('RateBelowMinimum')
        ? 'Deposit rejected: APY dropped below your minimum. Please refresh and try again.'
        : msg;
      toast.error(displayMsg);
      setTxStatus('failed');
      setTxError(displayMsg);
    } finally {
      setTxLoading(false);
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (mode === 'withdraw') {
      setConfirmWithdrawOpen(true);
      return;
    }
    await submitTransaction();
  }

  async function handleConfirmWithdraw() {
    setConfirmWithdrawOpen(false);
    await submitTransaction();
  }

  return (
    <div className="min-h-screen pt-24 pb-16 px-4 sm:px-6">
      <div className="max-w-5xl mx-auto">
        <div className="mb-8 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold mb-1">{t('title')}</h1>
            <p className="text-brand-muted">{t('description')}</p>
          </div>
          <div className="flex flex-col sm:flex-row gap-3">
            <Link
              href="/invest/co-funding"
              className="inline-flex items-center gap-2 px-4 py-2.5 bg-brand-card border border-brand-border rounded-xl text-sm font-semibold hover:border-brand-gold hover:text-brand-gold transition-colors whitespace-nowrap"
            >
              Browse Co-Funding Rounds →
            </Link>
            <Link
              href="/invest/secondary-market"
              className="inline-flex items-center gap-2 px-4 py-2.5 bg-brand-card border border-brand-border rounded-xl text-sm font-semibold hover:border-brand-gold hover:text-brand-gold transition-colors whitespace-nowrap"
            >
              Browse Secondary Market →
            </Link>
          </div>
        </div>

        {/* ── Top grid: Pool stats + deposit form ── */}
        <div className="flex flex-col lg:flex-row gap-6">
          <div className="space-y-6">
            {loading ? (
              <PoolStatsSkeleton />
            ) : poolConfig ? (
              <PoolStats
                config={poolConfig}
                tokenTotals={tokenTotals}
                tokenLabel={stablecoinLabel(selectedToken || '')}
              />
            ) : (
              <div className="p-6 bg-brand-card border border-brand-border rounded-2xl text-brand-muted text-sm">
                {t('poolNotDeployed')}
              </div>
            )}

            {/* Earnings calculator — uses the live curve rate when the
                selected token has a rate model configured (#863). */}
            <APYCalculator token={selectedToken || undefined} />

            {/* #863: live utilization-driven rate curve for the selected token */}
            {rateModel && (
              <RateCurveChart
                config={rateModel}
                currentUtilizationBps={
                  tokenTotals && tokenTotals.totalDeposited > 0n
                    ? Number((tokenTotals.totalDeployed * 10_000n) / tokenTotals.totalDeposited)
                    : 0
                }
                currentRateBps={liveRateBps ?? undefined}
                title={`Rate Curve — ${stablecoinLabel(selectedToken)}`}
              />
            )}

            {wallet.connected && position && selectedToken && (
              <div className="p-6 bg-brand-card border border-brand-border rounded-2xl">
                <h2 className="text-lg font-semibold mb-1">{t('yourPosition')}</h2>
                <p className="text-xs text-brand-muted mb-4">{stablecoinLabel(selectedToken)}</p>
                <div className="space-y-3">
                  {[
                    { label: t('stats.totalDeposited'), value: formatUSDC(position.deposited) },
                    {
                      label: t('stats.availableToWithdraw'),
                      value: formatUSDC(position.available),
                      highlight: true,
                    },
                    { label: t('stats.currentlyDeployed'), value: formatUSDC(position.deployed) },
                    {
                      label: t('stats.totalEarned'),
                      value: formatUSDC(position.earned),
                      highlight: true,
                    },
                  ].map((r) => (
                    <div key={r.label} className="flex justify-between items-center text-sm">
                      <span className="text-brand-muted">{r.label}</span>
                      <span
                        className={`font-semibold ${r.highlight ? 'text-brand-gold' : 'text-white'}`}
                      >
                        {r.value}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* ── Deposit / Withdraw form ── */}
          <div className="p-6 bg-brand-card border border-brand-border rounded-2xl h-fit">
            {!wallet.connected ? (
              <div className="text-center py-12">
                <p className="text-brand-muted">{t('connectWallet')}</p>
              </div>
            ) : (
              <>
                {/* #109: KYC status banner */}
                {kycRequired && !kycApproved && (
                  <div className="mb-4 p-3 bg-yellow-900/20 border border-yellow-700/40 rounded-xl text-yellow-400 text-xs">
                    {t('kycRequired')}
                  </div>
                )}
                {kycRequired && kycApproved && (
                  <div className="mb-4 p-3 bg-green-900/20 border border-green-700/40 rounded-xl text-green-400 text-xs">
                    {t('kycVerified')}
                  </div>
                )}

                <div className="flex rounded-xl overflow-hidden border border-brand-border mb-6">
                  {(['deposit', 'withdraw'] as const).map((m) => (
                    <button
                      key={m}
                      onClick={() => setMode(m)}
                      className={`flex-1 py-2.5 text-sm font-medium capitalize transition-colors ${
                        mode === m
                          ? 'bg-brand-gold text-brand-dark'
                          : 'text-brand-muted hover:text-white'
                      }`}
                    >
                      {t(`modes.${m}`)}
                    </button>
                  ))}
                </div>

                <ProtocolPausedBanner paused={protocolPaused} />
                <form onSubmit={handleSubmit} className="space-y-4">
                  <div>
                    <label className="block text-sm text-brand-muted mb-2">{t('stablecoin')}</label>
                    <select
                      value={selectedToken}
                      onChange={(e) => setSelectedToken(e.target.value)}
                      disabled={acceptedTokens.length === 0}
                      className="w-full bg-brand-dark border border-brand-border rounded-xl px-4 py-3 text-white focus:outline-none focus:border-brand-gold"
                    >
                      {acceptedTokens.length === 0 ? (
                        <option value="">{t('noTokens')}</option>
                      ) : (
                        acceptedTokens.map((tok) => (
                          <option key={tok} value={tok}>
                            {stablecoinLabel(tok)}
                          </option>
                        ))
                      )}
                    </select>
                  </div>

                  <div>
                    <label className="block text-sm text-brand-muted mb-2">
                      {t('amountLabel', { token: stablecoinLabel(selectedToken) || 'token' })}
                    </label>
                    <div className="relative">
                      <input
                        type="number"
                        min="1"
                        step="0.01"
                        placeholder="0.00"
                        value={amount}
                        onChange={(e) => setAmount(e.target.value)}
                        className="w-full bg-brand-dark border border-brand-border rounded-xl px-4 py-3 text-white placeholder-brand-muted focus:outline-none focus:border-brand-gold text-lg"
                        required
                      />
                    </div>
                    {mode === 'withdraw' && position && (
                      <p className="text-xs text-brand-muted mt-1">
                        {t('available', {
                          amount: formatUSDC(position.available),
                          token: stablecoinLabel(selectedToken),
                        })}
                      </p>
                    )}
                    {mode === 'withdraw' &&
                      tokenTotals &&
                      // #782: pool_value minus deployed capital is the actual
                      // ceiling on any single withdrawal — a user's own share
                      // balance can exceed this when most of the pool is
                      // deployed in active invoices.
                      (() => {
                        const poolLiquidity =
                          tokenTotals.totalDeposited > tokenTotals.totalDeployed
                            ? tokenTotals.totalDeposited - tokenTotals.totalDeployed
                            : 0n;
                        const exceedsLiquidity =
                          !!amount && toStroops(parseFloat(amount || '0')) > poolLiquidity;
                        return (
                          <p
                            className={`text-xs mt-1 ${exceedsLiquidity ? 'text-red-400' : 'text-brand-muted'}`}
                          >
                            {exceedsLiquidity
                              ? t('exceedsLiquidity', {
                                  amount: formatUSDC(poolLiquidity),
                                  token: stablecoinLabel(selectedToken),
                                })
                              : t('poolLiquidity', {
                                  amount: formatUSDC(poolLiquidity),
                                  token: stablecoinLabel(selectedToken),
                                })}
                          </p>
                        );
                      })()}
                    {mode === 'deposit' && tokenDepositCap > 0n && tokenTotals && (
                      <div className="mt-3">
                        <div className="flex justify-between text-xs text-brand-muted mb-1">
                          <span>Pool capacity</span>
                          <span>
                            {formatUSDC(tokenTotals.totalDeposited)} / {formatUSDC(tokenDepositCap)}
                          </span>
                        </div>
                        <div className="h-2 bg-brand-border rounded-full overflow-hidden">
                          <div
                            className="h-full bg-brand-gold rounded-full transition-all"
                            style={{
                              width: `${Math.min(100, Number((tokenTotals.totalDeposited * 10000n) / tokenDepositCap) / 100)}%`,
                            }}
                          />
                        </div>
                        {wallet.address && selectedToken && mode === 'deposit' && amount && parseFloat(amount) > 0 && (
                        <DepositYieldEstimate
                          source={wallet.address}
                          token={selectedToken}
                          stroops={toStroops(parseFloat(amount))}
                        />
                      )}
                        {amount && remainingTokenCapacity !== null && (
                          <p
                            className={`mt-1 text-xs ${
                              toStroops(parseFloat(amount || '0')) > remainingTokenCapacity
                                ? 'text-red-400'
                                : 'text-brand-muted'
                            }`}
                          >
                            {toStroops(parseFloat(amount || '0')) > remainingTokenCapacity
                              ? `Exceeds remaining capacity of ${formatUSDC(remainingTokenCapacity)}`
                              : `${formatUSDC(remainingTokenCapacity)} remaining`}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {mode === 'deposit' && (
                    <div className="space-y-3">
                      <button
                        type="button"
                        onClick={() => setShowAdvanced(!showAdvanced)}
                        className="text-sm text-brand-muted hover:text-white transition-colors flex items-center gap-1"
                      >
                        {showAdvanced ? '▼' : '▶'} Advanced Options
                      </button>
                      
                      {showAdvanced && (
                        <div className="p-4 bg-brand-dark border border-brand-border rounded-xl space-y-3">
                          <div>
                            <label className="block text-sm text-brand-muted mb-2">
                              Minimum APY (basis points)
                            </label>
                            <input
                              type="number"
                              min="0"
                              step="1"
                              placeholder={liveRateBps?.toString() || '0'}
                              value={minApyBps ?? ''}
                              onChange={(e) => setMinApyBps(e.target.value ? Number(e.target.value) : null)}
                              className="w-full bg-brand-card border border-brand-border rounded-xl px-4 py-2.5 text-white placeholder-brand-muted focus:outline-none focus:border-brand-gold text-sm"
                            />
                            <p className="text-xs text-brand-muted mt-1">
                              Deposit will revert if the pool rate drops below this value. Current rate: {liveRateBps ?? poolConfig?.yieldBps ?? 0} bps ({((liveRateBps ?? poolConfig?.yieldBps ?? 0) / 100).toFixed(2)}%)
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {txStatus !== 'idle' && (
                    <div
                      className={`p-4 rounded-xl border text-sm space-y-2 ${
                        txStatus === 'confirmed'
                          ? 'bg-green-900/20 border-green-800/50 text-green-300'
                          : txStatus === 'failed'
                            ? 'bg-red-900/20 border-red-800/50 text-red-300'
                            : 'bg-blue-900/20 border-blue-800/50 text-blue-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <span className="font-medium capitalize">{txStatus}</span>
                        {txHash && (
                          <a
                            href={`https://stellar.expert/explorer/testnet/tx/${txHash}`}
                            target="_blank"
                            rel="noreferrer"
                            className="text-xs underline underline-offset-2"
                          >
                            View on explorer
                          </a>
                        )}
                      </div>
                      {txHash && <p className="font-mono text-xs break-all">{txHash}</p>}
                      {txError && txStatus === 'failed' && <p>{txError}</p>}
                    </div>
                  )}

                  <EstimatedFee simulation={simulation} />

                  <button
                    type="submit"
                    disabled={
                      txLoading ||
                      !amount ||
                      !selectedToken ||
                      showDepositWarning ||
                      pauseBlocksActions ||
                      depositAtCapacity ||
                      depositExceedsCap ||
                      simulation.status === 'loading'
                    }
                    className="w-full py-3 bg-brand-gold text-brand-dark font-semibold rounded-xl hover:bg-brand-amber transition-colors disabled:opacity-60 capitalize"
                  >
                    {txLoading
                      ? t('processing')
                      : `${t(`modes.${mode}`)} ${stablecoinLabel(selectedToken)}`}
                  </button>

                  {depositAtCapacity && mode === 'deposit' && (
                    <p className="text-xs text-red-300">
                      This token is at its configured deposit cap.
                    </p>
                  )}

                  {txStatus === 'failed' && (
                    <button
                      type="button"
                      onClick={() => void submitTransaction()}
                      disabled={pauseBlocksActions || txLoading || !amount || !selectedToken}
                      className="w-full py-3 border border-brand-border text-white font-semibold rounded-xl hover:border-brand-gold/50 transition-colors disabled:opacity-60"
                    >
                      {t('retry')}
                    </button>
                  )}
                </form>

                <div className="mt-6 p-4 bg-brand-dark border border-brand-border rounded-xl text-xs text-brand-muted space-y-1">
                  <p>• {t('notes.stablecoin')}</p>
                  <p>• {t('notes.repayment')}</p>
                  <p>• {t('notes.withdrawal')}</p>
                  {selectedToken && (
                    <p>
                      •{' '}
                      {tokenDepositCap > 0n && remainingTokenCapacity !== null ? (
                        <>
                          {formatUSDC(remainingTokenCapacity)} remaining of{' '}
                          {formatUSDC(tokenDepositCap)} capacity for{' '}
                          {stablecoinLabel(selectedToken)}
                        </>
                      ) : (
                        <>No deposit cap configured for {stablecoinLabel(selectedToken)}.</>
                      )}
                    </p>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {/* ── Scenario Modeler — full-width below the deposit grid (#289) ── */}
        <section className="mt-10">
          <div className="mb-4">
            <h2 className="text-xl font-bold text-white">Scenario Modeler</h2>
            <p className="text-sm text-brand-muted mt-0.5">
              Model best, base, and worst-case returns across varying utilization and default
              assumptions before you invest.
            </p>
          </div>
          <ScenarioModeler
            yieldBps={liveRateBps ?? poolConfig?.yieldBps ?? null}
            loading={loading}
          />
        </section>
      </div>

      <ConfirmActionModal
        title={`Withdraw ${amount ? formatUSDC(toStroops(parseFloat(amount))) : ''} ${stablecoinLabel(selectedToken)}`}
        description="This will submit an on-chain withdrawal from the pool for wallet signing. Withdrawn funds leave the pool immediately and stop earning yield. This action cannot be undone."
        onConfirm={() => void handleConfirmWithdraw()}
        onCancel={() => setConfirmWithdrawOpen(false)}
        variant="destructive"
        isOpen={confirmWithdrawOpen}
        confirmLabel="Withdraw"
      />
    </div>
  );
}
