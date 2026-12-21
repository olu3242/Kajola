import { workerIdentity } from '../internal/flow-worker/identity';

/** Configuration evidence only. The private Edge endpoint never contacts Paystack. */
export async function checkoutReadiness(env: NodeJS.ProcessEnv = process.env, request = fetch) {
  const identity = workerIdentity(env);
  const anon = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const token = env.FLOW_WORKER_TOKEN;
  if (!identity || !anon || !token || !/^sk_test_[a-zA-Z0-9]+$/.test(env.PAYSTACK_SECRET_KEY ?? '')
    || !/^pk_test_[a-zA-Z0-9]+$/.test(env.PAYSTACK_PUBLIC_KEY ?? '')) return 'BLOCKED';
  const sha = env.DEPLOYMENT_SHA ?? env.VERCEL_GIT_COMMIT_SHA;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha) || (identity.environment === 'preview' && identity.sha !== sha)) return 'BLOCKED';
  try {
    const db = new URL(env.NEXT_PUBLIC_SUPABASE_URL!);
    if (db.href !== db.origin + '/') return 'BLOCKED';
    const response = await request(db.origin + '/functions/v1/payments/readiness', {
      method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4000),
      headers: { apikey: anon, Authorization: `Bearer ${anon}`, 'x-kajola-worker-token': token },
    });
    if (!response.ok) return 'BLOCKED';
    const evidence = await response.json();
    if (evidence?.mode !== 'sandbox' || evidence.database !== db.origin
      || !Number.isSafeInteger(evidence.ceiling_kobo) || evidence.ceiling_kobo <= 0) return 'BLOCKED';
    const callback = new URL(evidence.callback);
    if (callback.protocol !== 'https:' || evidence.callback !== callback.origin + '/payment/callback') return 'BLOCKED';
    if (identity.environment === 'preview') {
      if (callback.origin !== identity.origin) return 'BLOCKED';
    } else if (!['127.0.0.1', 'localhost', '[::1]'].includes(callback.hostname)) return 'BLOCKED';
    return 'READY';
  } catch {
    return 'UNAVAILABLE';
  }
}
