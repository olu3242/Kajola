// Run a protected worker from an operator machine without a hosted cron.
// The caller is responsible for separately authorizing an isolated staging target.
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

function requireCondition(value, code) {
  if (!value) throw new Error(code);
}

// Vercel may challenge an unsigned GET with a sign-in redirect. Inspect it
// locally. Never follow a redirect or send any request to the sign-in URL.
function previewChallenge(response, target) {
  if ([401, 403].includes(response.status)) return true;
  if (response.status !== 302) return false;
  try {
    const login = new URL(response.headers.get('location'));
    return login.origin === 'https://vercel.com' && login.pathname === '/sso-api'
      && !login.username && !login.password && !login.hash
      && login.searchParams.getAll('url').length === 1 && login.searchParams.get('url') === target
      && Boolean(login.searchParams.get('nonce'));
  } catch { return false; }
}

export function workerConfig(env) {
  const target = env.KAJOLA_WORKER_ORIGIN ?? 'http://127.0.0.1:3000';
  const { origin, hostname, protocol } = new URL(target);
  requireCondition(target === origin, 'EXPECTED_EXACT_ORIGIN');
  const local = ['127.0.0.1', '[::1]'].includes(hostname) && protocol === 'http:';
  if (!local) {
    requireCondition(protocol === 'https:' && /^kajola-[a-z0-9]+-[a-z0-9-]+\.vercel\.app$/.test(hostname)
      && env.KAJOLA_APPROVED_PREVIEW_ORIGIN === origin, 'PREVIEW_APPROVAL_REQUIRED');
    requireCondition(/^prj_[a-z0-9]+$/i.test(env.KAJOLA_APPROVED_VERCEL_PROJECT_ID ?? '')
      && /^[a-f0-9]{40}$/.test(env.KAJOLA_APPROVED_PREVIEW_SHA ?? '')
      && /^[a-z0-9]{20}$/.test(env.KAJOLA_APPROVED_STAGE_REF ?? ''), 'STAGE_IDENTITY_REQUIRED');
    requireCondition(env.VERCEL_AUTOMATION_BYPASS_SECRET, 'PROTECTED_AUTOMATION_CREDENTIAL_REQUIRED');
  }
  requireCondition(env.FLOW_WORKER_TOKEN && env.READINESS_PROBE_TOKEN, 'WORKER_AND_PROBE_TOKENS_REQUIRED');
  return { origin, local };
}

export async function runWorkerOnce(env, request = fetch, checkOnly = false) {
  const { origin, local } = workerConfig(env);
  const target = origin + '/api/readiness';
  const headers = {};
  if (!local) {
    // Require protection on this exact deployment before attaching any credentials.
    const challenge = await request(target, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    requireCondition(previewChallenge(challenge, target), 'PREVIEW_PROTECTION_NOT_CONFIRMED');
    headers['x-vercel-protection-bypass'] = env.VERCEL_AUTOMATION_BYPASS_SECRET;
  }
  const probe = await request(target, {
    headers: { ...headers, 'x-kajola-readiness-token': env.READINESS_PROBE_TOKEN },
    redirect: 'error', signal: AbortSignal.timeout(12000),
  });
  // A cold worker has no heartbeat. Require schema and database but permit a
  // missing heartbeat or a recoverable backlog on the initial tick.
  requireCondition([200,503].includes(probe.status), 'PROBE_DENIED');
  const status = await probe.json();
  const actual = status.details?.worker_target;
  requireCondition(status.mode === 'sandbox' && status.checks?.migration_state === 'READY'
    && status.checks?.database === 'READY' && status.checks?.worker_target === 'READY', 'SANDBOX_UNAVAILABLE');
  if (local) {
    requireCondition(actual?.environment === 'local' && actual.database === 'loopback', 'LOCAL_DATABASE_REQUIRED');
  } else {
    requireCondition(actual?.environment === 'preview' && actual.project === env.KAJOLA_APPROVED_VERCEL_PROJECT_ID
      && actual.origin === origin && actual.database === env.KAJOLA_APPROVED_STAGE_REF
      && actual.sha === env.KAJOLA_APPROVED_PREVIEW_SHA && status.deployment_sha === actual.sha, 'STAGE_IDENTITY_MISMATCH');
    headers['x-kajola-expected-sha'] = actual.sha;
  }
  if (checkOnly) return { status: 'IDENTITY_CHECKED', environment: actual.environment };
  const response = await request(origin + '/api/internal/flow-worker', {
    method: 'POST', headers: { ...headers, 'x-kajola-worker-token': env.FLOW_WORKER_TOKEN },
    redirect: 'error', signal: AbortSignal.timeout(55000),
  });
  requireCondition(response.ok, 'WORKER_UNAVAILABLE');
  const result = await response.json();
  requireCondition(result.mode === 'sandbox' && result.status === 'ok', 'WORKER_FAILED');
  return { status: 'OK', environment: actual.environment, completed: Number(result.work?.completed),
    retried: Number(result.work?.retried), dead: Number(result.work?.deadLettered), expired: Number(result.expired) };
}

async function main() {
  const args = process.argv.slice(2);
  requireCondition(args.length === 1 && ['--check','--once','--watch'].includes(args[0]), 'SPECIFY_CHECK_ONCE_OR_WATCH');
  do {
    const startedAt = Date.now();
    const result = await runWorkerOnce(process.env, fetch, args[0] === '--check');
    console.info(JSON.stringify({ at: new Date().toISOString(), ...result }));
    if (args[0] !== '--watch') return;
    // Single flight. Skip missed intervals instead of launching overlapping ticks.
    const elapsed = Date.now() - startedAt;
    await delay(60000 - (elapsed % 60000));
  } while (true);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(/^[A-Z_]+$/.test(error.message) ? error.message : 'WORKER_CHECK_FAILED');
    process.exitCode = 1;
  });
}
