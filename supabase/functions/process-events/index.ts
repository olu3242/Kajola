import { serve, json, errorResponse, createSupabaseClient, handleError } from '../_shared.ts';
import { matchConditions, normalizeActions } from '../automation_helpers.ts';
import { runtimeRetryDecision } from '../runtime_helpers.ts';
import { sandboxAction } from './policy.ts';

type SystemEvent = {
  id: string;
  tenant_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  status: string;
  retry_count: number;
  automation_lease: string;
  correlation_id: string;
  created_at: string;
};

type AutomationRule = {
  id: string;
  trigger_event: string;
  is_active: boolean;
  conditions: Record<string, unknown>;
  action_type?: string;
  config?: Record<string, unknown>;
  actions?: Array<{ action_type: string; config: Record<string, unknown> }>;
};

const legacyEventAliases: Record<string, string> = {
  'booking.created': 'booking_created',
  'booking.confirmed': 'booking_confirmed',
  'booking.completed': 'booking_completed',
  'provider.first_booking_completed': 'first_booking_completed',
  'payment.succeeded': 'payment_successful',
  'review.submitted': 'review_created',
  'provider.onboarded': 'artisan_onboarded',
  'provider.verified': 'artisan_verified',
  'referral.completed': 'referral_completed'
};

serve(async (req: Request) => {
  try {
    const worker = Deno.env.get('FLOW_WORKER_TOKEN');
    if (!worker || req.headers.get('x-kajola-worker-token') !== worker || Deno.env.get('KAJOLA_RUNTIME_MODE') !== 'sandbox') {
      return errorResponse('Not found', 404);
    }
    if (req.method !== 'POST') return errorResponse('Method not allowed', 405);
    const url = new URL(req.url);
    const limit = Math.max(1, Math.min(Math.floor(Number(url.searchParams.get('limit'))) || 10, 50));
    const supabase = createSupabaseClient();
    return await processPendingEvents(supabase, limit);
  } catch (err) {
    return handleError(err);
  }
});

async function processPendingEvents(supabase: ReturnType<typeof createSupabaseClient>, limit: number) {
  const { data: events, error } = await supabase.rpc('claim_automation_events', { batch_size: limit });

  if (error) throw new Error(error.message);
  if (!events || events.length === 0) return json({ processed: 0, failed: 0 });

  let processed = 0;
  let failed = 0;

  for (const event of events as SystemEvent[]) {
    try {
      const result = await processEvent(supabase, event);
      if (result === 'failed') failed += 1;
    } catch {
      await updateEventStatus(supabase, event, 'failed', 'AUTOMATION_UNAVAILABLE');
      failed += 1;
    }
    processed += 1;
  }

  return json({ processed, failed });
}

async function processEvent(supabase: ReturnType<typeof createSupabaseClient>, event: SystemEvent) {
  if (event.retry_count >= 3) {
    await updateEventStatus(supabase, event, 'failed', 'LEASE_EXHAUSTED');
    return 'failed';
  }

  const ruleEvents = [event.event_type, legacyEventAliases[event.event_type]].filter(Boolean) as string[];
  const { data: rules, error: rulesError } = await supabase
    .from('automation_rules')
    .select('*')
    .eq('tenant_id', event.tenant_id)
    .in('trigger_event', ruleEvents)
    .eq('is_active', true);

  if (rulesError) {
    await updateEventStatus(supabase, event, 'failed', 'RULE_LOOKUP_FAILED');
    return 'failed';
  }

  if (!rules || rules.length === 0) {
    await updateEventStatus(supabase, event, 'processed');
    return 'processed';
  }

  let anyFailures = false;

  for (const rule of rules as AutomationRule[]) {
    if (!matchConditions(rule.conditions, event)) continue;

    const ruleRunResult = await processRule(supabase, event, rule);
    if (ruleRunResult === 'failed') {
      anyFailures = true;
    }
  }

  await updateEventStatus(supabase, event, anyFailures ? 'failed' : 'processed', anyFailures ? 'ACTION_FAILED' : undefined);
  return anyFailures ? 'failed' : 'processed';
}

async function processRule(supabase: ReturnType<typeof createSupabaseClient>, event: SystemEvent, rule: AutomationRule) {
  const actions = normalizeActions(rule);
  if (actions.length === 0) return 'skipped';

  const { data: existingRun, error: readError } = await supabase
    .from('automation_runs')
    .select('*')
    .eq('event_id', event.id)
    .eq('rule_id', rule.id)
    .eq('status', 'completed')
    .maybeSingle();

  if (readError) throw new Error('RUN_LOOKUP_FAILED');
  if (existingRun) return 'skipped';

  const { data: runData, error: runError } = await supabase
    .from('automation_runs')
    .upsert(
      {
        event_id: event.id,
        rule_id: rule.id,
        tenant_id: event.tenant_id,
        status: 'pending',
        attempts: event.retry_count + 1,
        last_error: null
      },
      { onConflict: 'event_id,rule_id' }
    )
    .select('*')
    .single();

  if (runError || !runData) {
    return 'failed';
  }

  const successfulActionIndices = new Set<number>();
  const { data: logs, error: logsError } = await supabase
    .from('automation_logs')
    .select('action_index')
    .eq('event_id', event.id)
    .eq('rule_id', rule.id)
    .eq('status', 'completed');

  if (logsError) throw new Error('LOG_LOOKUP_FAILED');
  if (logs) {
    for (const log of logs as Array<{ action_index: number }>) {
      successfulActionIndices.add(log.action_index);
    }
  }

  let ruleFailed = false;

  for (let index = 0; index < actions.length; index += 1) {
    if (successfulActionIndices.has(index)) continue;
    const action = actions[index];
    const actionKey = `${action.action_type}_${index}`;

    try {
      const planned = sandboxAction(event, action);
      if (planned) {
        const recipient = planned.provider
          ? await supabase.from('artisans').select('user_id').eq('tenant_id', event.tenant_id).eq('id', planned.recipient).single()
          : await supabase.from('users').select('id').eq('tenant_id', event.tenant_id).eq('id', planned.recipient).eq('is_active',true).single();
        if (recipient.error || !recipient.data) throw new Error('RECIPIENT_UNAVAILABLE');
        const { error } = await supabase.from('notifications').upsert({
          tenant_id: event.tenant_id, user_id: planned.provider ? recipient.data.user_id : recipient.data.id,
          channel: 'in_app', status: 'QUEUED', title: planned.title, body: planned.body,
          payload: { event: event.event_type, correlation_id: event.correlation_id }, source_event_id: event.id,
          idempotency_key: `automation:${event.tenant_id}:${event.id}:${rule.id}:${index}`,
        }, { onConflict: 'idempotency_key', ignoreDuplicates: true });
        if (error) throw new Error('OUTBOX_UNAVAILABLE');
      }
      await logAction(supabase, event, rule, index, action.action_type, actionKey, planned ? 'completed' : 'skipped', null, runData.attempts);
    } catch {
      await logAction(supabase, event, rule, index, action.action_type, actionKey, 'failed', 'ACTION_FAILED', runData.attempts);
      ruleFailed = true;
      break;
    }
  }

  const { error: finishError } = await supabase.from('automation_runs').update({
    status: ruleFailed ? 'failed' : 'completed',
    last_error: ruleFailed ? `Action failure on rule ${rule.id}` : null,
    executed_at: new Date().toISOString(), updated_at: new Date().toISOString()
  }).eq('id', runData.id);
  if (finishError) throw new Error('RUN_SAVE_FAILED');

  return ruleFailed ? 'failed' : 'completed';
}

async function updateEventStatus(supabase: ReturnType<typeof createSupabaseClient>, event: SystemEvent, status: string, errorMessage?: string) {
  const decision = status === 'failed'
    ? runtimeRetryDecision({ currentRetryCount: Number(event.retry_count ?? 0), failureClass: 'DEPENDENCY_FAILURE', policy: 'STANDARD_NETWORK_CALL' })
    : { retryCount: Number(event.retry_count ?? 0), nextStatus: status, delaySeconds: 0 };
  const retryCount = decision.retryCount;
  const nextStatus = decision.nextStatus;
  const delaySeconds = decision.delaySeconds;
  const { error, data } = await supabase.from('system_events').update({
    status: nextStatus,
    retry_count: retryCount,
    error_message: errorMessage ?? null,
    processed_at: status === 'processed' || nextStatus === 'failed' ? new Date().toISOString() : null,
    automation_lease: null,
    automation_due: nextStatus === 'pending' ? new Date(Date.now() + delaySeconds * 1000).toISOString() : null
  }).eq('id', event.id).eq('automation_lease', event.automation_lease).gt('automation_due',new Date().toISOString()).select('id');
  if (error || !data?.length) throw new Error('EVENT_LEASE_LOST');
  console.info('automation.outcome', { eventId: event.id, correlationId: event.correlation_id, retryCount, nextStatus });
  if (errorMessage) {
    await supabase.from('automation_runs').update({ last_error: errorMessage }).eq('event_id', event.id).eq('status', 'failed');
  }
}

async function logAction(
  supabase: ReturnType<typeof createSupabaseClient>,
  event: SystemEvent,
  rule: AutomationRule,
  actionIndex: number,
  actionType: string,
  actionKey: string,
  status: string,
  errorMessage: string | null,
  attempt: number
) {
  const { error } = await supabase.from('automation_logs').upsert({
    tenant_id: event.tenant_id,
    rule_id: rule.id,
    event_id: event.id,
    action_index: actionIndex,
    action_type: actionType,
    action_key: actionKey,
    status,
    error_message: errorMessage,
    attempt: attempt,
    updated_at: new Date().toISOString()
  }, { onConflict: 'event_id,rule_id,action_key' });

  if (error) throw new Error(error.message);
}
