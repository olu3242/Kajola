import { NextRequest, NextResponse } from 'next/server';
import { edgeHeaders } from '@/lib/edge-headers';
import { isLocalMode } from '@/lib/local-mode';
import { handleLogin } from '@/lib/local-handlers';

const FUNCTIONS_URL = process.env.SUPABASE_FUNCTIONS_URL;
const COOKIE_NAME   = 'kajola-session';
const COOKIE_OPTS   = {
  httpOnly: true,
  secure:   process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  path:     '/',
  maxAge:   60 * 60 * 24 * 7, // 7 days
};

async function proxyToFunction(action: string, body: unknown, req: NextRequest) {
  if (!['signup', 'login', 'send-otp', 'logout', 'refresh'].includes(action)) {
    return NextResponse.json({ error: 'Unknown auth action' }, { status: 404 });
  }
  const clear = () => {
    const response = NextResponse.json({ ok: true });
    response.cookies.set(COOKIE_NAME, '', { ...COOKIE_OPTS, maxAge: 0 });
    return response;
  };
  try {
    if (!FUNCTIONS_URL) throw new Error('Auth unavailable');
    if (action === 'logout' || action === 'refresh') {
      const session = JSON.parse(req.cookies.get(COOKIE_NAME)?.value ?? '{}');
      if (!session.refresh_token) return action === 'logout' ? clear() : NextResponse.json({ error: 'Sign in again' }, { status: 401 });
      body = { refresh_token: session.refresh_token };
    }
    const upstream = await fetch(`${FUNCTIONS_URL}/auth/${action}`, {
      method: 'POST', headers: edgeHeaders(), redirect: 'error', body: JSON.stringify(body),
      cache: 'no-store', signal: AbortSignal.timeout(12000),
    });
    if (action === 'logout' && (upstream.ok || upstream.status === 401)) return clear();
    const data = await upstream.json();
    if (upstream.ok && data.access_token && data.refresh_token) {
      const response = NextResponse.json({ ok: true, user: data.user });
      response.cookies.set(COOKIE_NAME, JSON.stringify({
        access_token: data.access_token, refresh_token: data.refresh_token, refresh_at: Date.now() + 14 * 60_000,
      }), COOKIE_OPTS);
      return response;
    }
    return NextResponse.json(data, { status: upstream.status });
  } catch {
    return NextResponse.json({ error: 'Authentication service unavailable' }, { status: 503 });
  }
}

export async function POST(
  req: NextRequest,
  { params: pending }: { params: Promise<{ action: string }> }
) {
  const params = await pending;
  const action = params.action;

  if (isLocalMode) {
    if (action === 'send-otp') {
      return NextResponse.json({ ok: true, message: 'OTP sent (test: 123456)' });
    }

    if (action === 'login') {
      const body = await req.json();
      // Accept both `otp_code` (frontend) and `otp` (tests)
      const result = await handleLogin({ phone: body.phone, otp: body.otp_code ?? body.otp ?? '' });
      if (!result.ok || !result.user) {
        return NextResponse.json({ ok: false, error: result.error }, { status: 401 });
      }
      const user = result.user;
      const accessToken = `local:${user.id}:${user.role}`;
      const sessionPayload = JSON.stringify({ access_token: accessToken, refresh_token: '' });
      const res = NextResponse.json({ ok: true, user });
      res.cookies.set(COOKIE_NAME, sessionPayload, COOKIE_OPTS);
      return res;
    }

    if (action === 'logout') {
      const res = NextResponse.json({ ok: true });
      res.cookies.set(COOKIE_NAME, '', { ...COOKIE_OPTS, maxAge: 0 });
      return res;
    }

    return NextResponse.json({ error: 'Unknown auth action' }, { status: 400 });
  }

  return proxyToFunction(action, await req.json().catch(() => ({})), req);
}
