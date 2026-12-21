import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '../../apps/web/proxy';
import { GET as health } from '../../apps/web/app/api/health/route';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Preview routing', () => {
  it('stops unapproved dependencies before API dispatch, page authorization or token refresh', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    vi.stubEnv('KAJOLA_APPROVED_STAGE_REF', '');
    vi.stubEnv('SUPABASE_FUNCTIONS_URL', 'https://unconfigured.invalid/functions/v1');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    for (const path of ['/api/auth/login', '/api/payments/webhook', '/api/readiness', '/artisan/dashboard']) {
      const request = new NextRequest('https://preview.invalid'+path);
      request.cookies.set('kajola-session', JSON.stringify({ refresh_token: 'test', refresh_at: 1 }));
      const response = await proxy(request);
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe('STAGE_UNVERIFIED');
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('keeps revision identification available without declaring database readiness', async () => {
    vi.stubEnv('VERCEL_ENV','preview');
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA','b'.repeat(40));
    const routed = await proxy(new NextRequest('https://preview.invalid/api/health'));
    expect(routed.headers.get('x-middleware-next')).toBe('1');
    const response = await health();
    expect(await response.json()).toMatchObject({ status:'ok', environment:'preview', revision:'b'.repeat(40) });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
