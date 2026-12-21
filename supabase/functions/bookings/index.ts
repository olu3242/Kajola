import {
  ApiError,
  authenticateRequest,
  createSupabaseClient,
  errorResponse,
  handleError,
  json,
  serve,
} from '../_shared.ts';

import { CHECKOUT_METHODS } from '../payments/policy.ts';

serve(async (req: Request) => {
  try {
    const auth = await authenticateRequest(req);
    const supabase = createSupabaseClient();

    const path = new URL(req.url).pathname;
    const segments = path.split('/').filter(Boolean);

    if (req.method === 'POST' && segments.length === 1) {
      if (auth.role !== 'client') {
        return errorResponse('Forbidden', 403);
      }
      const body = await req.json();
      return await handleCreateBooking(supabase, auth, body);
    }

    if ((req.method === 'POST' || req.method === 'PATCH') && segments.length === 3 && segments[2] === 'status') {
      const bookingId = segments[1];
      const body = await req.json();
      return await handleUpdateBookingStatus(supabase, auth, bookingId, body);
    }

    if (req.method === 'POST' && segments.length === 3 && segments[2] === 'reschedule') {
      if (auth.role !== 'client') return errorResponse('Forbidden', 403);
      const body = await req.json();
      const { data, error } = await supabase.rpc('pilot_reschedule', {
        target_booking: segments[1],
        target_customer: auth.sub,
        target_slot: body.slot_id,
        request_key: body.idempotency_key ?? crypto.randomUUID(),
      });
      if (error || !data) return errorResponse('That appointment cannot be rescheduled to this slot', 409);
      return await handleGetBooking(supabase, auth, segments[1]);
    }

    if (req.method === 'GET') {
      const bookingId = segments.length > 1 ? segments[1] : null;
      return bookingId
        ? await handleGetBooking(supabase, auth, bookingId)
        : await handleListBookings(supabase, auth, new URL(req.url).searchParams);
    }

    return errorResponse('Method not allowed', 405);
  } catch (err) {
    return handleError(err);
  }
});

type DB = ReturnType<typeof createSupabaseClient>;

// Do not return provider receipts, raw financial payloads or other customers' data.
const projection = `id,tenant_id,client_id,artisan_id,service_id,slot_id,status,booking_state,payment_state,
  fulfillment_state,settlement_state,hold_state,recovery_state,refund_state,reconciliation_state,
  starts_at,ends_at,held_until,created_at,completed_at,confirmed_at,checked_in_at,
  deposit_amount_kobo,total_amount_kobo,quote_snapshot_id,notes,
  services(name,currency),artisans!inner(business_name,user_id),client:users!bookings_client_id_fkey(full_name),
  payments(id,amount_cents,purpose,status,paid_at,payment_method),reviews(id,rating),gratuities(amount_kobo,payment_status),
  refunds(amount,status),recovery_cases(id,state,recovery_recommendations(id,slot_id,rank,status,booking_slots(start_at,end_at)))`;

async function authorizedBookings(db: DB, auth: any, id?: string, status?: string | null) {
  let query = db.from('bookings').select(projection);
  query = query.eq('tenant_id', auth.tenant_id);
  if (auth.role === 'client') query = query.eq('client_id', auth.sub);
  else if (auth.role === 'artisan') query = query.eq('artisans.user_id', auth.sub);
  else if (!['tenant_admin', 'super_admin'].includes(auth.role)) throw new ApiError('Forbidden', 403);
  if (id) query = query.eq('id', id);
  if (status) query = query.eq('status', status);
  const { data, error } = await query.order('created_at', { ascending: false }).limit(200);
  if (error) throw new ApiError('Could not load bookings', 503);
  return (data ?? []).map((booking: any) => {
    const reviews = Array.isArray(booking.reviews) ? booking.reviews : [booking.reviews].filter(Boolean);
    const gratuities = Array.isArray(booking.gratuities) ? booking.gratuities : [booking.gratuities].filter(Boolean);
    const paid = booking.payments.filter((p: any) => p.status === 'successful' && p.purpose !== 'TIP');
    const received = paid.reduce((sum: number, p: any) => sum + Number(p.amount_cents), 0);
    const total = Number(booking.total_amount_kobo);
    return {
      ...booking,
      reviews,
      gratuities,
      artisans: undefined,
      client: undefined,
      services: undefined,
      provider_id: booking.artisan_id,
      provider_name: booking.artisans.business_name,
      client_name: booking.client?.full_name,
      service_name: booking.services?.name,
      amount_paid_kobo: received,
      balance_due_kobo: Math.max(0, total - received),
      deposit_paid_at: paid.find((p: any) => p.purpose === 'DEPOSIT')?.paid_at ?? null,
      payment_status: ['REFUNDED', 'PARTIALLY_REFUNDED', 'REFUND_PENDING'].includes(booking.payment_state)
        ? booking.payment_state.toLowerCase()
        : received >= total && received > 0
        ? 'paid'
        : received
        ? 'partially_paid'
        : 'unpaid',
      settlement_status: booking.settlement_state,
      review: reviews[0] ?? null,
      confirmed_tip: gratuities.some((g: any) => g.payment_status === 'CONFIRMED'),
      reviewed: reviews.length > 0,
      tip_amount_kobo: gratuities.find((g: any) => g.payment_status === 'CONFIRMED')?.amount_kobo ?? 0,
    };
  });
}

async function handleListBookings(db: DB, auth: any, params: URLSearchParams) {
  return json({ bookings: await authorizedBookings(db, auth, undefined, params.get('status')) });
}

async function handleGetBooking(db: DB, auth: any, bookingId: string) {
  const [booking] = await authorizedBookings(db, auth, bookingId);
  if (!booking) throw new ApiError('Booking not found', 404);
  const { data: quote, error } = await db.from('quote_snapshots').select('*').eq('id', booking.quote_snapshot_id)
    .single();
  if (error || !quote) throw new ApiError('Commerce snapshot unavailable', 409);
  const previouslyPaid = booking.amount_paid_kobo;
  const remaining = Math.max(0, Number(quote.customer_total) - previouslyPaid);
  const purpose = previouslyPaid ? 'balance' : 'deposit';
  const subtotalDue = previouslyPaid ? remaining : Math.min(remaining, Number(quote.amount_due_now));
  return json({
    booking,
    quote: {
      policy_version: quote.policy_version,
      purpose,
      currency: quote.currency,
      service_amount_kobo: Number(quote.customer_total),
      previously_paid_kobo: previouslyPaid,
      subtotal_due_kobo: subtotalDue,
      gateway_fee_kobo: 0,
      platform_fee_kobo: Number(quote.provider_fee),
      customer_total_kobo: subtotalDue,
      provider_net_kobo: Number(quote.provider_net_entitlement),
      balance_after_payment_kobo: remaining - subtotalDue,
      methods: CHECKOUT_METHODS,
    },
  });
}

async function handleUpdateBookingStatus(db: DB, auth: any, bookingId: string, body: any) {
  const states: Record<string, string> = {
    acknowledged: 'PROVIDER_ACKNOWLEDGED',
    checked_in: 'CUSTOMER_CHECKED_IN',
    in_progress: 'IN_PROGRESS',
    completed: 'COMPLETED',
    cancelled: 'CANCELLED',
    no_show: 'NO_SHOW',
    disputed: 'DISPUTED',
  };
  const state = Object.hasOwn(states, body.status) ? states[body.status] : null;
  if (!state) throw new ApiError('Invalid status', 400);
  if (auth.role === 'client' && !['CANCELLED', 'DISPUTED'].includes(state)) throw new ApiError('Forbidden', 403);
  if (!['client', 'artisan', 'tenant_admin'].includes(auth.role)) throw new ApiError('Forbidden', 403);
  const [booking] = await authorizedBookings(db, auth, bookingId);
  if (!booking) throw new ApiError('Booking not found', 404);
  const { error } = await db.rpc('transition_booking_fulfillment', {
    target_booking_id: bookingId,
    target_state: state,
    target_actor_id: auth.sub,
    target_actor_role: auth.role === 'client' ? 'CUSTOMER' : auth.role === 'artisan' ? 'PROVIDER' : 'TENANT_ADMIN',
    target_correlation_id: crypto.randomUUID(),
    target_reason_code: String(body.reason_code ?? body.reason ?? 'USER_REQUEST').slice(0, 256),
    request_key: `fulfillment:${bookingId}:${state}:${auth.sub}:${body.idempotency_key ?? booking.slot_id}`,
  });
  if (error) throw new ApiError('Booking transition unavailable', 409);
  return await handleGetBooking(db, auth, bookingId);
}

async function handleCreateBooking(db: DB, auth: any, body: any) {
  const artisan = body.artisan_id ?? body.provider_id;
  if (!body.slot_id || !body.service_id || !artisan) {
    throw new ApiError('A provider, service and available slot are required', 400);
  }
  if (body.payment_arrangement && body.payment_arrangement !== 'DEPOSIT') {
    throw new ApiError('Pilot requires deposit', 409);
  }
  const { data, error } = await db.rpc('pilot_hold', {
    target_slot: body.slot_id,
    target_service: body.service_id,
    target_provider: artisan,
    target_customer: auth.sub,
    target_tenant: auth.tenant_id,
    request_key: body.idempotency_key ?? crypto.randomUUID(),
    expected_price: body.expected_price_kobo ?? body.price_kobo ?? null,
    target_notes: body.notes ?? null,
  });
  const item = Array.isArray(data) ? data[0] : data;
  if (error || !item) throw new ApiError('Slot or price changed. Refresh availability.', 409);
  return await handleGetBooking(db, auth, item.id);
}
