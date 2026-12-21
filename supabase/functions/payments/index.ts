import {
  ApiError,
  authenticateRequest,
  createSupabaseClient,
  errorResponse,
  handleError,
  json,
  serve,
} from '../_shared.ts';

import { checkout, type DB, reconcileIntent, sandboxReadiness } from './sandbox.ts';

serve(async (req: Request) => {
  try {
    const path = new URL(req.url).pathname;
    const segments = path.split('/').filter(Boolean);

    if (req.method === 'GET' && path === '/payments/readiness') return sandboxReadiness(req);

    if (req.method === 'GET' && segments[1] === 'history') {
      const auth = await authenticateRequest(req);
      return await handleHistory(createSupabaseClient(), auth);
    }

    if (req.method === 'POST' && segments.length === 1) {
      const auth = await authenticateRequest(req);
      return await initiatePayment(createSupabaseClient(), auth, await req.json());
    }

    if (req.method === 'POST' && segments[1] === 'verify') {
      const auth = await authenticateRequest(req);
      return await verifyPayment(createSupabaseClient(), auth, await req.json());
    }

    if (req.method === 'POST' && segments[1] === 'retry') {
      const auth = await authenticateRequest(req);
      return await initiatePayment(createSupabaseClient(), auth, await req.json());
    }

    return errorResponse('Method not allowed', 405);
  } catch (err) {
    return handleError(err);
  }
});

async function handleHistory(supabase: ReturnType<typeof createSupabaseClient>, auth: any) {
  let query = supabase.from('payments').select(
    'id,booking_id,amount_cents,purpose,payment_method,provider,reference,currency,status,paid_at,created_at, bookings!inner(client_id,user_id,tenant_id,payment_mode)',
  ).order('created_at', { ascending: false });
  if (auth.role === 'client') {
    query = query.eq('bookings.client_id', auth.sub).eq('tenant_id', auth.tenant_id);
  } else if (auth.role === 'tenant_admin') {
    query = query.eq('tenant_id', auth.tenant_id);
  } else {
    throw new ApiError('Forbidden', 403);
  }
  const { data, error } = await query;
  if (error) throw new ApiError('Payment history unavailable', 503);
  return json({ payments: data ?? [] });
}

async function authorizedBooking(db: DB, auth: any, body: any) {
  if (auth.role !== 'client') throw new ApiError('Forbidden', 403);
  const bookingId = body.bookingId ?? body.booking_id;
  if (!bookingId) throw new ApiError('Booking required', 400);
  const { data, error } = await db.from('bookings').select('*').eq('id', bookingId)
    .eq('client_id', auth.sub).eq('tenant_id', auth.tenant_id).single();
  if (error || !data) throw new ApiError('Booking not found', 404);
  return data;
}

async function initiatePayment(db: DB, auth: any, body: any) {
  const booking = await authorizedBooking(db, auth, body);
  const method = body.payment_method ?? body.method ?? 'bank_transfer';
  const offline = method === 'pay_at_venue' || method === 'cash';
  const { data: quote, error } = await db.from('quote_snapshots').select('amount_due_now,customer_total')
    .eq('id', booking.quote_snapshot_id).single();
  if (error || !quote) throw new ApiError('Quote unavailable', 409);
  const paid = await db.from('payments').select('amount_cents').eq('booking_id', booking.id)
    .eq('status', 'successful').neq('purpose', 'TIP');
  if (paid.error) throw new ApiError('Payment history unavailable', 503);
  const prior = (paid.data ?? []).reduce((sum: number, p: any) => sum + Number(p.amount_cents), 0);
  const outstanding = Number(quote.customer_total) - prior;
  const requestedPurpose = String(body.purpose ?? (prior ? 'BALANCE' : 'DEPOSIT')).toUpperCase();
  const finalAmount = offline || requestedPurpose === 'BALANCE' ? outstanding : Number(quote.amount_due_now);
  if (body.amount_cents != null && body.amount_cents !== finalAmount) {
    throw new ApiError('Amount does not match immutable commerce snapshot', 409);
  }
  if (offline || !['DEPOSIT', 'BALANCE'].includes(requestedPurpose) || (body.currency && body.currency !== 'NGN')) {
    throw new ApiError('Pilot checkout supports NGN deposit and balance via Paystack only', 409);
  }
  return await checkout(db, auth, booking.id, requestedPurpose, method, finalAmount);
}

async function verifyPayment(db: DB, auth: any, body: any) {
  const booking = await authorizedBooking(db, auth, body);
  if (typeof body.reference !== 'string' || !body.reference) throw new ApiError('Reference required', 400);
  const { data: payment, error } = await db.from('payments').select('*').eq('booking_id', booking.id)
    .eq('reference', body.reference).eq('tenant_id', auth.tenant_id).single();
  if (error || !payment) throw new ApiError('Payment not found', 404);
  const outcome = payment.status === 'successful' ? { cached: true } : await reconcileIntent(db, payment);
  const current = await authorizedBooking(db, auth, body);
  return json({ success: true, booking: current, outcome, mode: 'sandbox', purpose: payment.purpose });
}
