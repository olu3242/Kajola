/** This worker is restricted to local Supabase or one approved Preview project.
 * The runner verifies all public identity fields again before posting a tick. */
export function workerIdentity(env: NodeJS.ProcessEnv = process.env) {
  try {
    if (env.KAJOLA_RUNTIME_MODE !== 'sandbox' || !env.NEXT_PUBLIC_SUPABASE_URL || !env.SUPABASE_FUNCTIONS_URL) return null;
    const database = new URL(env.NEXT_PUBLIC_SUPABASE_URL);
    const functions = new URL(env.SUPABASE_FUNCTIONS_URL);
    if (database.origin !== functions.origin || database.username || database.password || functions.username || functions.password) return null;
    if (functions.pathname.replace(/\/$/, '') !== '/functions/v1' || functions.search || functions.hash) return null;
    if (env.PAYSTACK_SECRET_KEY && !env.PAYSTACK_SECRET_KEY.startsWith('sk_test_')) return null;
    if (!env.VERCEL && !env.VERCEL_ENV && ['127.0.0.1', 'localhost', '[::1]'].includes(database.hostname)) {
      return { environment: 'local', database: 'loopback' };
    }
    const ref = env.KAJOLA_APPROVED_STAGE_REF;
    if (env.VERCEL_ENV !== 'preview' || !env.VERCEL_URL || !env.VERCEL_PROJECT_ID || !env.VERCEL_GIT_COMMIT_SHA
      || !ref || !/^[a-z0-9]{20}$/.test(ref) || database.origin !== `https://${ref}.supabase.co`) return null;
    return { environment: 'preview', database: ref, origin: `https://${env.VERCEL_URL}`,
      project: env.VERCEL_PROJECT_ID, sha: env.VERCEL_GIT_COMMIT_SHA };
  } catch {
    return null;
  }
}
