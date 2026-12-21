import { serve, json, errorResponse, createSupabaseClient, sessionKey, authenticateRequest,
  resolveSession, pilotTenant, ApiError, handleError } from '../_shared.ts';
import { SignJWT } from 'npm:jose@6.1.3';

type Actor = { sub: string; role: string; tenant_id: string; sid: string };
const sessionLifetime = 7 * 24 * 3600;

async function tokens(actor: Actor) {
  const key = await sessionKey();
  const issue = (type: string, age: number) => new SignJWT({ ...actor, type })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuer('kajola').setAudience('marketplace')
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + age).sign(key);
  return json({ user: { id: actor.sub, role: actor.role, tenant_id: actor.tenant_id },
    access_token: await issue('access', 900), refresh_token: await issue('refresh', sessionLifetime) });
}

async function otpDigest(tenantId: string, phone: string, purpose: string, code: string) {
  const digest = await crypto.subtle.sign('HMAC', await sessionKey(),
    new TextEncoder().encode(JSON.stringify(['otp', tenantId, phone, purpose, code])));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

serve(async (req: Request) => {
  try {
    if (req.method !== 'POST') return errorResponse('Method not allowed', 405);
    const action = new URL(req.url).pathname.split('/').filter(Boolean).at(-1);
    const body = await req.json().catch(() => ({}));
    const db = createSupabaseClient();
    if (action === 'session') {
      const actor = await authenticateRequest(req);
      return json({ user: { id: actor.sub, role: actor.role, tenant_id: actor.tenant_id } });
    }
    if (action === 'refresh' || action === 'logout') {
      const actor = body.refresh_token ? await resolveSession(body.refresh_token, 'refresh') : await authenticateRequest(req);
      if (action === 'refresh') {
        if (!body.refresh_token) return errorResponse('Refresh required', 401);
        return await tokens(actor);
      }
      const { error } = await db.from('marketplace_sessions').update({ revoked_at: new Date().toISOString() }).eq('id', actor.sid);
      if (error) throw new ApiError('Sign out unavailable', 503);
      return json({ success: true });
    }
    if (!['signup', 'login', 'send-otp'].includes(action ?? '')) return errorResponse('Unknown auth action', 404);
    const phone = String(body.phone ?? '').replace(/[\s-]/g, '').replace(/^0/, '+234');
    const purpose = action === 'send-otp' ? body.purpose ?? 'login' : action;
    if (!/^[+]234\d{10}$/.test(phone) || !['signup', 'login'].includes(purpose)) return errorResponse('Invalid phone or purpose', 400);
    const tenantId = await pilotTenant(db);
    if (action === 'send-otp') {
      const allowed = Deno.env.get('KAJOLA_OTP_SANDBOX_PHONES')?.split(',').map(value => value.trim());
      if (!allowed?.includes(phone)) return errorResponse('This number is outside the approved sandbox', 403);
      const eligible = purpose === 'signup'
        ? await db.from('pilot_invitations').select('phone').eq('tenant_id', tenantId).eq('phone', phone)
            .is('accepted_at', null).gt('expires_at', new Date().toISOString()).maybeSingle()
        : await db.from('users').select('id').eq('tenant_id', tenantId).eq('phone', phone).eq('is_active', true).maybeSingle();
      if (eligible.error) throw new ApiError('Enrollment unavailable', 503);
      if (!eligible.data) return errorResponse('No active invitation or account for this number', 403);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 900000 + 100000);
      const { data: id, error } = await db.rpc('issue_pilot_otp', {
        target_phone: phone, target_purpose: purpose, code_digest: await otpDigest(tenantId, phone, purpose, code),
      });
      if (error) throw new ApiError('OTP unavailable', 503);
      if (!id) return errorResponse('Please wait before requesting another code', 429);
      try {
        await deliverOtp(phone, code);
      } catch (error) {
        await db.from('auth_otps').update({ is_used: true }).eq('id', id);
        throw error;
      }
      return json({ sent: true });
    }
    const name = String(body.full_name ?? '').trim();
    const email = String(body.email ?? '').trim().toLowerCase();
    if (action === 'signup' && (!name || name.length > 120 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      return errorResponse('Name and email are required', 400);
    }
    const { data: valid, error } = await db.rpc('consume_pilot_otp', {
      target_phone: phone, target_purpose: purpose, code_digest: await otpDigest(tenantId, phone, purpose, String(body.otp_code ?? '')),
    });
    if (error) throw new ApiError('OTP unavailable', 503);
    if (valid !== true) return errorResponse('Invalid or expired code', 401);
    const account = action === 'signup'
      ? await db.rpc('accept_pilot_invite', { target_tenant: tenantId, target_phone: phone, target_name: name, target_email: email })
      : await db.from('users').select('id,tenant_id,role,is_active').eq('tenant_id', tenantId).eq('phone', phone).single();
    const user = Array.isArray(account.data) ? account.data[0] : account.data;
    if (account.error || !user?.is_active || user.tenant_id !== tenantId) return errorResponse('Enrollment or login unavailable', 403);
    const session = await db.from('marketplace_sessions').insert({
      user_id: user.id, expires_at: new Date(Date.now() + sessionLifetime * 1000).toISOString(),
    }).select('id').single();
    if (session.error || !session.data) throw new ApiError('Session unavailable', 503);
    return await tokens({ sub: user.id, role: user.role, tenant_id: user.tenant_id, sid: session.data.id });
  } catch (error) {
    return handleError(error);
  }
});

async function deliverOtp(phone: string, code: string): Promise<void> {
  const termiiKey = Deno.env.get('TERMII_API_KEY');
  if (!termiiKey) {
    throw new ApiError('DEPENDENCY_UNAVAILABLE: TERMII_API_KEY_MISSING', 503);
  }

  const senderId = Deno.env.get('TERMII_SENDER_ID') ?? 'Kajola';
  const message = `Your Kajola verification code is ${code}. Valid for 10 minutes. Do not share this code.`;

  const resp = await fetch('https://api.ng.termii.com/api/sms/send', {
    method: 'POST', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: phone,
      from: senderId,
      sms: message,
      type: 'plain',
      api_key: termiiKey,
      channel: 'dnd',
    }),
  });

  if (!resp.ok) {
    console.error('Termii SMS delivery failed', { status: resp.status });
    throw new ApiError('OTP_DELIVERY_FAILED', 502);
  }
}
