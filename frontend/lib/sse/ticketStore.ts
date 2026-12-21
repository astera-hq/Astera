import { SignJWT, jwtVerify } from 'jose';

const TICKET_TTL_SECONDS = 30;
const consumedJtis = new Map<string, { expiresAt: number; timeout: NodeJS.Timeout }>();

function getTicketSecret(): Uint8Array | null {
  const secret = process.env.SEP10_JWT_SECRET;
  if (!secret) return null;
  return new TextEncoder().encode(secret);
}

function cleanupJti(jti: string) {
  const entry = consumedJtis.get(jti);
  if (entry) {
    clearTimeout(entry.timeout);
    consumedJtis.delete(jti);
  }
}

function markJtiAsConsumed(jti: string): boolean {
  if (consumedJtis.has(jti)) return false;

  const expiresAt = Date.now() + TICKET_TTL_SECONDS * 1000;
  const timeout = setTimeout(() => cleanupJti(jti), TICKET_TTL_SECONDS * 1000);

  consumedJtis.set(jti, { expiresAt, timeout });
  return true;
}

export async function createTicket(account: string): Promise<{ ticket: string; expiresIn: number } | null> {
  const secret = getTicketSecret();
  if (!secret) return null;

  const now = Math.floor(Date.now() / 1000);
  const exp = now + TICKET_TTL_SECONDS;

  const ticket = await new SignJWT({ sub: account })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience('sse')
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(secret);

  return { ticket, expiresIn: TICKET_TTL_SECONDS };
}

export async function consumeTicket(ticket: string): Promise<string | null> {
  const secret = getTicketSecret();
  if (!secret) return null;

  try {
    const { payload } = await jwtVerify(ticket, secret, {
      audience: 'sse',
    });

    const jti = payload.jti as string | undefined;
    if (!jti) return null;

    if (!markJtiAsConsumed(jti)) {
      return null;
    }

    return payload.sub || null;
  } catch {
    return null;
  }
}

export async function validateTicket(ticket: string): Promise<string | null> {
  const secret = getTicketSecret();
  if (!secret) return null;

  try {
    const { payload } = await jwtVerify(ticket, secret, {
      audience: 'sse',
    });
    return payload.sub || null;
  } catch {
    return null;
  }
}
