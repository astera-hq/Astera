import { POST } from '@/app/api/notifications/webhook/dispatch/route';

describe('/api/notifications/webhook/dispatch', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
    process.env.NOTIFICATION_DISPATCH_TOKEN = 'test-token';
    process.env.ALERT_WEBHOOK_URL = 'https://example.com/webhook';

    global.fetch = jest.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ ok: true }))),
    );
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('Authentication', () => {
    it('rejects requests without authorization header', async () => {
      const request = new Request('http://localhost/api/notifications/webhook/dispatch', {
        method: 'POST',
        body: JSON.stringify({
          type: 'test',
          priority: 'HIGH',
          message: 'Test message',
          timestamp: Date.now(),
        }),
      });

      const response = await POST(request);
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error).toBe('Unauthorized');
    });

    it('rejects requests with invalid token', async () => {
      const request = new Request('http://localhost/api/notifications/webhook/dispatch', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer invalid-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'test',
          priority: 'HIGH',
          message: 'Test message',
          timestamp: Date.now(),
        }),
      });

      const response = await POST(request);
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error).toBe('Unauthorized');
    });

    it('accepts requests with valid token', async () => {
      const request = new Request('http://localhost/api/notifications/webhook/dispatch', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer test-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'test',
          priority: 'HIGH',
          message: 'Test message',
          timestamp: Date.now(),
        }),
      });

      const response = await POST(request);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.ok).toBe(true);
    });
  });

  describe('Payload validation', () => {
    const validRequest = (overrides: Record<string, unknown> = {}) =>
      new Request('http://localhost/api/notifications/webhook/dispatch', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer test-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type: 'test',
          priority: 'HIGH',
          message: 'Test message',
          timestamp: Date.now(),
          ...overrides,
        }),
      });

    it('rejects missing priority', async () => {
      const request = validRequest({ priority: undefined });
      const response = await POST(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain('priority');
    });

    it('rejects invalid priority', async () => {
      const request = validRequest({ priority: 'INVALID' });
      const response = await POST(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain('CRITICAL');
    });

    it('rejects missing type', async () => {
      const request = validRequest({ type: undefined });
      const response = await POST(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain('type');
    });

    it('rejects missing message', async () => {
      const request = validRequest({ message: undefined });
      const response = await POST(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain('message');
    });

    it('rejects overly long message', async () => {
      const request = validRequest({ message: 'x'.repeat(1001) });
      const response = await POST(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain('1000 characters');
    });

    it('rejects overly large data', async () => {
      const request = validRequest({ data: { x: 'y'.repeat(10001) } });
      const response = await POST(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain('size');
    });

    it('defaults timestamp to now when omitted', async () => {
      const request = validRequest({ timestamp: undefined });
      const response = await POST(request);
      expect(response.status).toBe(200);
    });

    it('rejects invalid timestamp', async () => {
      const request = validRequest({ timestamp: 'not-a-number' });
      const response = await POST(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error).toContain('timestamp');
    });
  });
});
