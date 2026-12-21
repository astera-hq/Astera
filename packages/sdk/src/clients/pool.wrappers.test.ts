import { Keypair, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { PoolClient } from './pool';

const INVESTOR = Keypair.random().publicKey();
const COLLATERAL_DEPOSITOR = Keypair.random().publicKey();
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 7));
const SIGNER = {} as never;

function newClient(): PoolClient {
  return new PoolClient({
    rpcUrl: 'https://example.com',
    network: 'Test SDF Network ; September 2015',
    contractId: 'CPOOL',
  });
}

describe('PoolClient write wrappers (#1953)', () => {
  it('withdraw sends the investor, token and share count', async () => {
    const client = newClient();
    const spy = jest.spyOn(client as any, 'buildAndSendTx').mockResolvedValue('HASH_WITHDRAW');

    const hash = await client.withdraw({ signer: SIGNER, investor: INVESTOR, token: TOKEN, shares: 5n });

    expect(hash).toBe('HASH_WITHDRAW');
    expect(spy).toHaveBeenCalledTimes(1);
    const [caller, method, args] = spy.mock.calls[0] as [string, string, xdr.ScVal[]];
    expect(caller).toBe(INVESTOR);
    expect(method).toBe('withdraw');
    expect(args).toHaveLength(3);
    expect(args[2].switch().name).toBe('scvI128');
  });

  it('claimYield sends the investor and token', async () => {
    const client = newClient();
    const spy = jest.spyOn(client as any, 'buildAndSendTx').mockResolvedValue('HASH_CLAIM');

    await client.claimYield({ signer: SIGNER, investor: INVESTOR, token: TOKEN });

    const [caller, method, args] = spy.mock.calls[0] as [string, string, xdr.ScVal[]];
    expect(caller).toBe(INVESTOR);
    expect(method).toBe('claim_yield');
    expect(args).toHaveLength(2);
  });

  it('withdrawCollateral sends the invoice id before the depositor, as the contract expects', async () => {
    const client = newClient();
    const spy = jest.spyOn(client as any, 'buildAndSendTx').mockResolvedValue('HASH_COLLATERAL');

    await client.withdrawCollateral({ signer: SIGNER, depositor: COLLATERAL_DEPOSITOR, invoiceId: 42 });

    const [caller, method, args] = spy.mock.calls[0] as [string, string, xdr.ScVal[]];
    expect(caller).toBe(COLLATERAL_DEPOSITOR);
    expect(method).toBe('withdraw_collateral');
    expect(args[0].switch().name).toBe('scvU64');
    expect(args[0].u64().toString()).toBe('42');
  });

  it('adjustWithdrawalRequest sends the new share count', async () => {
    const client = newClient();
    const spy = jest.spyOn(client as any, 'buildAndSendTx').mockResolvedValue('HASH_ADJUST');

    await client.adjustWithdrawalRequest({ signer: SIGNER, investor: INVESTOR, token: TOKEN, newShares: 9n });

    const [, method, args] = spy.mock.calls[0] as [string, string, xdr.ScVal[]];
    expect(method).toBe('adjust_withdrawal_request');
    expect(args).toHaveLength(3);
    expect(args[2].switch().name).toBe('scvI128');
  });

  it('passes the progress callback through to buildAndSendTx', async () => {
    const client = newClient();
    const spy = jest.spyOn(client as any, 'buildAndSendTx').mockResolvedValue('HASH');
    const onProgress = jest.fn();

    await client.claimYield({ signer: SIGNER, investor: INVESTOR, token: TOKEN, onProgress });

    expect(spy.mock.calls[0][3]).toBe(onProgress);
  });
});

describe('PoolClient view helpers (#1955)', () => {
  it('estimateDepositYield returns the simulated yield as a bigint', async () => {
    const client = newClient();
    jest.spyOn(client as any, 'simulate').mockResolvedValue({
      result: { retval: nativeToScVal(1234n, { type: 'i128' }) },
    });

    const yieldAmount = await client.estimateDepositYield({ token: TOKEN, amount: 100_000n, horizonSecs: 86_400 });

    expect(yieldAmount).toBe(1234n);
  });

  it('estimateDepositYield surfaces a simulation error', async () => {
    const client = newClient();
    jest.spyOn(client as any, 'simulate').mockResolvedValue({ error: 'ZeroAmount' });

    await expect(
      client.estimateDepositYield({ token: TOKEN, amount: 0n, horizonSecs: 1 }),
    ).rejects.toThrow('Simulation failed');
  });

  it('getInvestorPositionSummary maps positions and co-funding shares to typed values', async () => {
    const client = newClient();
    const retval = nativeToScVal({
      deposits: [
        {
          token: TOKEN,
          deposited: 500n,
          available_shares: 400n,
          deployed_shares: 100n,
          earned: 20n,
          pending_yield: 5n,
        },
      ],
      co_funding: [{ invoice_id: 7n, token: TOKEN, principal_share: 250n, share_bps: 5000 }],
    });
    jest.spyOn(client as any, 'simulate').mockResolvedValue({ result: { retval } });

    const summary = await client.getInvestorPositionSummary(INVESTOR);

    expect(summary.deposits).toEqual([
      {
        token: TOKEN,
        deposited: 500n,
        availableShares: 400n,
        deployedShares: 100n,
        earned: 20n,
        pendingYield: 5n,
      },
    ]);
    expect(summary.coFunding).toEqual([
      { invoiceId: 7n, token: TOKEN, principalShare: 250n, shareBps: 5000 },
    ]);
  });
});
