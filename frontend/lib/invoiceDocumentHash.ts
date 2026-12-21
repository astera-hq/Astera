export interface InvoiceTermsForHash {
  debtor: string;
  amountStroops: bigint;
  dueTimestamp: number;
  description: string;
  metadataUri?: string;
}

/**
 * SHA-256 (hex) of the invoice terms in a fixed field order. Stored as the
 * invoice's document hash so the on-chain record commits to these terms.
 */
export async function hashInvoiceTerms(terms: InvoiceTermsForHash): Promise<string> {
  const canonical = JSON.stringify({
    debtor: terms.debtor,
    amount: terms.amountStroops.toString(),
    dueTimestamp: terms.dueTimestamp,
    description: terms.description,
    metadataUri: terms.metadataUri ?? null,
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
