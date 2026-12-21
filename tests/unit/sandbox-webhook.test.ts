import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const edge = vi.hoisted(() => ({
  handler: undefined as undefined | ((req: Request) => Promise<Response>),
  from: vi.fn(), rpc: vi.fn(), provider: vi.fn(),
}));
vi.mock('../../supabase/functions/_shared.ts', () => ({
  serve: (fn: typeof edge.handler) => { edge.handler = fn; },
  createSupabaseClient: () => edge,
  ApiError: class extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
  handleError: (e: Error & { status?: number }) => Response.json({ error:e.message }, { status:e.status ?? 500 }),
  json: Response.json.bind(Response),
  errorResponse: (message: string, status: number) => Response.json({ error:message }, { status }),
}));
import '../../supabase/functions/payments_webhook/index.ts';

const env: Record<string,string> = {
  KAJOLA_RUNTIME_MODE:'sandbox', KAJOLA_PAYSTACK_SANDBOX_ENABLED:'true', PAYSTACK_SECRET_KEY:'sk_test_localfixture',
};
const receipt = { id:71, reference:'kj-test', currency:'NGN', amount:30001, status:'success', domain:'test' };
const payment = { id:'synthetic', provider:'paystack', metadata:{mode:'sandbox'}, amount_cents:30001,
  currency:'NGN', reference:receipt.reference };
let processed: boolean;
const writes = vi.fn();

function deliver(data = receipt, sign = true) {
  const body = JSON.stringify({event:'charge.success',data});
  const signature = sign ? createHmac('sha512',env.PAYSTACK_SECRET_KEY).update(body).digest('hex') : '';
  return edge.handler!(new Request('https://fixture.invalid/payments_webhook',{
    method:'POST',headers:{'x-paystack-signature':signature},body,
  }));
}

beforeEach(() => {
  processed = false;
  vi.clearAllMocks();
  vi.stubGlobal('fetch',edge.provider);
  vi.stubGlobal('Deno',{ env:{ get:(key:string)=>env[key] } });
  edge.from.mockImplementation((table:string) => {
    const query = { select:()=>query, eq:()=>query,
      single:async()=>({data:table === 'payments' ? payment : null}),
      maybeSingle:async()=>({data:processed ? {status:'PROCESSED',provider_reference:receipt.reference} : null}),
      upsert:writes,
    };
    return query;
  });
  writes.mockResolvedValue({});
  edge.rpc.mockImplementation(async()=>{ processed = true; return {}; });
  edge.provider.mockImplementation(async()=>Response.json({status:true,data:receipt}));
});
afterEach(()=>vi.unstubAllGlobals());

describe('Paystack webhook handler with synthetic signatures, provider and repository', () => {
  it('requires the signature before consulting storage',async()=>{
    expect((await deliver(receipt,false)).status).toBe(401);
    expect(edge.from).not.toHaveBeenCalled();
    expect(edge.provider).not.toHaveBeenCalled();
  });
  it('rechecks the receipt, records a single command and rejects a conflicting replay',async()=>{
    expect((await deliver()).status).toBe(200);
    expect(await (await deliver()).json()).toMatchObject({cached:true});
    expect((await deliver({...receipt, amount:30000})).status).toBe(409);
    expect(edge.provider).toHaveBeenCalledTimes(1);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(edge.rpc).toHaveBeenCalledTimes(1);
    expect(edge.rpc).toHaveBeenCalledWith('process_verified_payment',expect.objectContaining({
      target_payment_id:payment.id, target_provider_event_id:'charge.success:71', verification_payload:receipt,
    }));
  });
  it('allows safe redelivery after provider or receipt persistence outages',async()=>{
    edge.provider.mockRejectedValueOnce(new Error('synthetic outage'));
    writes.mockResolvedValueOnce({error:'synthetic storage outage'});
    expect((await deliver()).status).toBe(503);
    expect((await deliver()).status).toBe(503);
    expect(edge.rpc).not.toHaveBeenCalled();
    expect((await deliver()).status).toBe(200);
    expect(edge.rpc).toHaveBeenCalledTimes(1);
  });
  it('withholds the financial command when provider transaction IDs differ',async()=>{
    expect((await deliver({...receipt,id:72})).status).toBe(409);
    expect(edge.rpc).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });
});
