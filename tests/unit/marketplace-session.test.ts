import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { edgeHeaders } from '../../apps/web/lib/edge-headers';
import { matchesSessionUser, sessionCredential } from '../../supabase/functions/session_contract';

const principal = {
  id: 'user-1', tenant_id: 'market-1', role: 'artisan', is_active: true, tenants: { slug: 'pilot' },
};
const claims = { sub: principal.id, tenant_id: principal.tenant_id, role: principal.role };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('Gateway and marketplace actor contracts', () => {
  it('uses separate credentials for project routing and actor resolution', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'public-project-key');
    const headers = edgeHeaders('application-session');
    expect(headers.get('authorization')).toBe('Bearer public-project-key');
    expect(headers.get('apikey')).toBe('public-project-key');
    expect(sessionCredential(headers)).toBe('application-session');
    expect(sessionCredential(new Headers({ authorization: 'Bearer direct-session' }))).toBe('direct-session');
    headers.set('x-kajola-session', '');
    expect(sessionCredential(headers)).toBeNull();
  });

  it('refuses requests without gateway configuration', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');
    expect(() => edgeHeaders('application-session')).toThrow('SUPABASE_ANON_KEY_MISSING');
  });

  it('requires matching active user, role, invitation tenant, and environment', () => {
    expect(matchesSessionUser(claims, principal, 'pilot')).toBe(true);
    expect(matchesSessionUser(claims, null, 'pilot')).toBe(false);
    expect(matchesSessionUser(claims, principal, undefined)).toBe(false);
    expect(matchesSessionUser(claims, principal, 'another-market')).toBe(false);
    for (const mismatch of [{ id: 'other' }, { tenant_id: 'other' }, { role: 'client' }, { is_active: false }]) {
      expect(matchesSessionUser(claims, { ...principal, ...mismatch }, 'pilot')).toBe(false);
    }
  });

  it('forwards the signed cookie and original request body without client header overrides', async () => {
    vi.stubEnv('SUPABASE_FUNCTIONS_URL', 'https://example.invalid/functions/v1');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'public-project-key');
    const calls: RequestInit[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      calls.push(init);
      return Response.json({ ok: true });
    });
    const { forwardToFunction } = await import('../../apps/web/app/api/_proxy');
    const body = '{ "slot_id": "one" }';
    const req = new NextRequest('https://app.invalid/api/bookings', {
      method: 'POST', body, headers: { 'x-kajola-session': 'ignored', 'x-paystack-signature': 'test-signature' },
    });
    req.cookies.set('kajola-session', JSON.stringify({ access_token: 'actor-access', refresh_token: 'not-forwarded' }));
    expect((await forwardToFunction('bookings', req)).ok).toBe(true);
    expect(calls).toHaveLength(1);
    const headers = new Headers(calls[0].headers);
    expect(sessionCredential(headers)).toBe('actor-access');
    expect(headers.get('authorization')).toBe('Bearer public-project-key');
    expect(headers.get('x-paystack-signature')).toBe('test-signature');
    expect(calls[0].body).toBe(body);
  });
});
