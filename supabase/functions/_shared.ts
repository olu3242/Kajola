import { serve } from 'https://deno.land/std@0.205.0/http/server.ts';
import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.30.0';
import { jwtVerify } from 'npm:jose@6.1.3';

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export function errorResponse(message: string, status = 400) {
  return json({ error: message }, status);
}

export class ApiError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function getEnv(name: string) {
  const value = Deno.env.get(name);
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

export async function pilotTenant(db = createSupabaseClient()) {
  const slug = Deno.env.get('KAJOLA_PILOT_TENANT_SLUG');
  if (!slug) throw new ApiError('Marketplace not configured', 503);
  const { data, error } = await db.from('tenants').select('id').eq('slug', slug).single();
  if (error || !data) throw new ApiError('Marketplace unavailable', 503);
  return data.id as string;
}

export async function sessionKey() {
  const secret = Deno.env.get('KAJOLA_SESSION_SECRET');
  if (!secret || new TextEncoder().encode(secret).length < 32) throw new ApiError('Sessions unavailable', 503);
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

// Resolve the actor on every request, including refreshes. A signed role alone
// cannot keep a suspended user or a revoked session active.
export async function resolveSession(token: string, type: 'access' | 'refresh') {
  const key = await sessionKey();
  const payload = await jwtVerify(token, key, { algorithms: ['HS256'], issuer: 'kajola', audience: 'marketplace' }).then(result => result.payload).catch(() => null);
  if (!payload || payload.type !== type || !payload.sub || typeof payload.sid !== 'string' ||
      typeof payload.exp !== 'number' || payload.exp <= Date.now() / 1000) throw new ApiError('Unauthorized', 401);
  const db = createSupabaseClient();
  const { data, error } = await db.from('marketplace_sessions')
    .select('id,users!inner(id,role,tenant_id,is_active,tenants!inner(slug))')
    .eq('id', payload.sid).eq('user_id', payload.sub).is('revoked_at', null)
    .gt('expires_at', new Date().toISOString()).maybeSingle();
  if (error) throw new ApiError('Session validation unavailable', 503);
  const user = data?.users;
  if (!user?.is_active || !user.tenant_id || !user.tenants?.slug || user.tenants.slug !== Deno.env.get('KAJOLA_PILOT_TENANT_SLUG') ||
      user.role !== payload.role || user.tenant_id !== payload.tenant_id) throw new ApiError('Unauthorized', 401);
  return { sub: user.id as string, role: user.role as string, tenant_id: user.tenant_id as string, sid: payload.sid };
}

export async function authenticateRequest(req: Request) {
  const authHeader = req.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) throw new ApiError('Unauthorized', 401);
  return await resolveSession(authHeader.slice(7), 'access');
}

export function handleError(err: unknown) {
  if (err instanceof ApiError) {
    console.error('Kajola API error', { status: err.status, category: err.message.split(':')[0] });
    return errorResponse(err.message, err.status);
  }
  console.error('Kajola API error', { category: err instanceof Error ? err.name : 'UNKNOWN_ERROR' });
  return errorResponse('Internal server error', 500);
}

export function createSupabaseClient(): SupabaseClient {
  const url = getEnv('SUPABASE_URL');
  const key = getEnv('SUPABASE_SERVICE_ROLE_KEY');
  return createClient(url, key);
}

export { serve };
