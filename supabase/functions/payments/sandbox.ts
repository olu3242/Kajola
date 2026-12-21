import { ApiError, createSupabaseClient, json } from '../_shared.ts';
import { boundTransaction, CHECKOUT_METHODS, sandboxConfigured, validAmount } from './policy.ts';

export type DB = ReturnType<typeof createSupabaseClient>;

export function sandboxKey() {
  const key = Deno.env.get('PAYSTACK_SECRET_KEY');
  if (!sandboxConfigured(Deno.env.get('KAJOLA_RUNTIME_MODE'), Deno.env.get('KAJOLA_PAYSTACK_SANDBOX_ENABLED'), key)) {
    throw new ApiError('PAYSTACK_SANDBOX_DISABLED', 503);
  }
  return key!;
}

export function limit() {
  const ceiling = Number(Deno.env.get('KAJOLA_TRANSACTION_LIMIT_KOBO'));
  if (!validAmount(ceiling, Number.MAX_SAFE_INTEGER)) throw new ApiError('TRANSACTION_LIMIT_UNAVAILABLE', 503);
  return ceiling;
}

export async function paystack(path: string, body?: object) {
  const key = sandboxKey();
  try {
    const response = await fetch('https://api.paystack.co' + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok || result.status !== true || !result.data) throw new Error('Unavailable');
    return result.data;
  } catch {
    // A timeout, 5xx or unavailable result is never terminal evidence.
    throw new ApiError('PAYSTACK_VERIFICATION_REQUIRED', 503);
  }
}

export async function checkout(db: DB, auth: any, bookingId: string, purpose: string, method: string, amount: number) {
  sandboxKey();
  if (auth.role !== 'client') throw new ApiError('Forbidden', 403);
  if (!CHECKOUT_METHODS.some((m) => m === method) || !validAmount(amount, limit())) {
    throw new ApiError('Invalid method or amount', 409);
  }
  const callback = Deno.env.get('WEB_PAYMENT_CALLBACK_URL');
  if (!callback?.startsWith('https://')) throw new ApiError('CALLBACK_UNAVAILABLE', 503);
  const { data: customer, error: customerError } = await db.from('users').select('email')
    .eq('id', auth.sub).eq('tenant_id', auth.tenant_id).eq('is_active', true).single();
  if (customerError || !customer?.email) throw new ApiError('Email required for checkout', 409);
  const proposed = 'kj-' + crypto.randomUUID();
  const { data, error } = await db.rpc('pilot_payment_intent', {
    target_booking: bookingId,
    target_customer: auth.sub,
    target_purpose: purpose,
    target_method: method,
    requested_amount: amount,
    ceiling_kobo: limit(),
    new_reference: proposed,
  });
  const payment = Array.isArray(data) ? data[0] : data;
  if (error || !payment) throw new ApiError('Payment is unavailable or an earlier attempt is pending', 409);
  const reference = payment.reference;
  let link = payment.checkout_url;
  if (reference === proposed) {
    const url = new URL(callback);
    url.searchParams.set('bookingId', bookingId);
    url.searchParams.set('reference', reference);
    const result = await paystack('/transaction/initialize', {
      reference,
      amount: payment.amount_cents,
      currency: 'NGN',
      email: customer.email,
      callback_url: url.href,
      channels: method === 'payment_link' ? ['card', 'bank_transfer'] : [method],
      metadata: JSON.stringify({ booking_id: bookingId, purpose }),
    });
    link = result.authorization_url;
    if (
      result.reference !== reference || typeof link !== 'string' || !link.startsWith('https://checkout.paystack.com/')
    ) {
      throw new ApiError('Invalid checkout response', 502);
    }
    const saved = await db.from('payments').update({ checkout_url: link }).eq('id', payment.id)
      .eq('status', 'initialized').select('id').single();
    if (saved.error) throw new ApiError('Checkout already completed or awaiting reconciliation', 409);
  }
  if (!link) return json({ reference, error: 'Previous checkout is pending verification' }, 409);
  return json({
    payment: { id: payment.id, purpose, amount_cents: amount, status: payment.status },
    reference,
    authorization_url: link,
    payment_url: link,
    mode: 'sandbox',
  }, 201);
}

export async function verifyIntent(db: DB, payment: any) {
  if (payment.provider !== 'paystack' || payment.metadata?.mode !== 'sandbox') {
    throw new ApiError('Payment mode mismatch', 409);
  }
  const data = await paystack('/transaction/verify/' + encodeURIComponent(payment.reference));
  const { reference, domain, currency, status, amount, id } = data;
  if (!boundTransaction(data, payment) || !id) {
    if (
      domain === 'test' && reference === payment.reference && currency === payment.currency &&
      amount === Number(payment.amount_cents) && ['abandoned', 'failed'].includes(status)
    ) {
      const result = await db.from('payments').update({
        status: 'failed',
        verification_state: 'FAILED',
        checkout_url: null,
      })
        .eq('id', payment.id).eq('status', 'initialized');
      if (result.error) throw new ApiError('Payment verification unavailable', 503);
      throw new ApiError('Payment failed', 402);
    }
    if (status === 'success' || status === 'reversed' || payment.status === 'successful') {
      const type = currency !== payment.currency
        ? 'CURRENCY_MISMATCH'
        : amount !== Number(payment.amount_cents)
        ? 'AMOUNT_MISMATCH'
        : 'INTERNAL_CONFIRMATION_MISSING_PROOF';
      const mismatch = await db.from('reconciliation_exceptions').upsert({
        tenant_id: payment.tenant_id,
        booking_id: payment.booking_id,
        payment_id: payment.id,
        exception_type: type,
        correlation_id: crypto.randomUUID(),
        idempotency_key: `reconcile:${payment.id}:${type}`,
        internal_evidence: { amount: payment.amount_cents, currency: payment.currency },
        external_evidence: { amount, currency, status },
      }, { onConflict: 'idempotency_key', ignoreDuplicates: true });
      const held = await db.from('bookings').update({ risk_state: 'HELD', reconciliation_state: 'EXCEPTION' })
        .eq('id', payment.booking_id);
      if (mismatch.error || held.error) throw new ApiError('Reconciliation unavailable', 503);
      throw new ApiError('Payment under review', 409);
    }
    throw new ApiError('Payment confirmation is pending', 503);
  }
  return { reference, domain, currency, status, amount, id };
}

export async function reconcileIntent(db: DB, payment: any) {
  const proof = await verifyIntent(db, payment);
  const receipt = 'server:' + payment.id;
  const recorded = await db.from('provider_events').upsert({
    provider: 'paystack',
    provider_event_id: receipt,
    event_type: 'server.verify.success',
    provider_reference: payment.reference,
    signature_valid: true,
    payload: proof,
    status: 'VERIFIED',
  }, { onConflict: 'provider,provider_event_id', ignoreDuplicates: true });
  if (recorded.error) throw new ApiError('Could not persist verification', 503);
  const { data, error } = await db.rpc('process_verified_payment', {
    target_payment_id: payment.id,
    target_provider_event_id: receipt,
    target_correlation_id: crypto.randomUUID(),
    verification_payload: proof,
  });
  if (error) throw new ApiError('Payment requires reconciliation', 503);
  return data;
}
