/** Values here are minor NGN units. No live provider path is enabled. */
export const CHECKOUT_METHODS = ['bank_transfer', 'card', 'payment_link'] as const;

export function sandboxConfigured(mode?: string, enabled?: string, key?: string) {
  return mode === 'sandbox' && enabled === 'true' && Boolean(key && /^sk_test_[a-zA-Z0-9]+$/.test(key));
}

export function validAmount(value: unknown, ceiling: number): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number.isSafeInteger(ceiling) &&
    Number(value) <= ceiling;
}

export function matchesIntent(
  data: Record<string, unknown> | undefined,
  expected: { reference: string; amount_cents: number; currency: string },
) {
  return data?.domain === 'test' &&
    data.reference === expected.reference && expected.currency === 'NGN' && data.currency === expected.currency &&
    validAmount(data.amount, Number.MAX_SAFE_INTEGER) && data.amount === Number(expected.amount_cents);
}

export function boundTransaction(
  data: Record<string, unknown> | undefined,
  expected: { reference: string; amount_cents: number; currency: string },
) {
  return data?.status === 'success' && matchesIntent(data, expected);
}

export function verifiedTransfer(
  data: Record<string, any>,
  expected: { amount: number; reference: string; recipient: string },
) {
  return data.domain === 'test' && data.currency === 'NGN' && data.reference === expected.reference &&
    data.recipient?.recipient_code === expected.recipient && data.amount === expected.amount &&
    validAmount(data.amount, Number.MAX_SAFE_INTEGER) && ['success', 'failed', 'reversed'].includes(data.status);
}
