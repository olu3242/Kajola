import {
  ApiError,
  authenticateRequest,
  createSupabaseClient,
  errorResponse,
  handleError,
  json,
  serve,
} from '../_shared.ts';

import { recipient, runFinance } from './finance.ts';
import { type DB, reconcileIntent, sandboxKey } from '../payments/sandbox.ts';

serve(async (req: Request) => {
  try {
    const auth = await authenticateRequest(req);
    const db = createSupabaseClient();
    const action = new URL(req.url).pathname.split('/').filter(Boolean)[1] ?? '';
    const body = req.method === 'GET' ? {} : await req.json();
    if (req.method === 'POST' && action === 'finance-worker') {
      if (auth.role !== 'super_admin' || !body.booking_id) throw new ApiError('Operator and booking required', 403);
      await authorizedBooking(db, auth, body.booking_id);
      return json(await runFinance(db, body.booking_id));
    }
    if (req.method === 'POST' && action === 'settlement-evaluate') return await evaluateSettlement(db, auth, body);
    if (req.method === 'POST' && action === 'settlement-queue') return await queueSettlement(db, auth, body);
    if (req.method === 'POST' && action === 'offline-attestation') return await offlineAttestation(db, auth, body);
    if (req.method === 'POST' && action === 'reconcile') return await reconcile(db, auth, body);
    if (req.method === 'POST' && action === 'operator-command') return await operatorCommand(db, auth, body);
    if (req.method === 'POST' && action === 'agent-recommendation') return await agentRecommendation(db, auth, body);
    if (req.method === 'POST' && action === 'agent-action') return await agentAction(db, auth, body);
    return errorResponse('Method not allowed', 405);
  } catch (error) {
    return handleError(error);
  }
});

async function authorizedBooking(db: ReturnType<typeof createSupabaseClient>, auth: any, bookingId: string) {
  const { data: booking, error } = await db.from('bookings').select('*,artisans(user_id)').eq('id', bookingId).single();
  if (error || !booking) throw new ApiError('Booking not found', 404);
  const allowed = (auth.role === 'super_admin' && auth.tenant_id === booking.tenant_id) ||
    (auth.role === 'tenant_admin' && auth.tenant_id === booking.tenant_id) ||
    (auth.tenant_id === booking.tenant_id && auth.role === 'artisan' && booking.artisans?.user_id === auth.sub);
  if (!allowed) throw new ApiError('Forbidden', 403);
  return booking;
}

async function evaluateSettlement(db: ReturnType<typeof createSupabaseClient>, auth: any, body: any) {
  const bookingId = String(body.booking_id ?? '');
  await authorizedBooking(db, auth, bookingId);
  const { data, error } = await db.rpc('evaluate_booking_settlement', { target_booking_id: bookingId });
  if (error) throw new ApiError('Operation unavailable in this state', 409);
  return json({ eligibility: data });
}

async function queueSettlement(db: ReturnType<typeof createSupabaseClient>, auth: any, body: any) {
  const bookingId = String(body.booking_id ?? '');
  const booking = await authorizedBooking(db, auth, bookingId);
  if (!['artisan', 'tenant_admin', 'super_admin'].includes(auth.role)) throw new ApiError('Forbidden', 403);
  const requestKey = `settlement:${bookingId}:${booking.artisan_id}`;
  const { data, error } = await db.rpc('queue_booking_settlement', {
    target_booking_id: bookingId,
    request_key: requestKey,
    target_correlation_id: body.correlation_id ?? crypto.randomUUID(),
  });
  if (error) throw new ApiError('Operation unavailable in this state', 409);
  return json({ settlement: Array.isArray(data) ? data[0] : data });
}

async function offlineAttestation(db: ReturnType<typeof createSupabaseClient>, auth: any, body: any) {
  if (Deno.env.get('KAJOLA_RUNTIME_MODE') !== 'local') {
    throw new ApiError('Offline payment is outside pilot policy', 409);
  }
  if (!body.payment_id || !Number.isInteger(Number(body.declared_amount)) || Number(body.declared_amount) < 0) {
    throw new ApiError('payment_id and declared_amount are required', 400);
  }
  const role = auth.role === 'client' ? 'CUSTOMER' : auth.role === 'artisan' ? 'PROVIDER' : null;
  if (!role) throw new ApiError('Only the customer or provider may attest offline payment', 403);
  const { data, error } = await db.rpc('record_offline_payment_attestation', {
    target_payment_id: body.payment_id,
    target_actor_id: auth.sub,
    target_actor_role: role,
    target_declared_amount: Number(body.declared_amount),
    target_evidence: {
      note: body.note ?? null,
      correlation_id: body.correlation_id ?? crypto.randomUUID(),
      actor_role: role,
    },
  });
  if (error) throw new ApiError('Operation unavailable in this state', 409);
  return json({ evidence: Array.isArray(data) ? data[0] : data });
}

async function reconcile(db: DB, auth: any, body: any) {
  if (auth.role !== 'super_admin') throw new ApiError('Operator access required', 403);
  const booking = await authorizedBooking(db, auth, String(body.booking_id ?? ''));
  const result = await db.from('payments').select('*').eq('booking_id', booking.id).in('status', [
    'initialized',
    'successful',
  ]);
  if (result.error || !result.data?.length) throw new ApiError('No verifiable payment', 409);
  for (const payment of result.data) await reconcileIntent(db, payment);
  const exceptions = await db.from('reconciliation_exceptions').select('id,exception_type').eq('booking_id', booking.id)
    .in('state', ['OPEN', 'INVESTIGATING']);
  if (exceptions.error) throw new ApiError('Reconciliation unavailable', 503);
  return json({
    reconciled: !exceptions.data?.length,
    exceptions: exceptions.data,
    verified: result.data.length,
    mode: 'sandbox',
  });
}

async function operatorCommand(db: DB, auth: any, body: any) {
  if (auth.role !== 'super_admin') throw new ApiError('Operator access required', 403);
  if (
    !body.resource_id || !body.command_type || typeof body.reason_code !== 'string' || !body.reason_code.trim() ||
    typeof body.idempotency_key !== 'string' || !body.idempotency_key.trim()
  ) {
    throw new ApiError('Booking, command, reason and idempotency key required', 400);
  }
  await authorizedBooking(db, auth, body.resource_id);
  const approve = body.command_type === 'APPROVE_SANDBOX_RECIPIENT';
  if (approve) sandboxKey();
  const { data, error } = await db.rpc('pilot_operator', {
    sandbox_recipient: approve ? recipient() : null,
    target_booking: body.resource_id,
    target_actor: auth.sub,
    operation: body.command_type,
    reason: body.reason_code.slice(0, 256),
    request_key: body.idempotency_key.slice(0, 128),
    target_payment: body.payment_id ?? null,
    target_refund: body.refund_id ?? null,
    requested_amount: body.amount_kobo ?? null,
  });
  if (error) throw new ApiError('Operator command declined. Review the booking and payment state.', 409);
  return json({ command: Array.isArray(data) ? data[0] : data });
}

async function agentRecommendation(db: ReturnType<typeof createSupabaseClient>, auth: any, body: any) {
  if (auth.role !== 'super_admin') throw new ApiError('Operator access required', 403);
  const key = String(body.idempotency_key ?? `agent:${body.recommendation_type}:${body.resource_id}`);
  const { data, error } = await db.from('agent_recommendations').upsert({
    tenant_id: auth.tenant_id,
    recommendation_type: body.recommendation_type ?? 'INCIDENT_SUMMARY',
    resource_type: body.resource_type ?? 'incident',
    resource_id: body.resource_id ?? null,
    summary: 'Advisory model execution disabled for the pilot.',
    evidence_refs: body.evidence_refs ?? [],
    model_provider: null,
    runtime_state: 'DISABLED',
    correlation_id: body.correlation_id ?? crypto.randomUUID(),
    created_by: auth.sub,
    idempotency_key: key,
  }, { onConflict: 'idempotency_key' }).select('*').single();
  if (error) throw new ApiError('Operation unavailable', 503);
  return json({ recommendation: data }, 503);
}

async function agentAction(db: ReturnType<typeof createSupabaseClient>, auth: any, body: any) {
  if (auth.role !== 'super_admin') throw new ApiError('Operator access required', 403);
  if (!['incident.summarize', 'payment.explain', 'booking.summarize'].includes(body.action_type)) {
    throw new ApiError('Agent action disabled during pilot', 403);
  }
  const { data, error } = await db.rpc('request_agent_action', {
    target_recommendation_id: body.recommendation_id ?? null,
    target_tenant_id: auth.tenant_id,
    target_action: body.action_type,
    target_actor_id: auth.sub,
    target_correlation_id: body.correlation_id ?? crypto.randomUUID(),
    request_key: body.idempotency_key ?? `agent-action:${body.action_type}:${body.recommendation_id ?? 'none'}`,
  });
  if (error) throw new ApiError('Operation unavailable', 503);
  const request = Array.isArray(data) ? data[0] : data;
  return json({ action_request: request }, request.risk_class === 'FORBIDDEN' ? 403 : 202);
}
