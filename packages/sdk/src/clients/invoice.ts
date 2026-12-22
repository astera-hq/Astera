import { Contract, TransactionBuilder, BASE_FEE, rpc as StellarRpc } from '@stellar/stellar-sdk';
import { BaseClient, nativeToScVal, scValToNative, Address, xdr } from './base';
import { Errors as InvoiceErrors } from '../generated/invoice';
import type { ClientConfig, Invoice, InvoiceMetadata, TransactionProgress } from '../types';
import type { Signer } from '../types';

export interface CreateInvoiceParams {
  signer: Signer;
  owner: string;
  debtor: string;
  amount: bigint;
  dueDate: number;
  description: string;
  verificationHash?: string;
  /** Document hash stored as the invoice verification hash; routes to create_invoice_with_metadata. */
  documentHash?: string;
  /** Optional ipfs://, ar:// or https:// metadata URI; routes to create_invoice_with_metadata. */
  metadataUri?: string;
  onProgress?: (progress: TransactionProgress) => void;
}

export interface VerifyInvoiceParams {
  signer: Signer;
  oracle: string;
  id: bigint | number;
  approved: boolean;
  reason: string;
  oracleHash: string;
  onProgress?: (progress: TransactionProgress) => void;
}

export class InvoiceClient extends BaseClient {
  protected override readonly errors = InvoiceErrors;

  constructor(config: ClientConfig) {
    super(config);
  }

  async getInvoice(id: bigint | number): Promise<Invoice> {
    const sim = await this.simulate('get_invoice', [
      nativeToScVal(id, { type: 'u64' }),
    ]);
    if (StellarRpc.Api.isSimulationError(sim)) {
      throw new Error(`Simulation failed: ${sim.error}`);
    }
    return scValToNative(sim.result!.retval) as Invoice;
  }

  /**
   * #987 — batch-read helper matching the on-chain get_multiple_invoices, so
   * consumers don't have to assemble the Vec<u64> call manually or fall back
   * to one RPC per id. Order of the returned array matches `ids`.
   */
  async getMultipleInvoices(ids: Array<bigint | number>): Promise<Invoice[]> {
    const sim = await this.simulate('get_multiple_invoices', [
      xdr.ScVal.scvVec(ids.map((id) => nativeToScVal(id, { type: 'u64' }))),
    ]);
    if (StellarRpc.Api.isSimulationError(sim)) {
      throw new Error(`Simulation failed: ${sim.error}`);
    }
    return scValToNative(sim.result!.retval) as Invoice[];
  }

  async getMetadata(id: bigint | number): Promise<InvoiceMetadata> {
    const sim = await this.simulate('get_metadata', [
      nativeToScVal(id, { type: 'u64' }),
    ]);
    if (StellarRpc.Api.isSimulationError(sim)) {
      throw new Error(`Simulation failed: ${sim.error}`);
    }
    const raw = scValToNative(sim.result!.retval) as Record<string, unknown>;
    const due = raw.due_date !== undefined ? Number(raw.due_date) : Number(raw.dueDate);
    return {
      name: raw.name as string,
      description: raw.description as string,
      image: raw.image as string,
      amount: BigInt(String(raw.amount)),
      debtor: raw.debtor as string,
      dueDate: due,
      status: raw.status as any,
      symbol: raw.symbol as string,
      decimals: Number(raw.decimals),
    };
  }

  async createInvoice(params: CreateInvoiceParams): Promise<string> {
    // Callers that pass no metadata keep the original call shape.
    if (params.metadataUri !== undefined || params.documentHash !== undefined) {
      return this.buildAndSendTx(
        params.owner,
        'create_invoice_with_metadata',
        [
          new Address(params.owner).toScVal(),
          nativeToScVal(params.debtor, { type: 'string' }),
          nativeToScVal(params.amount, { type: 'i128' }),
          nativeToScVal(params.dueDate, { type: 'u64' }),
          nativeToScVal(params.description, { type: 'string' }),
          nativeToScVal(params.documentHash || '', { type: 'string' }),
          params.metadataUri
            ? nativeToScVal(params.metadataUri, { type: 'string' })
            : xdr.ScVal.scvVoid(),
        ],
        params.onProgress,
      );
    }
    return this.buildAndSendTx(
      params.owner,
      'create_invoice',
      [
        new Address(params.owner).toScVal(),
        nativeToScVal(params.debtor, { type: 'string' }),
        nativeToScVal(params.amount, { type: 'i128' }),
        nativeToScVal(params.dueDate, { type: 'u64' }),
        nativeToScVal(params.description, { type: 'string' }),
        nativeToScVal(params.verificationHash || '', { type: 'string' }),
      ],
      params.onProgress,
    );
  }

  async verifyInvoice(params: VerifyInvoiceParams): Promise<string> {
    return this.buildAndSendTx(
      params.oracle,
      'verify_invoice',
      [
        nativeToScVal(params.id, { type: 'u64' }),
        new Address(params.oracle).toScVal(),
        nativeToScVal(params.approved, { type: 'bool' }),
        nativeToScVal(params.reason, { type: 'string' }),
        nativeToScVal(params.oracleHash, { type: 'string' }),
      ],
      params.onProgress,
    );
  }

  async requestExtension(params: {
    signer: Signer;
    requester: string;
    id: bigint | number;
    newDueDate: number;
    onProgress?: (progress: TransactionProgress) => void;
  }): Promise<string> {
    return this.buildAndSendTx(
      params.requester,
      'request_extension',
      [
        nativeToScVal(params.id, { type: 'u64' }),
        new Address(params.requester).toScVal(),
        nativeToScVal(params.newDueDate, { type: 'u64' }),
      ],
      params.onProgress,
    );
  }

  async approveExtension(params: {
    signer: Signer;
    approver: string;
    id: bigint | number;
    onProgress?: (progress: TransactionProgress) => void;
  }): Promise<string> {
    return this.buildAndSendTx(
      params.approver,
      'approve_extension',
      [
        nativeToScVal(params.id, { type: 'u64' }),
        new Address(params.approver).toScVal(),
      ],
      params.onProgress,
    );
  }

  async cancelInvoice(params: {
    signer: Signer;
    caller: string;
    id: bigint | number;
    onProgress?: (progress: TransactionProgress) => void;
  }): Promise<string> {
    return this.buildAndSendTx(
      params.caller,
      'cancel_invoice',
      [
        nativeToScVal(params.id, { type: 'u64' }),
        new Address(params.caller).toScVal(),
      ],
      params.onProgress,
    );
  }
}
