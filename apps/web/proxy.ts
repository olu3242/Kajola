import { NextRequest, NextResponse } from 'next/server';
import { edgeHeaders } from './lib/edge-headers';
import { getRuntimeUser } from './lib/server-auth';
import { loginDestination, mayVisit } from './lib/navigation';
import { workerIdentity } from './app/api/internal/flow-worker/identity';

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  // Keep health available for revision checks. A Preview must never contact
  // an unapproved DB, even to refresh a cookie or authorize a readiness probe.
  if (process.env.VERCEL_ENV === 'preview' && pathname !== '/api/health' && !workerIdentity()) {
    return NextResponse.json({ code: 'STAGE_UNVERIFIED', error: 'Staging is not configured.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  if (pathname.startsWith('/api/')) return NextResponse.next();
  const isAuthRoute = pathname === '/auth/login' || pathname === '/auth/signup';
  // Refresh only an existing HTTP-only session. API authorization still checks
  // the active database actor on every call.
  let refreshed: string | undefined;
  const cookie = request.cookies.get('kajola-session')?.value;
  if (cookie && process.env.SUPABASE_FUNCTIONS_URL) {
    try {
      const current = JSON.parse(cookie);
      if (current.refresh_token && current.refresh_at <= Date.now()) {
        const result = await fetch(`${process.env.SUPABASE_FUNCTIONS_URL}/auth/refresh`, {
          method: 'POST', headers: edgeHeaders(), cache: 'no-store', redirect: 'error',
          signal: AbortSignal.timeout(4000), body: JSON.stringify({ refresh_token: current.refresh_token }),
        });
        if (result.ok) {
          const { access_token, refresh_token } = await result.json();
          refreshed = JSON.stringify({ access_token, refresh_token, refresh_at: Date.now() + 14 * 60_000 });
          request.cookies.set('kajola-session', refreshed);
        }
      }
    } catch { /* invalid or unavailable session is checked below */ }
  }
  const user = await getRuntimeUser(request);
  if (!user && !isAuthRoute) {
    const login = new URL('/auth/login', request.url);
    login.searchParams.set('redirect', pathname + search);
    return NextResponse.redirect(login);
  }
  if (user && (isAuthRoute || !mayVisit(user.role, pathname))) {
    return NextResponse.redirect(new URL(loginDestination(user.role, request.nextUrl.searchParams.get('redirect')), request.url));
  }
  const response = NextResponse.next();
  if (user && refreshed) response.cookies.set('kajola-session', refreshed, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: 7 * 86400 });
  return response;
}

export const config = {
  matcher: ['/api/:path*', '/artisan/:path*', '/dashboard/:path*', '/booking/:path*', '/payment/:path*',
    '/admin/:path*', '/owner/:path*', '/auth/login', '/auth/signup'],
};
