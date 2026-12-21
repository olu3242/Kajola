import { serve, json, errorResponse, createSupabaseClient, authenticateRequest, handleError, ApiError } from '../_shared.ts';

type AutomationRulePayload = {
  name?: string;
  trigger_event?: string;
  conditions?: Record<string, unknown>;
  action_type?: string;
  config?: Record<string, unknown>;
  actions?: Array<{ action_type: string; config: Record<string, unknown> }>;
  is_active?: boolean;
};

serve(async (req: Request) => {
  try {
    const auth = await authenticateRequest(req);
    if (!auth.tenant_id || !['tenant_admin', 'super_admin'].includes(auth.role as string)) {
      return errorResponse('Forbidden', 403);
    }

    const supabase = createSupabaseClient();
    const url = new URL(req.url);
    const segments = url.pathname.split('/').filter(Boolean);
    const action = segments[segments.length - 1];

    if (req.method === 'POST' && action === 'recover') {
      if (auth.role !== 'super_admin') throw new ApiError('Operator required', 403);
      const { dead_letter_id, reason } = await req.json();
      if (!dead_letter_id || typeof reason !== 'string' || !reason.trim()) throw new ApiError('Reason and dead letter required', 400);
      const { data, error } = await supabase.rpc('recover_execution_failure', {
        target_letter: dead_letter_id, target_actor: auth.sub, reason: reason.trim(),
      });
      if (error) throw new ApiError('Recovery unavailable or unsafe', 409);
      return json({ status: data });
    }

    if (req.method === 'GET' && action === 'events') {
      return await listEvents(supabase, url.searchParams, auth);
    }

    if (req.method === 'POST' && segments.includes('events') && action === 'retry') {
      return await retryEvent(supabase, await req.json(), auth);
    }

    if (req.method === 'GET' && (action === 'rules' || action === 'automation-rules')) {
      return await listRules(supabase, url.searchParams, auth);
    }

    if (req.method === 'PATCH' && (segments.includes('rules') || segments.includes('automation-rules'))) {
      const body = await req.json();
      const ruleId = body.id ?? body.rule_id ?? (action !== 'rules' && action !== 'automation-rules' ? action : null);
      if (!ruleId) throw new ApiError('rule id is required', 400);
      return await updateRule(supabase, ruleId, body, auth);
    }

    if (req.method === 'POST' && segments.includes('rules') && action === 'default') {
      return await createDefaultRules(supabase, auth);
    }

    return errorResponse('Not found', 404);
  } catch (err) {
    return handleError(err);
  }
});

async function listEvents(supabase: ReturnType<typeof createSupabaseClient>, params: URLSearchParams, auth: any) {
  const status = params.get('status');
  let query = supabase.from('system_events')
    .select('id,tenant_id,event_type,status,retry_count,orchestration_status,orchestration_attempts,correlation_id,created_at,processed_at')
    .eq('tenant_id', auth.tenant_id).order('created_at', { ascending: false });
  if (status && !['pending','processing','failed','processed'].includes(status)) throw new ApiError('Invalid status', 400);
  if (status) query = query.eq('status', status);
  const { data, error } = await query.limit(100);
  if (error) throw new ApiError(error.message, 500);
  return json({ events: data ?? [] });
}

async function retryEvent(supabase: ReturnType<typeof createSupabaseClient>, body: any, auth: any) {
  const eventId = body.event_id as string;
  if (!eventId) throw new ApiError('event_id is required', 400);

  if (auth.role !== 'super_admin') throw new ApiError('Operator required', 403);
  if (typeof body.reason !== 'string' || !body.reason.trim()) throw new ApiError('Recovery reason required', 400);
  const { data: letter } = await supabase.from('workflow_dead_letters').select('id').eq('event_id', eventId)
    .eq('tenant_id',auth.tenant_id).eq('failure_class','AUTOMATION').eq('status','OPEN').single();
  if (!letter) throw new ApiError('No failed event to retry', 409);
  const { error: runError } = await supabase.rpc('recover_execution_failure', {
    target_letter: letter.id, target_actor: auth.sub, reason: body.reason.trim(),
  });
  if (runError) throw new ApiError('Recovery unavailable or unsafe', 409);

  return json({ success: true, event_id: eventId });
}

async function listRules(supabase: ReturnType<typeof createSupabaseClient>, params: URLSearchParams, auth: any) {
  const triggerEvent = params.get('trigger_event');
  let query = supabase.from('automation_rules').select('*').eq('tenant_id',auth.tenant_id).order('created_at', { ascending: false });
  if (triggerEvent) query = query.eq('trigger_event', triggerEvent);
  const { data, error } = await query.limit(100);
  if (error) throw new ApiError(error.message, 500);
  return json({ rules: data ?? [] });
}

async function updateRule(supabase: ReturnType<typeof createSupabaseClient>, ruleId: string, body: AutomationRulePayload, auth: any) {
  if (typeof body.is_active !== 'boolean' || Object.keys(body).some((key) => !['id','rule_id','is_active'].includes(key))) {
    throw new ApiError('Only enable or disable an existing rule', 400);
  }
  const { data, error } = await supabase.rpc('set_automation_rule_enabled', {
    target_rule: ruleId, target_actor: auth.sub, enabled: body.is_active,
  });
  if (error) throw new ApiError('Rule unavailable', 403);
  return json({ rule: data });
}

async function createDefaultRules(supabase: ReturnType<typeof createSupabaseClient>, auth: any) {
  const tenant_id = auth.tenant_id as string;
  const rules = [
    {
      name: 'Service publication',
      trigger_event: 'service.published',
      conditions: {},
      action_type: 'send_notification',
      config: {
        channel: 'in_app',
        user_id: 'payload.artisan_id',
        title: 'Service saved',
        body: 'Check your working hours and verification status before accepting bookings.'
      }
    },
    {
      name: 'Reservation expiry',
      trigger_event: 'booking.expired',
      conditions: {},
      action_type: 'send_notification',
      config: {
        channel: 'in_app',
        user_id: 'payload.client_id',
        title: 'Reservation expired',
        body: 'The hold ended. Check payment status before choosing another slot.'
      }
    },
    {
      name: 'Cancellation',
      trigger_event: 'booking.cancelled',
      conditions: {},
      action_type: 'send_notification',
      config: {
        channel: 'in_app',
        user_id: 'payload.client_id',
        title: 'Booking cancelled',
        body: 'Check your booking details for any outstanding refund.'
      }
    },
    {
      name: 'Send onboarding tips to new artisans',
      trigger_event: 'provider.onboarded',
      conditions: {},
      action_type: 'send_notification',
      config: {
        channel: 'in_app',
        user_id: 'payload.user_id',
        title: 'You’re almost live',
        body: 'Complete your profile and add services to start receiving bookings quickly.'
      }
    },
    {
      name: 'Notify artisan after first job complete',
      trigger_event: 'provider.first_booking_completed',
      conditions: {},
      action_type: 'send_notification',
      config: {
        channel: 'in_app',
        user_id: 'payload.artisan_id',
        title: 'First job complete!',
        body: 'Great work — your first completed job has been recorded. Keep the momentum going.'
      }
    }
  ];

  const rulesWithTenant = rules.map((rule) => ({ ...rule, tenant_id, template_key: rule.trigger_event }));
  const { data, error } = await supabase.from('automation_rules')
    .upsert(rulesWithTenant, { onConflict: 'tenant_id,template_key', ignoreDuplicates: true }).select('*');
  if (error) throw new ApiError(error.message, 500);
  return json({ created: data });
}
