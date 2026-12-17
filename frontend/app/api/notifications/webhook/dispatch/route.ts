import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);

  if (bufA.length !== bufB.length) {
    return false;
  }

  try {
    return crypto.subtle.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

const VALID_PRIORITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const MAX_MESSAGE_LENGTH = 1000;
const MAX_DATA_SIZE = 10000;

type AlertPayload = {
  type?: unknown;
  priority?: unknown;
  message?: unknown;
  timestamp?: unknown;
  data?: unknown;
};

function validateAlertPayload(body: AlertPayload): { valid: boolean; error?: string } {
  if (!body.priority || typeof body.priority !== 'string') {
    return { valid: false, error: 'priority is required and must be a string' };
  }

  if (!VALID_PRIORITIES.includes(body.priority)) {
    return { valid: false, error: `priority must be one of: ${VALID_PRIORITIES.join(', ')}` };
  }

  if (!body.type || typeof body.type !== 'string') {
    return { valid: false, error: 'type is required and must be a string' };
  }

  if (!body.message || typeof body.message !== 'string') {
    return { valid: false, error: 'message is required and must be a string' };
  }

  if (body.message.length > MAX_MESSAGE_LENGTH) {
    return { valid: false, error: `message must be ${MAX_MESSAGE_LENGTH} characters or less` };
  }

  let timestamp = Date.now();
  if (body.timestamp !== undefined && body.timestamp !== null) {
    if (typeof body.timestamp !== 'number') {
      return { valid: false, error: 'timestamp must be a number' };
    }
    timestamp = body.timestamp;
  }

  if (body.data !== undefined && body.data !== null) {
    if (typeof body.data !== 'object' || Array.isArray(body.data)) {
      return { valid: false, error: 'data must be an object' };
    }
    const dataStr = JSON.stringify(body.data);
    if (dataStr.length > MAX_DATA_SIZE) {
      return { valid: false, error: `data size must be ${MAX_DATA_SIZE} bytes or less` };
    }
  }

  return { valid: true };
}

export async function POST(request: Request) {
  const dispatchToken = process.env.NOTIFICATION_DISPATCH_TOKEN;
  const webhookUrl = process.env.ALERT_WEBHOOK_URL;

  if (!dispatchToken) {
    return NextResponse.json({ ok: false, error: 'Service not configured' }, { status: 503 });
  }

  if (!webhookUrl) {
    return NextResponse.json({ ok: false, error: 'Webhook not configured' }, { status: 503 });
  }

  const authHeader = request.headers.get('authorization') || '';
  const expectedAuth = `Bearer ${dispatchToken}`;

  if (!timingSafeEqual(authHeader, expectedAuth)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }

  let body: AlertPayload;
  try {
    body = (await request.json()) as AlertPayload;
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON' }, { status: 400 });
  }

  const validation = validateAlertPayload(body);
  if (!validation.valid) {
    return NextResponse.json({ ok: false, error: validation.error }, { status: 400 });
  }

  const timestamp = body.timestamp && typeof body.timestamp === 'number' ? body.timestamp : Date.now();
  let timeStr: string;
  try {
    timeStr = new Date(timestamp).toISOString();
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid timestamp' }, { status: 400 });
  }

  const payload = {
    text: `*${body.priority} ALERT: ${body.type}*`,
    attachments: [
      {
        color: body.priority === 'CRITICAL' ? '#ff0000' : '#ffa500',
        fields: [
          { title: 'Message', value: body.message, short: false },
          { title: 'Time', value: timeStr, short: true },
          { title: 'Context', value: JSON.stringify(body.data || {}), short: false },
        ],
      },
    ],
  };

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw new Error(`Webhook returned ${response.status}`);
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('[Webhook Dispatch] Failed:', error);
    return NextResponse.json(
      { ok: false, error: 'Webhook dispatch failed' },
      { status: 502 },
    );
  }
}
