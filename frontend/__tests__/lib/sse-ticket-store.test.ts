import { createTicket, consumeTicket } from '@/lib/sse/ticketStore';

describe('SSE Ticket Store - Single Use', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
    process.env.SEP10_JWT_SECRET = 'test-secret-key-for-tickets';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('creates a valid ticket', async () => {
    const result = await createTicket('account-id');
    expect(result).not.toBeNull();
    expect(result?.ticket).toBeDefined();
    expect(result?.expiresIn).toBe(30);
  });

  it('consumes a ticket successfully on first attempt', async () => {
    const createResult = await createTicket('test-account');
    expect(createResult).not.toBeNull();

    const account = await consumeTicket(createResult!.ticket);
    expect(account).toBe('test-account');
  });

  it('rejects the second consume of the same ticket', async () => {
    const createResult = await createTicket('test-account');
    expect(createResult).not.toBeNull();

    const ticket = createResult!.ticket;

    const firstConsume = await consumeTicket(ticket);
    expect(firstConsume).toBe('test-account');

    const secondConsume = await consumeTicket(ticket);
    expect(secondConsume).toBeNull();
  });

  it('rejects an invalid ticket', async () => {
    const account = await consumeTicket('invalid-token');
    expect(account).toBeNull();
  });

  it('rejects a modified ticket', async () => {
    const createResult = await createTicket('test-account');
    expect(createResult).not.toBeNull();

    const ticket = createResult!.ticket;
    const modifiedTicket = ticket.slice(0, -5) + 'xxxxx';

    const account = await consumeTicket(modifiedTicket);
    expect(account).toBeNull();
  });
});
