import { markNonceUsed, isNonceUsed } from '@/lib/nonce-store';

describe('Nonce Store - TTL-based', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('marks a nonce as used', () => {
    const result = markNonceUsed('test-nonce');
    expect(result).toBe(true);
    expect(isNonceUsed('test-nonce')).toBe(true);
  });

  it('rejects marking the same nonce twice', () => {
    expect(markNonceUsed('test-nonce')).toBe(true);
    expect(markNonceUsed('test-nonce')).toBe(false);
  });

  it('automatically evicts nonces after TTL expires', () => {
    markNonceUsed('test-nonce');
    expect(isNonceUsed('test-nonce')).toBe(true);

    jest.advanceTimersByTime(600 * 1000);

    expect(isNonceUsed('test-nonce')).toBe(false);
  });

  it('allows reusing a nonce after TTL expires', () => {
    expect(markNonceUsed('test-nonce')).toBe(true);

    jest.advanceTimersByTime(600 * 1000);

    expect(markNonceUsed('test-nonce')).toBe(true);
  });

  it('tracks multiple nonces independently', () => {
    expect(markNonceUsed('nonce-1')).toBe(true);
    expect(markNonceUsed('nonce-2')).toBe(true);

    expect(isNonceUsed('nonce-1')).toBe(true);
    expect(isNonceUsed('nonce-2')).toBe(true);

    expect(markNonceUsed('nonce-1')).toBe(false);
    expect(markNonceUsed('nonce-2')).toBe(false);
  });
});
