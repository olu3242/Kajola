import { NextRequest, NextResponse } from 'next/server';
import { isDurableMode, isLocalMode, runtimeConfigurationErrors, runtimeMode } from '@/lib/local-mode';
import { getRuntimeUser } from '@/lib/server-auth';
import { workerIdentity } from '../internal/flow-worker/identity';
import { checkoutReadiness } from './payment';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const requiredSchemaVersion = '20261221213812_certification_invariants';

async function authorized(req: NextRequest) {
  const probeToken = process.env.READINESS_PROBE_TOKEN;
  const supplied = req.headers.get('x-kajola-readiness-token');
  if (probeToken && supplied === probeToken) return true;
  return (await getRuntimeUser(req))?.isPlatformOperator === true;
}

export async function GET(req: NextRequest) {
  if (!(await authorized(req))) return NextResponse.json({ code: 'NOT_FOUND' }, { status: 404 });

  const configuration = runtimeConfigurationErrors();
  if (isLocalMode) {
    return NextResponse.json({
      status: 'BLOCKED', mode: runtimeMode,
      checks: { database: 'LOCAL_ONLY', migration_state: 'LOCAL_ONLY', orchestration_repository: 'LOCAL_ONLY', worker: 'UNAVAILABLE', timers: 'LOCAL_ONLY', outbox: 'LOCAL_ONLY', dead_letters: 'LOCAL_ONLY', recovery: 'LOCAL_ONLY', settlement: 'LOCAL_ONLY', reconciliation: 'LOCAL_ONLY', automation: 'LOCAL_ONLY', agentic: process.env.ANTHROPIC_API_KEY ? 'LOCAL_ONLY' : 'BLOCKED' },
      errors: configuration,
      deployment_sha: process.env.DEPLOYMENT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    }, { status: 503 });
  }

  if (!isDurableMode || configuration.length) {
    return NextResponse.json({ status: 'BLOCKED', mode: runtimeMode, checks: { configuration: 'BLOCKED' }, errors: configuration }, { status: 503 });
  }

  const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };
  const checks: Record<string, 'READY' | 'BLOCKED' | 'DEGRADED' | 'UNAVAILABLE' | 'LOCAL_ONLY' | 'OPTIONAL'> = {};
  const details: Record<string, unknown> = {};
  const target = workerIdentity();
  details.worker_target = target;
  checks.worker_target = target && process.env.FLOW_WORKER_TOKEN ? 'READY' : 'BLOCKED';
  const checkout = runtimeMode === 'sandbox' ? checkoutReadiness() : 'BLOCKED';

  try {
    const [schemaRows, flowRows, workerRows, timerRows, outboxRows, deadLetterRows, recoveryRows, settlementRows, reconciliationRows, automationRows, messages, eventFailures] = await Promise.all([
      dbFetch(`${baseUrl}/rest/v1/runtime_schema_versions?version=eq.${requiredSchemaVersion}&select=version&limit=1`, headers),
      dbFetch(`${baseUrl}/rest/v1/flow_instances?select=id&limit=1`, headers),
      dbFetch(`${baseUrl}/rest/v1/runtime_worker_heartbeats?worker_type=eq.flow-workflow&runtime_mode=eq.${runtimeMode}&select=worker_id,heartbeat_at,deployment_sha&order=heartbeat_at.desc&limit=1`, headers),
      dbFetch(`${baseUrl}/rest/v1/flow_timers?status=eq.SCHEDULED&wake_at=lte.${encodeURIComponent(new Date().toISOString())}&select=id&limit=100`, headers),
      dbFetch(`${baseUrl}/rest/v1/system_events?status=eq.pending&select=id,created_at&order=created_at.asc&limit=100`, headers),
      dbFetch(`${baseUrl}/rest/v1/workflow_dead_letters?status=eq.OPEN&select=id,created_at&order=created_at.asc&limit=100`, headers),
      dbFetch(`${baseUrl}/rest/v1/recovery_cases?state=in.(REQUIRED,ALTERNATIVES_AVAILABLE,AWAITING_CUSTOMER,REFUND_REQUIRED)&select=id,created_at&order=created_at.asc&limit=100`, headers),
      dbFetch(`${baseUrl}/rest/v1/settlements?status=in.(ELIGIBLE,QUEUED,PROCESSING,FAILED,RETRY_REQUIRED,HELD)&select=id,created_at&limit=100`, headers),
      dbFetch(`${baseUrl}/rest/v1/reconciliation_exceptions?state=in.(OPEN,INVESTIGATING)&select=id,created_at&limit=100`, headers),
      dbFetch(`${baseUrl}/rest/v1/automation_runs?status=in.(pending,running,failed,dead)&select=id,created_at&limit=100`, headers),
      dbFetch(`${baseUrl}/rest/v1/notifications?status=in.(QUEUED,RETRYING,DEAD_LETTER)&or=(next_attempt_at.is.null,next_attempt_at.lte.${encodeURIComponent(new Date().toISOString())})&select=id,status&limit=100`, headers),
      dbFetch(`${baseUrl}/rest/v1/system_events?or=(status.eq.failed,orchestration_status.eq.DEAD_LETTER)&select=id&limit=100`, headers),
    ]);
    checks.database = 'READY';
    checks.migration_state = schemaRows.length === 1 ? 'READY' : 'BLOCKED';
    checks.orchestration_repository = flowRows ? 'READY' : 'BLOCKED';
    const heartbeat = workerRows[0] as { heartbeat_at?: string; deployment_sha?: string } | undefined;
    const heartbeatAge = heartbeat?.heartbeat_at ? Date.now() - new Date(heartbeat.heartbeat_at).getTime() : Number.POSITIVE_INFINITY;
    const sha = process.env.DEPLOYMENT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA;
    checks.worker = !heartbeat ? 'UNAVAILABLE' : heartbeatAge >= 0 && heartbeatAge <= 120_000
      && sha && heartbeat.deployment_sha === sha ? 'READY' : 'DEGRADED';
    checks.timers = timerRows.length < 100 ? 'READY' : 'DEGRADED';
    checks.outbox = outboxRows.length < 100 && !eventFailures.length ? 'READY' : 'DEGRADED';
    checks.notifications = runtimeMode !== 'sandbox' ? 'BLOCKED' : messages.length < 100
      && !messages.some((row) => (row as {status: string}).status === 'DEAD_LETTER') ? 'READY' : 'DEGRADED';
    details.notification_channel = runtimeMode === 'sandbox' ? 'sandbox_in_app' : 'disabled';
    details.notification_backlog_sample_count = messages.length;
    details.failed_event_sample_count = eventFailures.length;
    checks.dead_letters = deadLetterRows.length === 0 ? 'READY' : 'DEGRADED';
    checks.recovery = recoveryRows.length < 100 ? 'READY' : 'DEGRADED';
    checks.settlement = settlementRows.length < 100 ? 'READY' : 'DEGRADED';
    checks.reconciliation = reconciliationRows.length === 0 ? 'READY' : 'DEGRADED';
    checks.automation = automationRows.length < 100 ? 'READY' : 'DEGRADED';
    details.worker_heartbeat_at = heartbeat?.heartbeat_at ?? null;
    details.worker_deployment_sha = heartbeat?.deployment_sha ?? null;
    details.due_timer_sample_count = timerRows.length;
    details.pending_outbox_sample_count = outboxRows.length;
    details.open_dead_letter_sample_count = deadLetterRows.length;
    details.recovery_backlog_sample_count = recoveryRows.length;
    details.settlement_backlog_sample_count = settlementRows.length;
    details.reconciliation_backlog_sample_count = reconciliationRows.length;
    details.automation_backlog_sample_count = automationRows.length;
  } catch (error) {
    checks.database = 'UNAVAILABLE';
    checks.migration_state = 'UNAVAILABLE';
    checks.orchestration_repository = 'UNAVAILABLE';
    checks.worker = 'UNAVAILABLE';
    checks.timers = 'UNAVAILABLE';
    checks.outbox = 'UNAVAILABLE';
    checks.dead_letters = 'UNAVAILABLE';
    checks.recovery = 'UNAVAILABLE';
    checks.settlement = 'UNAVAILABLE';
    checks.reconciliation = 'UNAVAILABLE';
    checks.automation = 'UNAVAILABLE';
    checks.notifications = 'UNAVAILABLE';
    details.dependency_error = error instanceof Error ? error.message : 'DEPENDENCY_UNAVAILABLE';
  }

  // Configuration evidence only. Payment verification and model execution
  // require their own external certification and are never sent by a probe.
  checks.paystack = await checkout;
  details.payment_evidence = checks.paystack === 'READY' ? 'web_and_edge_configuration_only' : 'unverified';
  checks.agentic = process.env.KAJOLA_REQUIRE_AI !== 'true' ? 'OPTIONAL' : process.env.ANTHROPIC_API_KEY ? 'READY' : 'BLOCKED';
  const ready = Object.values(checks).every((value) => value === 'READY' || value === 'OPTIONAL');
  return NextResponse.json({
    status: ready ? 'READY' : Object.values(checks).some((value) => value === 'UNAVAILABLE' || value === 'BLOCKED') ? 'BLOCKED' : 'DEGRADED', mode: runtimeMode, checks, details,
    errors: ready ? [] : [...configuration, 'DEPENDENCY_UNAVAILABLE'],
    deployment_sha: process.env.DEPLOYMENT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? null,
  }, { status: ready ? 200 : 503 });
}

async function dbFetch(url: string, headers: Record<string, string>) {
  const response = await fetch(url, { headers, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`SUPABASE_${response.status}`);
  return await response.json() as unknown[];
}
