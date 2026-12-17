import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { AsteraClient, OracleRegistryErrors } from 'astera-sdk';
import { OracleConfig } from './types';
import { retryWithBackoff } from './retry';
import { ConsensusTracker } from './consensus';

// The registry surfaces a paused contract as a simulation failure containing
// `Error(Contract, #<code>)`, where `<code>` is the `ContractPaused` variant
// from the generated bindings (kept in sync with contracts/oracle_registry).
const CONTRACT_PAUSED_CODE = Object.entries(OracleRegistryErrors).find(
  ([, entry]) => entry.message === 'ContractPaused',
)?.[0];

function isRegistryPausedError(error: unknown): boolean {
  if (CONTRACT_PAUSED_CODE === undefined) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(`Error(Contract, #${CONTRACT_PAUSED_CODE})`);
}

/** Simple queue for managing concurrent invoice verification jobs */
class VerificationQueue {
  private queue: bigint[] = [];
  private running: number = 0;
  private readonly maxConcurrency: number;

  constructor(maxConcurrency: number = 3) {
    this.maxConcurrency = maxConcurrency;
  }

  async enqueue(invoiceId: bigint, handler: (id: bigint) => Promise<void>): Promise<void> {
    this.queue.push(invoiceId);
    await this.process(handler);
  }

  private async process(handler: (id: bigint) => Promise<void>): Promise<void> {
    if (this.running >= this.maxConcurrency || this.queue.length === 0) {
      return;
    }

    this.running += 1;
    const invoiceId = this.queue.shift()!;

    try {
      await handler(invoiceId);
    } catch (error) {
      console.error(`[VerificationQueue] Error verifying invoice ${invoiceId}:`, error);
    } finally {
      this.running -= 1;
      // Process next item if there's anything in the queue
      if (this.queue.length > 0) {
        setImmediate(() => this.process(handler));
      }
    }
  }
}

export class Verifier {
  private client: AsteraClient;
  private config: OracleConfig;
  private oracleKeypair: Keypair;
  private consensusTracker?: ConsensusTracker;
  private verificationQueue: VerificationQueue;
  /**
   * #861: when a registry contract is configured this node participates in
   * the N-of-M stake-weighted consensus network (`submit_vote`) instead of
   * the legacy single-oracle `verify_invoice` call. This keeps the reference
   * service able to run against either deployment model unmodified.
   */
  private readonly useConsensus: boolean;

  constructor(config: OracleConfig, consensusTracker?: ConsensusTracker) {
    this.config = config;
    this.consensusTracker = consensusTracker;
    this.oracleKeypair = Keypair.fromSecret(config.oracleSecretKey);
    this.useConsensus = Boolean(config.oracleRegistryContractId);
    this.client = new AsteraClient({
      rpcUrl: config.rpcUrl,
      network: config.networkPassphrase,
      invoiceContractId: config.invoiceContractId,
      poolContractId: '', // Not needed for verification
      oracleRegistryContractId: config.oracleRegistryContractId,
    });
    // Limit to 3 concurrent verifications to avoid overwhelming the network
    this.verificationQueue = new VerificationQueue(3);
  }

  private signTx = async (xdr: string): Promise<string> => {
    const tx = TransactionBuilder.fromXDR(xdr, this.config.networkPassphrase);
    tx.sign(this.oracleKeypair);
    return tx.toXDR();
  };

  /**
   * Queue an invoice for verification with concurrency limit.
   * Multiple calls burst-enqueued on event stream are throttled to avoid
   * overwhelming the network with concurrent verification jobs.
   */
  async verifyInvoice(invoiceId: bigint) {
    await this.verificationQueue.enqueue(invoiceId, (id) => this.performVerification(id));
  }

  /**
   * Perform the actual verification work for an invoice.
   * Called by the verification queue with limited concurrency.
   */
  private async performVerification(invoiceId: bigint) {
    console.log(`[Verifier] Starting verification for invoice ${invoiceId}...`);

    try {
      // 1. Fetch invoice details (with retry)
      const invoice = await retryWithBackoff(
        () => this.client.invoice.get(invoiceId),
        `invoice.get(${invoiceId})`,
      );
      console.log(`[Verifier] Invoice ${invoiceId} data:`, invoice);

      // 2. Fetch and verify metadata if exists
      if (invoice.metadata_uri) {
        console.log(`[Verifier] Downloading document from ${invoice.metadata_uri}... (mock)`);

        // Simulate document verification with possible failure scenarios
        try {
          const docVerified = await this.verifyDocument(invoice.metadata_uri, invoice.verification_hash);
          if (!docVerified) {
            throw new Error('Document verification failed: hash mismatch');
          }
        } catch (docError) {
          console.error(`[Verifier] Permanent verification failure for invoice ${invoiceId}:`, docError);
          await this.submitVerdict(invoiceId, false, String(docError), invoice.verification_hash || '');
          return;
        }
      }

      // 3. Mock verification logic: Always verify after a delay in dev mode
      console.log(`[Verifier] Running verification logic for hash: ${invoice.verification_hash}...`);
      await new Promise(resolve => setTimeout(resolve, this.config.autoVerifyDelayMs));

      // 4. Submit this node's verdict (with retry)
      console.log(`[Verifier] Submitting verification for invoice ${invoiceId}...`);
      await this.submitVerdict(
        invoiceId,
        true,
        'Auto-verified by Reference Oracle Service',
        invoice.verification_hash || '',
      );
    } catch (error) {
      console.error(`[Verifier] Failed to verify invoice ${invoiceId}:`, error);
    }
  }

  /**
   * Submits this node's verdict for `invoiceId` — either a stake-weighted
   * vote against the registry's `VerificationRound` (opening one first if
   * none exists yet), or the legacy direct `verify_invoice` call, depending
   * on whether an oracle registry is configured.
   */
  private async submitVerdict(
    invoiceId: bigint,
    approved: boolean,
    reason: string,
    oracleHash: string,
  ): Promise<void> {
    if (!this.useConsensus) {
      const txHash = await retryWithBackoff(
        () =>
          this.client.invoice.verify({
            signer: this.signTx,
            oracle: this.oracleKeypair.publicKey(),
            id: invoiceId,
            approved,
            reason,
            oracleHash,
          }),
        `invoice.verify(${invoiceId})`,
      );
      console.log(`[Verifier] Invoice ${invoiceId} verdict (${approved}) submitted. Tx Hash: ${txHash}`);
      return;
    }

    // If the registry is known to be paused, don't bother attempting the
    // round-open/vote calls at all — they will only fail with `ContractPaused`.
    // Submission resumes automatically once an `unpaused` event is observed.
    if (this.consensusTracker?.isPaused()) {
      console.warn(
        `[Verifier] Oracle registry is paused; skipping vote submission for invoice ${invoiceId} until it resumes.`,
      );
      return;
    }

    // Ensure a verification round is open before voting. `open_verification_round`
    // is idempotent from this node's point of view: if another oracle already
    // opened it (or already finalized it), the "already open"/"not found"-style
    // failure is expected and safely ignored — the vote attempt right after
    // will surface any real problem (e.g. the round already finalized).
    const existingRound = await this.client.oracleRegistry.getRound(invoiceId).catch(() => null);
    if (!existingRound || existingRound.status !== 'Open') {
      try {
        await retryWithBackoff(
          () =>
            this.client.oracleRegistry.openRound({
              signer: this.signTx,
              caller: this.oracleKeypair.publicKey(),
              invoiceId,
              oracleHash,
            }),
          `oracleRegistry.openRound(${invoiceId})`,
        );
      } catch (openError) {
        if (isRegistryPausedError(openError)) {
          this.consensusTracker?.markPaused();
          console.warn(
            `[Verifier] Oracle registry is paused; deferring vote submission for invoice ${invoiceId} until it resumes.`,
          );
          return;
        }
        console.log(
          `[Verifier] Could not open round for invoice ${invoiceId} (likely already open): ${openError}`,
        );
      }
    }

    let txHash: string;
    try {
      txHash = await retryWithBackoff(
        () =>
          this.client.oracleRegistry.vote({
            signer: this.signTx,
            oracle: this.oracleKeypair.publicKey(),
            invoiceId,
            approved,
            evidenceHash: oracleHash,
          }),
        `oracleRegistry.vote(${invoiceId})`,
      );
    } catch (voteError) {
      if (isRegistryPausedError(voteError)) {
        this.consensusTracker?.markPaused();
        console.warn(
          `[Verifier] Oracle registry is paused; vote for invoice ${invoiceId} was not submitted and will be retried once it resumes.`,
        );
        return;
      }
      throw voteError;
    }
    console.log(`[Verifier] Vote (${approved}) submitted for invoice ${invoiceId}. Tx Hash: ${txHash}`);
  }

  private async verifyDocument(uri: string, expectedHash?: string): Promise<boolean> {
    if (!uri) {
      throw new Error('Document URI is empty');
    }

    if (!expectedHash) {
      throw new Error('Expected hash is required for verification');
    }

    try {
      let content: ArrayBuffer;

      if (uri.startsWith('ipfs://')) {
        const ipfsHash = uri.replace('ipfs://', '');
        const ipfsUrl = `https://gateway.pinata.cloud/ipfs/${ipfsHash}`;
        content = await this.fetchDocumentContent(ipfsUrl);
      } else if (uri.startsWith('ar://')) {
        const arweaveId = uri.replace('ar://', '');
        const arUrl = `https://arweave.net/${arweaveId}`;
        content = await this.fetchDocumentContent(arUrl);
      } else if (uri.startsWith('https://')) {
        content = await this.fetchDocumentContent(uri);
      } else {
        throw new Error(`Unsupported URI scheme: ${uri}`);
      }

      const computedHash = await this.computeDocumentHash(content);
      if (computedHash !== expectedHash) {
        throw new Error(
          `Document verification failed: hash mismatch (expected ${expectedHash}, got ${computedHash})`,
        );
      }

      return true;
    } catch (error) {
      if (error instanceof Error && error.message.includes('hash mismatch')) {
        throw error;
      }
      throw new Error(`Failed to verify document at ${uri}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async fetchDocumentContent(url: string): Promise<ArrayBuffer> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      return await response.arrayBuffer();
    } catch (error) {
      if (error instanceof TypeError && error.message.includes('fetch')) {
        throw new Error(`Unreachable URI: ${url}`);
      }
      throw error;
    }
  }

  private async computeDocumentHash(content: ArrayBuffer): Promise<string> {
    const hashBuffer = await crypto.subtle.digest('SHA-256', content);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }
}
