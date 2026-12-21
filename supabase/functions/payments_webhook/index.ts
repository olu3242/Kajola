import { ApiError, createSupabaseClient, errorResponse, handleError, json, serve } from '../_shared.ts';

import { sandboxKey, verifyIntent } from '../payments/sandbox.ts';
import { matchesIntent } from '../payments/policy.ts';
import { verifyRefund, verifyTransfer } from '../marketplace-operations/finance.ts';

serve(async (req: Request) => {
  if (req.method !== 'POST') return errorResponse('Method not allowed', 405);

  try {
    const rawBody = await req.text();
    const signature = req.headers.get('x-paystack-signature') ?? '';
    await verifyWebhookSignature(rawBody, signature);
    return await handleWebhook(JSON.parse(rawBody));
  } catch (err) {
    return handleError(err);
  }
});

async function handleWebhook(body: any) {
  const supabase = createSupabaseClient();
  const event = String(body.event);
  if (['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(event)) {
    return json(await verifyTransfer(supabase, String(body.data?.reference)));
  }
  if (['refund.processed', 'refund.failed'].includes(event)) {
    return json(await verifyRefund(supabase, String(body.data?.id)));
  }
  if (event !== 'charge.success') return json({ ignored: true });
  const reference = body.data?.reference;
  if (typeof reference !== 'string' || !body.data?.id) throw new ApiError('Invalid payment reference', 400);
  const { data: payment, error } = await supabase.from('payments').select('*').eq('reference', reference).single();
  if (error || !payment) throw new ApiError('Unknown payment', 404);
  // Validate the event against the stored intent even on a repeated receipt.
  if (payment.provider !== 'paystack' || payment.metadata?.mode !== 'sandbox' || !matchesIntent(body.data, payment)) {
    throw new ApiError('Unmatched Paystack charge', 409);
  }
  const providerEventId = 'charge.success:' + String(body.data.id);
  const existing = await supabase.from('provider_events').select('status,provider_reference')
    .eq('provider', 'paystack').eq('provider_event_id', providerEventId).maybeSingle();
  if (existing.error) throw new ApiError('Receipt unavailable', 503);
  if (existing.data && existing.data.provider_reference !== reference) throw new ApiError('Receipt mismatch', 409);
  if (existing.data?.status === 'PROCESSED') return json({ success: true, cached: true });
  const proof = await verifyIntent(supabase, payment);
  const verifiedAmount = Number(proof.amount);
  const expectedAmount = Number(payment.amount_cents);
  if (
    !(verifiedAmount === expectedAmount && body.data.amount === verifiedAmount &&
      proof.currency === body.data.currency && String(proof.id) === String(body.data.id) && body.data.domain === 'test')
  ) {
    throw new ApiError('Unmatched Paystack charge', 409);
  }
  const receipt = await supabase.from('provider_events').upsert({
    provider: 'paystack',
    provider_event_id: providerEventId,
    event_type: event,
    provider_reference: reference,
    signature_valid: true,
    payload: proof,
    status: 'VERIFIED',
  }, { onConflict: 'provider,provider_event_id', ignoreDuplicates: true });
  if (receipt.error) throw new ApiError('Receipt persistence unavailable', 503);
  const result = await supabase.rpc('process_verified_payment', {
    target_payment_id: payment.id,
    target_provider_event_id: providerEventId,
    target_correlation_id: crypto.randomUUID(),
    verification_payload: proof,
  });
  if (result.error) throw new ApiError('Payment requires reconciliation', 503);
  return json({ success: true, verified: true, mode: 'sandbox', event_id: providerEventId });
}

async function verifyWebhookSignature(rawBody: string, signature: string) {
  const secret = sandboxKey();
  if (!signature) throw new ApiError('Webhook signature missing', 401);
  if (!/^[0-9a-f]{128}$/i.test(signature)) throw new ApiError('Invalid webhook signature', 401);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['verify'],
  );
  const bytes = new Uint8Array(signature.match(/.{2}/g)!.map((value) => Number.parseInt(value, 16)));
  const valid = await crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(rawBody));
  if (!valid) throw new ApiError('Invalid webhook signature', 401);
}
