import { NextRequest } from 'next/server';
import { edgeHeaders } from './edge-headers';
import { isLocalMode } from './local-mode';
import { getSessionUser } from './session';

export type RuntimeUser = {
  id: string;
  role: string;
  tenant_id: string | null;
  isPlatformOperator: boolean;
};

export async function getRuntimeUser(req: NextRequest): Promise<RuntimeUser | null> {
  if (isLocalMode) {
    const user = getSessionUser(req);
    return user ? { id: user.id, role: user.role, tenant_id: user.tenant_id, isPlatformOperator: user.role === 'admin' } : null;
  }
  const token = extractToken(req);
  const url = process.env.SUPABASE_FUNCTIONS_URL;
  if (!token || !url) return null;
  try {
    const result = await fetch(`${url}/auth/session`, {
      method: 'POST', headers: edgeHeaders(token), redirect: 'error',
      body: '{}', cache: 'no-store', signal: AbortSignal.timeout(4000),
    });
    if (!result.ok) return null;
    const { user } = await result.json();
    if (!user?.id || !user.tenant_id || !user.role) return null;
    return { id: user.id, role: user.role, tenant_id: user.tenant_id, isPlatformOperator: user.role === 'super_admin' };
  } catch {
    return null;
  }
}

function extractToken(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (authorization?.startsWith('Bearer ')) return authorization.slice(7);
  const cookie = req.cookies.get('kajola-session')?.value;
  if (!cookie) return null;
  try { return String(JSON.parse(cookie)?.access_token ?? '') || null; } catch { return null; }
}
