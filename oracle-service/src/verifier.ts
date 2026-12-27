import crypto from 'node:crypto';
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { AsteraClient, OracleRegistryErrors } from 'astera-sdk';
import { OracleConfig } from './types';
import { retryWithBackoff } from './retry';
import { ConsensusTracker } from './consensus';

export interface InvoiceDocument {
  debtor: string;
  amount: string | number | bigint;
  [key: string]: unknown;
}

export interface ExpectedInvoiceFields {
  debtor?: string;
  amount?: bigint | number | string;
}

export interface VerifiedDocumentResult {
  computedHash: string;
  document: InvoiceDocument;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const POSITIVE_INT_STRING_RE = /^\d+$/;

function normalizeExpectedHash(expectedHash?: string): string {
  if (typeof expectedHash !== 'string' || expectedHash.trim().length === 0) {
    throw new Error('Expected verification_hash is required for verification');
  }
  const normalized = expectedHash.trim().toLowerCase().replace(/^0x/, '');
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new Error(`Invalid verification_hash format: expected 64-character SHA-256 hex digest`);
  }
  return normalized;
}

function hashesEqual(computedHex: string, expectedHex: string): boolean {
  const a = Buffer.from(computedHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parsePositiveBigInt(value: unknown, fieldLabel: string): bigint {
  if (typeof value === 'bigint') {
    if (value <= 0n) {
      throw new Error(`Document verification failed: ${fieldLabel} must be positive`);
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Document verification failed: ${fieldLabel} must be a positive integer`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!POSITIVE_INT_STRING_RE.test(trimmed)) {
      throw new Error(`Document verification failed: ${fieldLabel} must be a positive integer string`);
    }
    const parsed = BigInt(trimmed);
    if (parsed <= 0n) {
      throw new Error(`Document verification failed: ${fieldLabel} must be positive`);
    }
    return parsed;
  }
  throw new Error(`Document verification failed: missing or invalid ${fieldLabel}`);
}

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
   *
   * Fails closed: if `metadata_uri` or `verification_hash` is missing, the
   * document cannot be fetched or parsed, the SHA-256 hash mismatches, or the
   * document's `debtor` / `amount` fields do not match the on-chain invoice,
   * the oracle submits a rejecting verdict (`approved: false`).
   */
  private async performVerification(invoiceId: bigint) {
    console.log(`[Verifier] Starting verification for invoice ${invoiceId}...`);

    try {
      // 1. Fetch on-chain invoice details (with retry)
      const invoice = await retryWithBackoff(
        () => this.client.invoice.get(invoiceId),
        `invoice.get(${invoiceId})`,
      );
      console.log(`[Verifier] Invoice ${invoiceId} data:`, invoice);

      // 2. Fetch, hash-verify, parse, and field-validate the metadata document.
      // Fail closed on any missing URI/hash, fetch error, parse error, or mismatch.
      let verified: VerifiedDocumentResult;
      try {
        console.log(`[Verifier] Fetching and verifying document from ${invoice.metadata_uri || '<missing>'}...`);
        verified = await this.verifyDocument(invoice.metadata_uri ?? '', invoice.verification_hash, {
          debtor: invoice.debtor,
          amount: invoice.amount,
        });
      } catch (docError) {
        const reason = docError instanceof Error ? docError.message : String(docError);
        console.error(`[Verifier] Document verification rejected for invoice ${invoiceId}: ${reason}`);
        await this.submitVerdict(invoiceId, false, reason, invoice.verification_hash || '');
        return;
      }

      // Optional configured verification delay before on-chain submission
      if (this.config.autoVerifyDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.config.autoVerifyDelayMs));
      }

      // 3. Submit approving verdict (with retry)
      console.log(`[Verifier] Document verified for invoice ${invoiceId}; submitting approval...`);
      await this.submitVerdict(
        invoiceId,
        true,
        'Document verified: SHA-256 hash, debtor, and amount match on-chain invoice',
        verified.computedHash,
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

  /**
   * Fetches the metadata document behind `uri`, verifies its SHA-256 hash against
   * `expectedHash`, parses it as JSON, and validates `debtor` and `amount`
   * against the on-chain invoice fields. Throws on any failure (fail closed).
   */
  async verifyDocument(
    uri: string,
    expectedHash?: string,
    expectedInvoice?: ExpectedInvoiceFields,
  ): Promise<VerifiedDocumentResult> {
    const trimmedUri = typeof uri === 'string' ? uri.trim() : '';
    if (!trimmedUri) {
      throw new Error('Document verification failed: metadata_uri is empty');
    }

    const normalizedExpectedHash = normalizeExpectedHash(expectedHash);

    let fetchUrl: string;
    if (trimmedUri.startsWith('ipfs://')) {
      const ipfsPath = trimmedUri.slice('ipfs://'.length).trim();
      if (!ipfsPath) {
        throw new Error('Document verification failed: empty IPFS path in metadata_uri');
      }
      fetchUrl = `https://gateway.pinata.cloud/ipfs/${ipfsPath}`;
    } else if (trimmedUri.startsWith('ar://')) {
      const arweaveId = trimmedUri.slice('ar://'.length).trim();
      if (!arweaveId) {
        throw new Error('Document verification failed: empty Arweave ID in metadata_uri');
      }
      fetchUrl = `https://arweave.net/${arweaveId}`;
    } else if (trimmedUri.startsWith('https://')) {
      fetchUrl = trimmedUri;
    } else {
      throw new Error(`Document verification failed: unsupported URI scheme: ${trimmedUri}`);
    }

    const content = await this.fetchDocumentContent(fetchUrl);
    if (content.byteLength === 0) {
      throw new Error('Document verification failed: fetched document is empty');
    }

    const computedHash = await this.computeDocumentHash(content);
    if (!hashesEqual(computedHash, normalizedExpectedHash)) {
      throw new Error(
        `Document verification failed: hash mismatch (expected ${normalizedExpectedHash}, got ${computedHash})`,
      );
    }

    const document = this.parseInvoiceDocument(content);
    this.validateDocumentFields(document, expectedInvoice);

    return { computedHash, document };
  }

  private parseInvoiceDocument(content: ArrayBuffer): InvoiceDocument {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    } catch {
      throw new Error('Document verification failed: document is not valid UTF-8');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Document verification failed: document is not valid JSON');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Document verification failed: document root must be a JSON object');
    }

    return parsed as InvoiceDocument;
  }

  private validateDocumentFields(
    document: InvoiceDocument,
    expectedInvoice?: ExpectedInvoiceFields,
  ): void {
    // Validate debtor field presence and match against on-chain invoice
    if (typeof document.debtor !== 'string' || document.debtor.trim().length === 0) {
      throw new Error('Document verification failed: missing or invalid debtor field');
    }
    const docDebtor = document.debtor.trim();
    if (expectedInvoice?.debtor !== undefined) {
      if (typeof expectedInvoice.debtor !== 'string' || expectedInvoice.debtor.trim().length === 0) {
        throw new Error('Document verification failed: on-chain invoice debtor is missing');
      }
      const onChainDebtor = expectedInvoice.debtor.trim();
      if (docDebtor !== onChainDebtor) {
        throw new Error(
          `Document verification failed: debtor mismatch (expected "${onChainDebtor}", got "${docDebtor}")`,
        );
      }
    }

    // Validate amount field presence, positivity, and match against on-chain invoice
    const docAmount = parsePositiveBigInt(document.amount, 'amount field');
    if (expectedInvoice?.amount !== undefined) {
      const onChainAmount = parsePositiveBigInt(expectedInvoice.amount, 'on-chain invoice amount');
      if (docAmount !== onChainAmount) {
        throw new Error(
          `Document verification failed: amount mismatch (expected ${onChainAmount.toString()}, got ${docAmount.toString()})`,
        );
      }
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
        throw new Error(`Failed to fetch document (unreachable URI: ${url})`);
      }
      throw new Error(
        `Failed to fetch document at ${url}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async computeDocumentHash(content: ArrayBuffer): Promise<string> {
    const hashBuffer = await crypto.subtle.digest('SHA-256', content);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }
}
