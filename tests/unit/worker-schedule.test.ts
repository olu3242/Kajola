import { describe, expect, it } from 'vitest';
import { runWorkerOnce, workerConfig } from '../../scripts/certification/worker.mjs';
import { workerIdentity } from '../../apps/web/app/api/internal/flow-worker/identity';

const ref = 'a'.repeat(20);
const worker = { FLOW_WORKER_TOKEN: 'worker-test', READINESS_PROBE_TOKEN: 'probe-test' };
const preview = {
  ...worker, KAJOLA_WORKER_ORIGIN: 'https://kajola-123-team.vercel.app',
  KAJOLA_APPROVED_PREVIEW_ORIGIN: 'https://kajola-123-team.vercel.app',
  KAJOLA_APPROVED_STAGE_REF: ref, KAJOLA_APPROVED_PREVIEW_SHA: 'b'.repeat(40),
  KAJOLA_APPROVED_VERCEL_PROJECT_ID: 'prj_example', VERCEL_AUTOMATION_BYPASS_SECRET: 'preview-test',
};
const server = {
  KAJOLA_RUNTIME_MODE: 'sandbox', NODE_ENV: 'test', VERCEL_ENV: 'preview',
  VERCEL_URL: 'kajola-123-team.vercel.app', VERCEL_PROJECT_ID: 'prj_example',
  VERCEL_GIT_COMMIT_SHA: 'b'.repeat(40), KAJOLA_APPROVED_STAGE_REF: ref,
  NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`,
  SUPABASE_FUNCTIONS_URL: `https://${ref}.supabase.co/functions/v1`,
} as const;

function probe(target: unknown) {
  return Response.json({ mode: 'sandbox', deployment_sha: server.VERCEL_GIT_COMMIT_SHA,
    checks: { migration_state: 'READY', database: 'READY', worker_target: 'READY', worker: 'UNAVAILABLE' },
    details: { worker_target: target } }, { status: 503 });
}

describe('private sandbox schedule without any real HTTP calls', () => {
  it('refuses production, a live key, untrusted function targets and implicit approval', () => {
    expect(workerIdentity({ ...server, VERCEL_ENV: 'production' })).toBeNull();
    expect(workerIdentity({ ...server, PAYSTACK_SECRET_KEY: 'live' })).toBeNull();
    expect(workerIdentity({ ...server, SUPABASE_FUNCTIONS_URL: 'https://example.invalid/functions/v1' })).toBeNull();
    expect(() => workerConfig({ ...preview, KAJOLA_APPROVED_PREVIEW_ORIGIN: undefined })).toThrow('APPROVAL');
    expect(() => workerConfig({ ...preview, KAJOLA_WORKER_ORIGIN: 'https://kajola.vercel.app' })).toThrow('APPROVAL');
  });

  it('requires loopback Supabase as well as loopback Next', async () => {
    await expect(runWorkerOnce(worker, async () => probe(workerIdentity(server)))).rejects.toThrow('LOCAL_DATABASE_REQUIRED');
    const identity = workerIdentity({ NODE_ENV: 'test', KAJOLA_RUNTIME_MODE: 'sandbox',
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_FUNCTIONS_URL: 'http://127.0.0.1:54321/functions/v1' });
    expect(await runWorkerOnce(worker, async () => probe(identity), true)).toEqual({ status: 'IDENTITY_CHECKED', environment: 'local' });
  });

  it('does not transmit credentials to an unprotected preview or post on mismatches', async () => {
    await expect(runWorkerOnce(preview, async (_: string, init: RequestInit) => {
      expect(init.headers).toBeUndefined();
      return new Response(null, { status: 200 });
    })).rejects.toThrow('PROTECTION');
    for (const field of ['database','origin','project','sha','environment']) {
      await expect(runWorkerOnce(preview, async (_: string, init: RequestInit) => {
        expect(init.method).not.toBe('POST');
        return !init.headers ? new Response(null, { status: 401 }) : probe({ ...workerIdentity(server), [field]: 'different' });
      })).rejects.toThrow('STAGE_IDENTITY_MISMATCH');
    }
  });

  it('recognizes only a sign-in challenge for the approved resource and never follows it', async () => {
    const target = preview.KAJOLA_WORKER_ORIGIN + '/api/readiness';
    const login = 'https://vercel.com/sso-api?nonce=test&url=' + encodeURIComponent(target);
    for (const location of [login, login.replace('vercel.com','example.invalid'), login+'wrong', login+'&url=extra', '/']) {
      let probes = 0;
      const check = runWorkerOnce(preview, async (url: string, init: RequestInit) => {
        expect(url).toBe(target);
        if (!init.headers) {
          expect(init.redirect).toBe('manual');
          return new Response(null, { status:302, headers:{location} });
        }
        probes++;
        expect(init.redirect).toBe('error');
        return probe(workerIdentity(server));
      }, true);
      if (location === login) await expect(check).resolves.toMatchObject({ status:'IDENTITY_CHECKED' });
      else await expect(check).rejects.toThrow('PREVIEW_PROTECTION_NOT_CONFIRMED');
      expect(probes).toBe(location === login ? 1 : 0);
    }
  });

  it('accepts protected Preview only at the expected project, revision and database', async () => {
    let posts = 0;
    const mock = async (url: string, init: RequestInit) => {
      if (!init.headers) return new Response(null, { status: 401 });
      const headers = new Headers(init.headers);
      if (init.method !== 'POST') {
        expect(headers.has('x-kajola-worker-token')).toBe(false);
        return probe(workerIdentity(server));
      }
      posts++;
      expect(url).toBe(preview.KAJOLA_WORKER_ORIGIN + '/api/internal/flow-worker');
      expect(init.redirect).toBe('error');
      expect(headers.get('x-kajola-expected-sha')).toBe(server.VERCEL_GIT_COMMIT_SHA);
      return Response.json({ mode: 'sandbox', status: 'ok', work: { completed: 3, retried: 0, deadLettered: 0 }, expired: 1 });
    };
    expect(await runWorkerOnce(preview, mock, true)).toMatchObject({ status: 'IDENTITY_CHECKED' });
    expect(posts).toBe(0);
    expect(await runWorkerOnce(preview, mock)).toMatchObject({ completed: 3 });
    expect(posts).toBe(1);
  });
});
