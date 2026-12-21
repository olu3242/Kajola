import {
  DefaultGovernanceAdapter,
  DeferredRuntime,
  MilestoneWorkflowAdapter,
  PersistentFlowOrchestrator,
  SupabaseOrchestrationRepository,
  type DurableWorkClaim,
} from '@kajola/orchestration';
import { BOOKING_FLOW_KEY, BOOKING_FLOW_VERSION, bookingFlow } from './booking-flow';
import { futureBookingReminders } from '@kajola/workflow-os';
import { AuthorizationService } from '@kajola/runtime-os';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

export function createDurableBookingOrchestrator() {
  const repository = new SupabaseOrchestrationRepository({ url, serviceRoleKey });
  const orchestrator = new PersistentFlowOrchestrator(
    repository,
    new DeferredRuntime(),
    new DefaultGovernanceAdapter(),
    undefined,
    new MilestoneWorkflowAdapter(),
  );
  return { repository, orchestrator, ready: orchestrator.registerFlow(bookingFlow) };
}

export async function executeBookingClaim(claim: DurableWorkClaim) {
  const repository = new SupabaseOrchestrationRepository({ url, serviceRoleKey });
  const instance = await repository.getInstance(claim.flow_instance_id);
  if (!instance) throw new Error('PERMANENT:FLOW_INSTANCE_NOT_FOUND');
  const context = instance.context;
  if (!instance.tenantId || instance.flowKey !== BOOKING_FLOW_KEY || instance.workflowId !== context.bookingId) {
    throw new Error('PERMANENT:INVALID_BOOKING_FLOW');
  }
  const active = instance.steps.find((step) => step.id === claim.id);
  if (!active || active.status !== 'RUNNING' || active.attempt !== claim.attempt || active.nodeId !== claim.node_id) {
    throw new Error('FLOW_LEASE_LOST');
  }
  const payload = { booking_id: context.bookingId, correlation_id: instance.correlationId };
  if (['notify_customer','notify_provider','schedule_reminders','request_review'].includes(claim.node_id)) {
    const gate = new AuthorizationService().authorize(claim.node_id === 'request_review' ? 'RequestReview' : 'SendNotification', {
      operationId: claim.id, correlationId: instance.correlationId, tenantId: instance.tenantId, traceId: instance.id,
      actor: { actorType: 'workflow', actorId: claim.lease_owner, workflowRunId: instance.id },
      channel: 'workflow', role: 'system', permissions: [], requestTimestamp: new Date().toISOString(),
      idempotencyKey: claim.idempotency_key,
    });
    if (!gate.allowed || gate.riskLevel !== 'R1') throw new Error('PERMANENT:NOTIFICATION_DENIED');
  }

  switch (claim.node_id) {
    case 'schedule_hold_expiry':
      // The authoritative scheduled row already exists. Duplicating it as a
      // task timer makes task completion appear to fire the hold immediately.
      return { scheduledFor: context.heldUntil, release: 'release_expired_slot_holds' };
    case 'payment_route': {
      const lastEvent = context.lastEvent as { payload?: { offline?: boolean } } | undefined;
      return { route: lastEvent?.payload?.offline ? 'pay_at_venue' : 'provider_payment' };
    }
    case 'notify_customer':
      await queueNotification(String(context.clientId), instance.tenantId, 'Booking confirmed', 'Your Kajola booking is confirmed.', claim.idempotency_key, { ...payload, kind: 'confirmation' });
      return { recipient: context.clientId };
    case 'notify_provider': {
      const providerUserId = await resolveProviderUser(String(context.providerId), instance.tenantId);
      await queueNotification(providerUserId, instance.tenantId, 'New confirmed booking', 'A customer booking has been confirmed.', claim.idempotency_key, { ...payload, kind: 'confirmation' });
      return { recipient: providerUserId };
    }
    case 'schedule_reminders': {
      const reminders = futureBookingReminders(String(context.startsAt));
      for (const { hours, dueAt } of reminders) {
        await queueNotification(String(context.clientId), instance.tenantId, 'Appointment reminder',
          `Your Kajola appointment starts in about ${hours} hours.`, `${claim.idempotency_key}:${hours}h`,
          { ...payload, kind: 'reminder', starts_at: context.startsAt }, dueAt);
      }
      return { reminders: reminders.length };
    }
    case 'request_review':
      await queueNotification(String(context.clientId), instance.tenantId, 'Rate your experience', 'Please review your completed Kajola service.', claim.idempotency_key, { ...payload, kind: 'review' });
      return { requested: true };
    case 'prepare_settlement':
      return request('/rest/v1/rpc/evaluate_booking_settlement', { method: 'POST', body: JSON.stringify({ target_booking_id: context.bookingId }) });
    default:
      throw new Error(`PERMANENT:UNREGISTERED_DURABLE_HANDLER:${claim.node_id}`);
  }
}

export async function startDurableBookingFlow(event: DurableSystemEvent) {
  const { repository, orchestrator, ready } = createDurableBookingOrchestrator();
  await ready;
  const bookingId = String(event.payload.id ?? event.payload.booking_id ?? event.aggregate_id ?? '');
  if (!bookingId) throw new Error('PERMANENT:BOOKING_ID_MISSING');
  const existing = await repository.findInstances({ workflowId: bookingId, tenantId: event.tenant_id });
  if (existing[0]) return existing[0];
  const booking = await selectOne<Record<string, unknown>>('bookings', `id=eq.${encodeURIComponent(bookingId)}&tenant_id=eq.${encodeURIComponent(event.tenant_id)}&select=*`);
  return orchestrator.startFlow({
    flowKey: BOOKING_FLOW_KEY, flowVersion: BOOKING_FLOW_VERSION, workflowType: 'booking', workflowId: bookingId,
    tenantId: event.tenant_id, correlationId: event.correlation_id, causationId: event.id,
    actor: { type: 'SYSTEM', id: 'durable-event-worker', tenantId: event.tenant_id },
    context: {
      bookingId, clientId: booking.client_id, providerId: booking.artisan_id,
      startsAt: booking.starts_at ?? event.payload.starts_at ?? booking.requested_at,
      heldUntil: booking.held_until, balanceDueKobo: booking.balance_due_kobo ?? 0, sourceEventId: event.id,
    },
  });
}

export type DurableSystemEvent = {
  id: string; tenant_id: string; event_type: string; payload: Record<string, unknown>;
  aggregate_id?: string; correlation_id: string; causation_id?: string; orchestration_attempts?: number;
  orchestration_lease: string; created_at: string;
};

export async function deliverDurableBookingEvent(event: DurableSystemEvent) {
  const { repository, orchestrator, ready } = createDurableBookingOrchestrator();
  await ready;
  const bookingId = String(event.payload.booking_id ?? event.payload.id ?? event.aggregate_id ?? '');
  if (!bookingId || !event.tenant_id) throw new Error('PERMANENT:BOOKING_CONTEXT_MISSING');
  if (event.event_type === 'payment.succeeded' && event.payload.purpose === 'TIP') return;
  if (event.event_type === 'payment.succeeded' || event.event_type === 'booking.confirmed') {
    const booking = await selectOne<{ status: string; booking_state?: string; recovery_state?: string }>('bookings',
      `id=eq.${encodeURIComponent(bookingId)}&tenant_id=eq.${encodeURIComponent(event.tenant_id)}&select=status,booking_state,recovery_state`);
    if (booking.booking_state === 'REQUIRES_RECOVERY' || ['REQUIRED', 'ALTERNATIVES_AVAILABLE', 'AWAITING_CUSTOMER', 'REFUND_REQUIRED'].includes(booking.recovery_state ?? '')) {
      // Financial truth is already committed atomically. Keep the normal
      // fulfillment flow waiting until explicit customer acceptance emits
      // booking.confirmed; never send a false confirmation here.
      return { recoveryRequired: true, bookingId };
    }
    if (!['confirmed','checked_in','in_progress','completed'].includes(booking.status)) return;
  }
  const existing = await repository.findInstances({ workflowId: bookingId, tenantId: event.tenant_id });
  if (!existing[0]) {
    if (event.event_type === 'booking.held') return startDurableBookingFlow(event);
    throw new Error('FLOW_EVENT_EARLY');
  }
  if (event.event_type === 'booking.held' || ['COMPLETED','CANCELLED','COMPENSATED'].includes(existing[0].status)) return existing[0];
  // Expiry releases inventory, but a late payment can still enter recovery.
  // The original graph remains available for a subsequent accepted replacement.
  if (['booking.cancelled','booking.no_show','booking.disputed'].includes(event.event_type)) {
    return orchestrator.cancelFlow(existing[0].id, { type: 'SYSTEM', id: 'durable-event-worker', tenantId: event.tenant_id }, event.event_type);
  }
  return orchestrator.processEvent(existing[0].id, {
    eventId: event.id, eventType: event.event_type, schemaVersion: 1,
    occurredAt: event.created_at, tenantId: event.tenant_id, workflowId: bookingId,
    correlationId: event.correlation_id, causationId: event.causation_id,
    actor: { type: 'SYSTEM', id: 'durable-event-worker', tenantId: event.tenant_id },
    payload: { booking_id: bookingId, status: event.payload.status, offline: event.payload.payment_method === 'cash' },
  });
}

async function queueNotification(userId: string, tenantId: string | null, title: string, body: string, idempotencyKey: string, payload: Record<string, unknown>, dueAt = new Date()) {
  if (!tenantId) throw new Error('PERMANENT:TENANT_REQUIRED');
  await insert('notifications', {
    tenant_id: tenantId, user_id: userId, channel: 'in_app', title, body, payload,
    status: 'QUEUED', next_attempt_at: dueAt.toISOString(), idempotency_key: idempotencyKey,
  }, 'idempotency_key');
}

async function resolveProviderUser(providerId: string, tenantId: string) {
  const artisan = await selectOne<{ user_id: string }>('artisans', `id=eq.${encodeURIComponent(providerId)}&tenant_id=eq.${encodeURIComponent(tenantId)}&select=user_id`);
  return artisan.user_id;
}

async function selectOne<T>(table: string, query: string) {
  const rows = await request<T[]>(`/rest/v1/${table}?${query}&limit=1`);
  if (!rows[0]) throw new Error(`PERMANENT:${table.toUpperCase()}_NOT_FOUND`);
  return rows[0];
}

async function insert(table: string, value: unknown, conflict?: string) {
  const suffix = conflict ? `?on_conflict=${conflict}` : '';
  await request(`/rest/v1/${table}${suffix}`, {
    method: 'POST', headers: { Prefer: conflict ? 'resolution=ignore-duplicates,return=minimal' : 'return=minimal' }, body: JSON.stringify(value),
  });
}

export async function durableRequest<T = unknown>(path: string, init: RequestInit = {}) { return request<T>(path, init); }

async function request<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  if (!url || !serviceRoleKey) throw new Error('DEPENDENCY_UNAVAILABLE');
  const response = await fetch(`${url.replace(/\/$/,'')}${path}`, {
    ...init, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000), headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, 'Content-Type': 'application/json', ...init.headers },
  });
  if (!response.ok) throw new Error(`SUPABASE_${response.status}`);
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}
