import { NextRequest, NextResponse } from 'next/server';
import { SupabaseWorkflowWorker, type DurableWorkClaim } from '@kajola/orchestration';
import { isDurableMode, runtimeConfigurationErrors, runtimeMode } from '@/lib/local-mode';
import { workerIdentity } from './identity';
import {
  createDurableBookingOrchestrator,
  deliverDurableBookingEvent,
  durableRequest,
  executeBookingClaim,
  type DurableSystemEvent,
} from '@/lib/durable-flow-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Only the sandbox runner can request work. No caller-selected endpoints.
export async function POST(req: NextRequest) {
  const token = process.env.FLOW_WORKER_TOKEN;
  if (!token || req.headers.get('x-kajola-worker-token') !== token) {
    return NextResponse.json({ code: 'NOT_FOUND' }, { status: 404 });
  }
  return tick(req);
}

async function tick(req: NextRequest) {
  const identity = workerIdentity();
  if (!identity || !isDurableMode || runtimeMode !== 'sandbox' || runtimeConfigurationErrors().length || !process.env.FLOW_WORKER_TOKEN) {
    return NextResponse.json({ code: 'DURABLE_RUNTIME_REQUIRED', mode: runtimeMode }, { status: 503 });
  }
  if (identity.environment === 'preview' && (req.nextUrl.origin !== identity.origin
    || req.headers.get('x-kajola-expected-sha') !== identity.sha)) {
    return NextResponse.json({ code: 'STAGE_IDENTITY_MISMATCH' }, { status: 409 });
  }
  const heartbeatId = `${process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.HOSTNAME ?? 'local'}-booking`;
  const workerId = `${heartbeatId}-${crypto.randomUUID()}`;
  try {
    const expired = await rpc<number>('release_expired_slot_holds', { batch_size: 100 });
    const flow = createDurableBookingOrchestrator();
    await flow.ready;
    const worker = new SupabaseWorkflowWorker({
      url: process.env.NEXT_PUBLIC_SUPABASE_URL!, serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY!,
      workerId, heartbeatId, runtimeMode, batchSize: 5,
      deploymentSha: process.env.DEPLOYMENT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA,
    }, executeBookingClaim, async (claim: DurableWorkClaim, output: unknown) => {
      await flow.orchestrator.completeWork(claim.flow_instance_id, claim.id, output, {
        stepId: claim.id, owner: claim.lease_owner, attempt: claim.attempt,
      });
    });
    const events = await processEvents();
    const work = await worker.runOnce();
    let resumed = 0;
    for (const instance of await flow.repository.findInstances({ status: 'SCHEDULED' })) {
      if (!instance.steps.some((step) => step.status === 'SCHEDULED' && step.scheduledAt && Date.parse(step.scheduledAt) <= Date.now())) continue;
      await flow.orchestrator.resumeFlow(instance.id);
      resumed++;
    }
    const notifications = await rpc('dispatch_sandbox_notifications', { batch_size: 50 });
    const automation = await runAutomation();
    const interrupted = automation.status === 'UNAVAILABLE';
    const result = { status: interrupted ? 'degraded' : 'ok', workerId, mode: runtimeMode, events, expired, work, resumed, notifications, automation };
    console.info('kajola.worker.tick', result);
    return NextResponse.json(result, { status: interrupted ? 503 : 200 });
  } catch {
    console.error('kajola.worker.failed', { workerId, code: 'DEPENDENCY_UNAVAILABLE' });
    return NextResponse.json({ code: 'DEPENDENCY_UNAVAILABLE', workerId }, { status: 503 });
  }
}

function rpc<T>(name: string, body: Record<string, unknown>) {
  return durableRequest<T>(`/rest/v1/rpc/${name}`, { method: 'POST', body: JSON.stringify(body) });
}

async function processEvents() {
  const events = await rpc<DurableSystemEvent[]>('claim_booking_events', { batch_size: 8 });
  const counts: Record<string, number> = {};
  for (const event of events) {
    let outcome = 'OK';
    try {
      if ((event.orchestration_attempts ?? 0) > 30) outcome = 'LEASE_EXHAUSTED';
      else await deliverDurableBookingEvent(event);
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      outcome = reason === 'FLOW_EVENT_EARLY' || reason === 'FLOW_VERSION_CONFLICT' ? 'EARLY'
        : reason.startsWith('PERMANENT:') ? 'PERMANENT' : 'RETRY';
    }
    const state = await rpc<string>('finish_booking_event', { target_event: event.id, token: event.orchestration_lease, outcome });
    counts[state] = (counts[state] ?? 0) + 1;
    console.info('kajola.event.delivery', { eventId: event.id, correlationId: event.correlation_id, attempt: event.orchestration_attempts, state });
  }
  return counts;
}

async function runAutomation() {
  try {
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
    const response = await fetch(`${process.env.SUPABASE_FUNCTIONS_URL!.replace(/\/$/,'')}/process-events`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { apikey: anon, Authorization: `Bearer ${anon}`, 'x-kajola-worker-token': process.env.FLOW_WORKER_TOKEN! },
    });
    if (!response.ok) return { status: 'UNAVAILABLE' };
    const result = await response.json();
    return { status: 'OK', processed: Number(result.processed), failed: Number(result.failed) };
  } catch {
    return { status: 'UNAVAILABLE' };
  }
}
