import { NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import { isSafeWebhookUrl, validateAndGetAddress } from '@/lib/server/webhook-url';
import { getSep10Secret, SEP10_AUDIENCE, SEP10_ISSUER, sep10Key } from '@/lib/sep10-jwt';
import { checkRateLimit, getClientIdentifier, getRateLimitHeaders } from '@/lib/rateLimiter';
import { getPreferences } from '@/lib/notificationPrefsStore';
import { Agent } from 'undici';

export const dynamic = 'force-dynamic';

const TIMEOUT_MS = 6000;
const JWT_SECRET = getSep10Secret();

async function authenticateRequest(request: Request): Promise<string | null> {
  if (!JWT_SECRET) return null;

  const auth = request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;

  try {
    const { payload } = await jwtVerify(m[1]!, sep10Key(JWT_SECRET), {
      issuer: SEP10_ISSUER,
      audience: SEP10_AUDIENCE,
    });
    return (payload.sub as string) || null;
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  const account = await authenticateRequest(req);
  if (!account) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  const clientIdentifier = getClientIdentifier(req);
  const accountIdentifier = `account:${account}`;

  const ipRateLimitResult = checkRateLimit(clientIdentifier, { maxRequests: 5, windowMs: 60_000 });
  const accountRateLimitResult = checkRateLimit(accountIdentifier, { maxRequests: 5, windowMs: 60_000 });

  if (!ipRateLimitResult.allowed || !accountRateLimitResult.allowed) {
    const result = !ipRateLimitResult.allowed ? ipRateLimitResult : accountRateLimitResult;
    return NextResponse.json(
      { ok: false, error: 'Too many requests' },
      { status: 429, headers: getRateLimitHeaders(result) },
    );
  }

  const prefs = await getPreferences(account);
  if (!prefs?.webhook?.enabled || !prefs.webhook.url) {
    return NextResponse.json(
      { ok: false, error: 'Webhook not configured in preferences' },
      { status: 400 },
    );
  }

  const webhookUrl = prefs.webhook.url;

  if (!(await isSafeWebhookUrl(webhookUrl))) {
    return NextResponse.json({ ok: false, error: 'Invalid webhook URL' }, { status: 400 });
  }

  let resolvedAddress: string;
  try {
    resolvedAddress = await validateAndGetAddress(webhookUrl);
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid webhook URL' }, { status: 400 });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const payload = {
      event: 'TEST_WEBHOOK',
      message: 'This is a test webhook from Astera (notification settings).',
      timestamp: new Date().toISOString(),
      data: {
        exampleAlert: {
          type: 'INVOICE_FUNDED',
          priority: 'MEDIUM',
          message: 'Invoice #123 has been funded for 2500 USDC.',
        },
      },
    };

    const parsed = new URL(webhookUrl);
    const agent = new Agent({
      connect: {
        lookup: async (hostname, options, callback) => {
          if (options.all) {
            callback(null, [{ address: resolvedAddress, family: 4 }]);
          } else {
            callback(null, resolvedAddress, 4);
          }
        },
      },
    });

    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
      redirect: 'error',
      dispatcher: agent,
    });

    if (!res.ok) {
      return NextResponse.json(
        { ok: false, error: `Webhook responded with HTTP ${res.status}` },
        { status: 502 },
      );
    }

    return NextResponse.json({ ok: true }, { headers: getRateLimitHeaders(accountRateLimitResult) });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : 'Webhook request failed';
    return NextResponse.json({ ok: false, error: msg }, { status: 502 });
  } finally {
    clearTimeout(timer);
  }
}
