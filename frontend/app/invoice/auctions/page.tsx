'use client';

import { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import { useStore } from '@/lib/store';
import { formatUSDC, nativeToScVal, Address } from '@/lib/stellar';
import { getAuctionClient, sdkSigner } from '@/lib/sdk';
import ConfirmActionModal from '@/components/ConfirmActionModal';
import LoadingSpinner from '@/components/LoadingSpinner';
import { useTransactionSimulation } from '@/hooks/useTransactionSimulation';
import EstimatedFee from '@/components/EstimatedFee';

interface Auction {
  id: bigint;
  invoiceId: bigint;
  status: 'Open' | 'Settled' | 'Closed';
  currentBid: bigint;
  highestBidder: string | null;
  timeRemaining: number;
  startPrice: bigint;
}

interface UserBid {
  auctionId: bigint;
  amount: bigint;
  bidder: string;
}

export default function InvoiceAuctionsPage() {
  const { wallet } = useStore();
  const [auctions, setAuctions] = useState<Auction[]>([]);
  const [userBids, setUserBids] = useState<UserBid[]>([]);
  const [loading, setLoading] = useState(true);
  const [bidAmount, setBidAmount] = useState('');
  const [selectedAuctionId, setSelectedAuctionId] = useState<bigint | null>(null);
  const [showBidModal, setShowBidModal] = useState(false);
  const [showWithdrawModal, setShowWithdrawModal] = useState(false);
  const [txLoading, setTxLoading] = useState(false);

  useEffect(() => {
    loadAuctions();
    const interval = setInterval(loadAuctions, 5000);
    return () => clearInterval(interval);
  }, [wallet.connected, wallet.address]);

  async function loadAuctions() {
    if (!wallet.connected || !wallet.address) {
      setAuctions([]);
      setUserBids([]);
      return;
    }

    try {
      setLoading(true);
      const client = getAuctionClient();

      // Fetch live auctions
      const liveAuctions = await client.getOpenAuctions();
      setAuctions(liveAuctions);

      // Fetch user's bids
      const myBids = await client.getUserBids(wallet.address);
      setUserBids(myBids);
    } catch (error) {
      console.error('Failed to load auctions:', error);
      toast.error('Failed to load auctions');
    } finally {
      setLoading(false);
    }
  }

  const handlePlaceBid = useCallback(() => {
    if (!selectedAuctionId || !wallet.address || !bidAmount) return null;
    const amount = BigInt(Math.floor(parseFloat(bidAmount) * 1_000_000));
    return async () => {
      const client = getAuctionClient();
      await client.placeBid({
        signer: await sdkSigner(wallet.address),
        auctionId: selectedAuctionId,
        bidAmount: amount,
      });
    };
  }, [selectedAuctionId, wallet.address, bidAmount]);

  const handleWithdrawBid = useCallback(async (auctionId: bigint) => {
    if (!wallet.address) return;
    setTxLoading(true);
    try {
      const client = getAuctionClient();
      await client.withdrawBid({
        signer: await sdkSigner(wallet.address),
        auctionId,
      });
      toast.success('Bid withdrawn successfully');
      await loadAuctions();
      setShowWithdrawModal(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to withdraw bid');
    } finally {
      setTxLoading(false);
    }
  }, [wallet.address]);

  const handleSettleAuction = useCallback(async (auctionId: bigint) => {
    if (!wallet.address) return;
    setTxLoading(true);
    try {
      const client = getAuctionClient();
      await client.settleAuction({
        signer: await sdkSigner(wallet.address),
        auctionId,
      });
      toast.success('Auction settled successfully');
      await loadAuctions();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to settle auction');
    } finally {
      setTxLoading(false);
    }
  }, [wallet.address]);

  if (!wallet.connected) {
    return (
      <div className="min-h-screen pt-24 pb-16 px-6">
        <div className="max-w-4xl mx-auto">
          <div className="p-12 bg-brand-card border border-brand-border rounded-2xl text-center">
            <p className="text-brand-muted">Connect your wallet to view and participate in invoice auctions.</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen pt-24 pb-16 px-6">
      <div className="max-w-6xl mx-auto">
        <div className="mb-8">
          <h1 className="text-3xl font-bold mb-2">Invoice Auctions</h1>
          <p className="text-brand-muted">Bid on invoices to earn yield or withdraw your existing bids.</p>
        </div>

        {loading ? (
          <LoadingSpinner />
        ) : auctions.length === 0 ? (
          <div className="p-8 bg-brand-card border border-brand-border rounded-2xl text-center">
            <p className="text-brand-muted">No active auctions at the moment.</p>
          </div>
        ) : (
          <>
            {/* Live Auctions Section */}
            <div className="mb-12">
              <h2 className="text-xl font-bold mb-4">Live Auctions</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {auctions.map((auction) => (
                  <div
                    key={auction.id.toString()}
                    className="p-4 bg-brand-card border border-brand-border rounded-xl"
                  >
                    <div className="flex justify-between items-start mb-3">
                      <div>
                        <p className="text-xs text-brand-muted uppercase">Auction #{auction.id.toString()}</p>
                        <p className="text-sm font-semibold text-white">
                          Current bid: {formatUSDC(auction.currentBid)}
                        </p>
                      </div>
                      <span
                        className={`px-2 py-1 rounded text-xs font-medium ${
                          auction.status === 'Open'
                            ? 'bg-green-500/20 text-green-400'
                            : 'bg-brand-muted/20 text-brand-muted'
                        }`}
                      >
                        {auction.status}
                      </span>
                    </div>

                    <div className="space-y-2 mb-4 text-sm">
                      <div className="flex justify-between text-brand-muted">
                        <span>Time Remaining</span>
                        <span className="text-white">{Math.floor(auction.timeRemaining / 60)}m</span>
                      </div>
                      <div className="flex justify-between text-brand-muted">
                        <span>Highest Bidder</span>
                        <span className="text-white text-xs">
                          {auction.highestBidder
                            ? `${auction.highestBidder.slice(0, 6)}...${auction.highestBidder.slice(-4)}`
                            : 'None'}
                        </span>
                      </div>
                      <div className="flex justify-between text-brand-muted">
                        <span>Starting Price</span>
                        <span className="text-white">{formatUSDC(auction.startPrice)}</span>
                      </div>
                    </div>

                    {auction.status === 'Open' && (
                      <button
                        onClick={() => {
                          setSelectedAuctionId(auction.id);
                          setShowBidModal(true);
                        }}
                        className="w-full py-2 bg-brand-gold text-brand-dark font-semibold rounded-lg hover:bg-brand-amber transition-colors"
                      >
                        Place Bid
                      </button>
                    )}

                    {auction.status === 'Settled' && (
                      <button
                        onClick={() => handleSettleAuction(auction.id)}
                        disabled={txLoading}
                        className="w-full py-2 bg-brand-gold text-brand-dark font-semibold rounded-lg hover:bg-brand-amber transition-colors disabled:opacity-60"
                      >
                        {txLoading ? 'Settling...' : 'Settle Auction'}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* User's Bids Section */}
            {userBids.length > 0 && (
              <div>
                <h2 className="text-xl font-bold mb-4">Your Bids</h2>
                <div className="bg-brand-card border border-brand-border rounded-xl overflow-hidden">
                  <table className="w-full">
                    <thead>
                      <tr className="border-b border-brand-border">
                        <th className="px-6 py-3 text-left text-sm font-semibold text-brand-muted">Auction ID</th>
                        <th className="px-6 py-3 text-left text-sm font-semibold text-brand-muted">Your Bid</th>
                        <th className="px-6 py-3 text-left text-sm font-semibold text-brand-muted">Status</th>
                        <th className="px-6 py-3 text-right text-sm font-semibold text-brand-muted">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {userBids.map((bid) => (
                        <tr key={bid.auctionId.toString()} className="border-b border-brand-border last:border-0">
                          <td className="px-6 py-4 text-sm">{bid.auctionId.toString()}</td>
                          <td className="px-6 py-4 text-sm">{formatUSDC(bid.amount)}</td>
                          <td className="px-6 py-4 text-sm">
                            {auctions.find((a) => a.id === bid.auctionId)?.status || 'Unknown'}
                          </td>
                          <td className="px-6 py-4 text-right">
                            <button
                              onClick={() => {
                                setSelectedAuctionId(bid.auctionId);
                                setShowWithdrawModal(true);
                              }}
                              disabled={txLoading}
                              className="px-4 py-2 text-sm bg-red-500/10 text-red-400 rounded hover:bg-red-500/20 transition-colors disabled:opacity-60"
                            >
                              Withdraw
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Place Bid Modal */}
      <ConfirmActionModal
        isOpen={showBidModal}
        title="Place Bid"
        description="Enter your bid amount for this auction"
        onConfirm={async () => {
          if (!selectedAuctionId || !bidAmount) return;
          setTxLoading(true);
          try {
            const client = getAuctionClient();
            const amount = BigInt(Math.floor(parseFloat(bidAmount) * 1_000_000));
            await client.placeBid({
              signer: await sdkSigner(wallet.address!),
              auctionId: selectedAuctionId,
              bidAmount: amount,
            });
            toast.success('Bid placed successfully!');
            setBidAmount('');
            await loadAuctions();
            setShowBidModal(false);
          } catch (error) {
            toast.error(error instanceof Error ? error.message : 'Failed to place bid');
          } finally {
            setTxLoading(false);
          }
        }}
        onCancel={() => setShowBidModal(false)}
        isLoading={txLoading}
      >
        <div className="space-y-4">
          <div>
            <label className="block text-sm text-brand-muted mb-2">Bid Amount (USDC)</label>
            <input
              type="number"
              value={bidAmount}
              onChange={(e) => setBidAmount(e.target.value)}
              placeholder="0.00"
              className="w-full bg-brand-dark border border-brand-border rounded-lg px-4 py-2 text-white focus:outline-none focus:border-brand-gold"
            />
          </div>
        </div>
      </ConfirmActionModal>

      {/* Withdraw Bid Modal */}
      <ConfirmActionModal
        isOpen={showWithdrawModal}
        title="Withdraw Bid"
        description="Are you sure you want to withdraw your bid? You will lose your position in this auction."
        onConfirm={async () => {
          if (!selectedAuctionId) return;
          await handleWithdrawBid(selectedAuctionId);
        }}
        onCancel={() => setShowWithdrawModal(false)}
        isLoading={txLoading}
        confirmText="Withdraw"
        confirmClass="bg-red-500 hover:bg-red-600"
      />
    </div>
  );
}
