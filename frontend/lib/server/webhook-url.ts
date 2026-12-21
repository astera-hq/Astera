import dns from 'dns/promises';

type LookupAll = (
  hostname: string,
  options: { all: true },
) => Promise<readonly { address: string; family: number }[]>;

// RFC 1918 private ranges, loopback, link-local, cloud metadata,
// unspecified, CGNAT (RFC 6598), and multicast. Applied to both IPv4 and
// (after decoding) IPv4-mapped IPv6.
const PRIVATE_IPV4_PATTERNS = [
  /^127\./,
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./,
  /^22[4-9]\./,
  /^23\d\./,
];

const PRIVATE_IPV6_PATTERNS = [
  /^::1$/,
  /^fc00:/i,
  /^fd00:/i,
  /^fe80:/i,
  /^ff00:/i,
];

const BLOCKED_HOSTNAMES = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

function decodeMappedIPv4(address: string): string | null {
  const match = address.match(/^::ffff:([0-9a-f]+):([0-9a-f]+)$/i);
  if (!match) return null;
  const high = parseInt(match[1]!, 16);
  const low = parseInt(match[2]!, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function isPrivateAddress(address: string, family: number): boolean {
  if (family === 4) return PRIVATE_IPV4_PATTERNS.some((pattern) => pattern.test(address));
  if (PRIVATE_IPV6_PATTERNS.some((pattern) => pattern.test(address))) return true;
  const mapped = decodeMappedIPv4(address);
  return mapped !== null && PRIVATE_IPV4_PATTERNS.some((pattern) => pattern.test(mapped));
}

/** Validate a webhook destination before making any outbound request. */
export async function isSafeWebhookUrl(
  rawUrl: string,
  lookup: LookupAll = (hostname, options) => dns.lookup(hostname, options),
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTNAMES.has(hostname)) return false;

  try {
    const addresses = await lookup(hostname, { all: true });
    return (
      addresses.length > 0 &&
      !addresses.some(({ address, family }) => isPrivateAddress(address, family))
    );
  } catch {
    // Fail closed when the destination cannot be resolved.
    return false;
  }
}

/** Get a validated address for a webhook URL after confirming it's safe. */
export async function validateAndGetAddress(
  rawUrl: string,
  lookup: LookupAll = (hostname, options) => dns.lookup(hostname, options),
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS URLs are allowed');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new Error('Blocked hostname');
  }

  try {
    const addresses = await lookup(hostname, { all: true });
    if (addresses.length === 0) {
      throw new Error('No addresses resolved');
    }

    const publicAddresses = addresses.filter(
      ({ address, family }) => !isPrivateAddress(address, family),
    );
    if (publicAddresses.length === 0) {
      throw new Error('No public addresses available');
    }

    return publicAddresses[0]!.address;
  } catch (e) {
    throw e instanceof Error ? e : new Error('Failed to resolve address');
  }
}
