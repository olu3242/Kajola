import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  boundTransaction,
  sandboxConfigured,
  validAmount,
  verifiedTransfer,
} from '../../supabase/functions/payments/policy';
import { paystack, verifyIntent } from '../../supabase/functions/payments/sandbox';
import { runFinance } from '../../supabase/functions/marketplace-operations/finance';
import { classifyAgentAction } from '../../apps/web/lib/marketplace-operations';

vi.mock('../../supabase/functions/_shared.ts', () => ({
  ApiError: class extends Error {
    constructor(message: string, readonly status: number) {
      super(message);
    }
  },
  json: vi.fn(),
  createSupabaseClient: vi.fn(),
}));

const sandbox = {
  KAJOLA_RUNTIME_MODE: 'sandbox',
  KAJOLA_PAYSTACK_SANDBOX_ENABLED: 'true',
  PAYSTACK_SECRET_KEY: 'sk_test_fixture',
  KAJOLA_TRANSACTION_LIMIT_KOBO: '500000',
  KAJOLA_SANDBOX_TRANSFERS_ENABLED: 'true',
  KAJOLA_SANDBOX_RECIPIENT_CODE: 'RCP_fixture',
};
const proof = { id: 100, amount: 30001, reference: 'kj-1', domain: 'test', status: 'success', currency: 'NGN' };
const intent = {
  id: '1',
  amount_cents: 30001,
  reference: 'kj-1',
  currency: 'NGN',
  provider: 'paystack',
  metadata: { mode: 'sandbox' },
};
const transfer = { reference: 'kj-1-1', amount: 95001, recipient: 'RCP_fixture' };

function setup(changes: Record<string, string> = {}) {
  const config: Record<string, string> = { ...sandbox, ...changes };
  vi.stubGlobal('Deno', { env: { get: (key: string) => config[key] } });
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  return request;
}
afterEach(() => vi.unstubAllGlobals());

describe('pilot payment policy and real adapter boundaries with synthetic provider replies', () => {
  it('requires explicit sandbox mode, opt-in and a test-only key before making requests', async () => {
    expect(sandboxConfigured('sandbox', 'true', 'sk_test_fixture')).toBe(true);
    for (
      const values of [
        { KAJOLA_RUNTIME_MODE: 'production' },
        { KAJOLA_PAYSTACK_SANDBOX_ENABLED: 'false' },
        { PAYSTACK_SECRET_KEY: 'sk_live_fixture' },
        { PAYSTACK_SECRET_KEY: '' },
      ]
    ) {
      const request = setup(values);
      await expect(paystack('/transaction/initialize', {})).rejects.toMatchObject({ status: 503 });
      expect(request).not.toHaveBeenCalled();
    }
  });
  it('requires exact external verification in minor NGN units', () => {
    expect(boundTransaction(proof, intent)).toBe(true);
    for (const value of [0, -1, NaN, 123.45, '30001', Number.MAX_SAFE_INTEGER + 1, 500001]) {
      expect(validAmount(value, 500000)).toBe(false);
    }
    for (
      const change of [{ currency: 'USD' }, { domain: 'live' }, { reference: 'another' }, { status: 'pending' }, {
        amount: 30000,
      }, { amount: undefined }]
    ) {
      expect(boundTransaction({ ...proof, ...change }, intent)).toBe(false);
    }
  });
  it('keeps unknown results pending and verifies via GET without accepting redirect claims', async () => {
    const request = setup();
    request.mockResolvedValueOnce(Response.json({ status: true, data: { ...proof, status: 'pending' } }))
      .mockResolvedValueOnce(Response.json({ status: true, data: proof }));
    const db = { from: vi.fn() };
    await expect(verifyIntent(db as never, intent)).rejects.toMatchObject({ status: 503 });
    expect(db.from).not.toHaveBeenCalled();
    await expect(verifyIntent(db as never, intent)).resolves.toMatchObject(proof);
    expect(request).toHaveBeenCalledWith(
      'https://api.paystack.co/transaction/verify/kj-1',
      expect.objectContaining({ method: 'GET' }),
    );
  });
  it('checks transfer recipient, reference, amount, currency, status and provider domain', () => {
    const reply = {
      ...transfer,
      domain: 'test',
      currency: 'NGN',
      status: 'success',
      recipient: { recipient_code: 'RCP_fixture' },
    };
    expect(verifiedTransfer(reply, transfer)).toBe(true);
    for (
      const change of [{ domain: 'live' }, { recipient: null }, { amount: 95000 }, { reference: 'wrong' }, {
        status: 'pending',
      }]
    ) {
      expect(verifiedTransfer({ ...reply, ...change }, transfer)).toBe(false);
    }
  });
  it('will not reissue a refund after an ambiguous dispatch', async () => {
    const request = setup();
    const db = {
      rpc: vi.fn().mockResolvedValue({
        data: { kind: 'refund', id: 'r1', amount: 5000, dispatch: false, reference: null },
      }),
    };
    await expect(runFinance(db as never, 'b1')).rejects.toMatchObject({ status: 409 });
    expect(request).not.toHaveBeenCalled();
  });
  it('verifies an in-flight transfer without making another POST', async () => {
    const request = setup().mockResolvedValue(Response.json({
      status: true,
      data: {
        ...transfer,
        domain: 'test',
        currency: 'NGN',
        status: 'success',
        recipient: { recipient_code: transfer.recipient },
      },
    }));
    const db = {
      rpc: vi.fn().mockResolvedValueOnce({ data: { ...transfer, kind: 'transfer', dispatch: false } })
        .mockResolvedValueOnce({ error: null }),
      from: () => ({
        select: () => ({
          eq: () => ({ single: () => ({ data: { id: 's1', amount: transfer.amount, attempts: 1 } }) }),
        }),
      }),
    };
    await expect(runFinance(db as never, 'b1')).resolves.toMatchObject({ status: 'success', mode: 'sandbox' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      'https://api.paystack.co/transfer/verify/kj-1-1',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(db.rpc).toHaveBeenLastCalledWith(
      'finish_settlement_attempt',
      expect.objectContaining({ target_succeeded: true }),
    );
  });
  it('fails closed for unknown agent operations', () => {
    expect(classifyAgentAction('custom.payout')).toBe('FORBIDDEN');
    expect(classifyAgentAction('payment.explain')).toBe('AUTO_EXECUTE');
  });
});
