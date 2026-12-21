import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkout, sandboxReadiness } from '../../supabase/functions/payments/sandbox';
import { checkoutReadiness } from '../../apps/web/app/api/readiness/payment';

vi.mock('../../supabase/functions/_shared.ts', () => ({
  ApiError: class extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
  json: (body: unknown, status = 200) => Response.json(body, { status }),
  createSupabaseClient: vi.fn(),
}));

const ref = 'a'.repeat(20);
const url = `https://${ref}.supabase.co`;
const callback = 'https://preview-example.vercel.app/payment/callback';
const config = {
  KAJOLA_RUNTIME_MODE: 'sandbox', KAJOLA_PAYSTACK_SANDBOX_ENABLED: 'true',
  PAYSTACK_SECRET_KEY: 'sk_test_fixture', PAYSTACK_PUBLIC_KEY: 'pk_test_fixture',
  KAJOLA_TRANSACTION_LIMIT_KOBO: '500000', WEB_PAYMENT_CALLBACK_URL: callback,
  FLOW_WORKER_TOKEN: 'worker-fixture', SUPABASE_URL: url, NEXT_PUBLIC_SUPABASE_URL: url,
  SUPABASE_FUNCTIONS_URL: url + '/functions/v1', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-fixture',
  NODE_ENV: 'test', VERCEL_ENV: 'preview', VERCEL_PROJECT_ID: 'prj_fixture',
  VERCEL_GIT_COMMIT_SHA: 'b'.repeat(40), VERCEL_URL: 'preview-example.vercel.app',
  KAJOLA_APPROVED_STAGE_REF: ref,
} as const;
const proof = { amount: 100, id: 345, reference: 'kj-existing', domain: 'test', currency: 'NGN', status: 'success' };
const customer = { role: 'client', sub: 'customer', tenant_id: 'pilot' };
const provider = vi.fn();
function edgeEnv(env: Record<string, string>) {
  vi.stubGlobal('Deno', { env: { get: (key: string) => env[key] } });
}
beforeEach(() => {
  edgeEnv(config);
  vi.stubGlobal('fetch', provider.mockReset());
});
afterEach(() => vi.unstubAllGlobals());

function simulate(newIntent = false) {
  const query = {
    select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), update: vi.fn().mockReturnThis(),
    upsert: vi.fn().mockResolvedValue({ error: null }),
    single: vi.fn().mockResolvedValueOnce({ data: { email: 'customer@example.invalid' } })
      .mockResolvedValue({ error: 'write unavailable' }),
    maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'payment' } }),
  };
  const db = {
    from: vi.fn(() => query),
    rpc: vi.fn((name, args) => name === 'pilot_payment_intent' ? { data: {
      id: 'payment', status: 'initialized', provider: 'paystack', metadata: { mode: 'sandbox' },
      amount_cents: 100, currency: 'NGN', checkout_url: null,
      reference: newIntent ? args.new_reference : proof.reference,
    } } : { data: { cached: false } }),
  };
  const attempt = (purpose = 'DEPOSIT') => checkout(db as never, customer, 'booking', purpose, 'card', 100);
  return { query, db, attempt };
}

describe('orphaned checkout recovery with synthetic provider responses only', () => {
  it.each(['timeout', 'save failure'])('preserves the proposed reference on %s', async (reason) => {
    const { db, attempt } = simulate(true);
    provider.mockImplementationOnce((_url, init) => {
      if (reason === 'timeout') throw new Error('timeout');
      return Response.json({ status: true, data: { reference: JSON.parse(init.body).reference,
        authorization_url: 'https://checkout.paystack.com/fixture' } });
    });
    const response = await attempt();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reference: db.rpc.mock.calls[0][1].new_reference,
      code: 'CHECKOUT_VERIFICATION_REQUIRED' });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it.each(['DEPOSIT', 'BALANCE', 'TIP'])('reconciles a %s only after an explicit retry', async (purpose) => {
    const { db, attempt } = simulate();
    provider.mockResolvedValueOnce(Response.json({ status: true, data: proof }));
    const response = await attempt(purpose);
    expect(await response.json()).toMatchObject({ reconciled: true,
      authorization_url: callback + '?bookingId=booking&reference=kj-existing' });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith('https://api.paystack.co/transaction/verify/kj-existing',
      expect.objectContaining({ method: 'GET' }));
    expect(db.rpc).toHaveBeenCalledWith('process_verified_payment', expect.objectContaining({ verification_payload: proof }));
  });

  it.each(['abandoned', 'failed'])('permits a future checkout only on bound %s evidence', async (status) => {
    const { query, attempt } = simulate();
    provider.mockResolvedValueOnce(Response.json({ status: true, data: { ...proof, status } }));
    expect((await attempt()).status).toBe(402);
    expect(query.update).toHaveBeenCalledWith({ status: 'failed', verification_state: 'FAILED', checkout_url: null });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('retains ambiguous, absent, mismatched and concurrently confirmed references', async () => {
    for (const change of [null, { domain: 'live' }, { reference: 'other' }, { id: null },
      { amount: 101 }, { status: 'pending' }, { currency: 'USD' }, {}]) {
      const { query, attempt } = simulate();
      query.maybeSingle.mockResolvedValueOnce({ data: null });
      provider.mockResolvedValueOnce(change ? Response.json({ status: true,
        data: { ...proof, status: 'failed', ...change } }) : new Response(null, { status: 404 }));
      const res = await attempt();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ reference: proof.reference, code: 'CHECKOUT_VERIFICATION_REQUIRED' });
      if (!change || Object.keys(change).length) expect(query.update).not.toHaveBeenCalled();
    }
    expect(provider.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
  });
});

describe('checkout configuration provenance', () => {
  it('probes the protected Edge handler on the approved project without contacting Paystack', async () => {
    expect(() => sandboxReadiness(new Request(url))).toThrow('Not found');
    const probe = vi.fn((path, options) => Promise.resolve(sandboxReadiness(new Request(path, options))));
    expect(await checkoutReadiness(config, probe)).toBe('READY');
    expect(probe).toHaveBeenCalledWith(url + '/functions/v1/payments/readiness', expect.objectContaining({ redirect: 'error' }));
    for (const changes of [{ KAJOLA_TRANSACTION_LIMIT_KOBO: '' }, { KAJOLA_PAYSTACK_SANDBOX_ENABLED: 'false' },
      { PAYSTACK_SECRET_KEY: 'sk_live_fixture' }, { SUPABASE_URL: 'https://other.invalid' },
      { WEB_PAYMENT_CALLBACK_URL: 'https://other.invalid/payment/callback' },
      { WEB_PAYMENT_CALLBACK_URL: 'https://person@preview-example.vercel.app/payment/callback' }]) {
      edgeEnv({ ...config, ...changes });
      expect(await checkoutReadiness(config, probe)).not.toBe('READY');
    }
    expect(provider).not.toHaveBeenCalled();
  });

  it('blocks absent or inconsistent provenance before contacting functions', async () => {
    for (const changes of [{ VERCEL_GIT_COMMIT_SHA: '' }, { DEPLOYMENT_SHA: 'a'.repeat(40) },
      { KAJOLA_APPROVED_STAGE_REF: '' }, { FLOW_WORKER_TOKEN: '' }, { PAYSTACK_PUBLIC_KEY: '' }]) {
      expect(await checkoutReadiness({ ...config, ...changes })).toBe('BLOCKED');
    }
    expect(provider).not.toHaveBeenCalled();
  });
});
