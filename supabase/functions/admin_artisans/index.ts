import { serve, json, errorResponse, createSupabaseClient, authenticateRequest, handleError, ApiError } from '../_shared.ts';

serve(async (req: Request) => {
  try {
    const actor = await authenticateRequest(req);
    if (!['tenant_admin', 'super_admin'].includes(actor.role)) return errorResponse('Admin access required', 403);
    const db = createSupabaseClient();
    const url = new URL(req.url);
    const action = url.pathname.split('/').filter(Boolean).at(-1);
    if (req.method === 'GET' && action === 'verifications') {
      const { data, error } = await db.from('artisan_verifications')
        .select('id,type,status,artisan_id,notes,created_at,artisans!inner(id,business_name,category,city,onboarding_status)')
        .eq('artisans.tenant_id', actor.tenant_id).eq('status', url.searchParams.get('status') ?? 'pending')
        .order('created_at', { ascending: true });
      if (error) throw new ApiError('Verification queue unavailable', 503);
      return json({ verifications: data });
    }
    if (req.method === 'POST' && (action === 'approve' || action === 'reject')) {
      const { artisan_id, verification_id, notes } = await req.json();
      if (!artisan_id || !verification_id || (action === 'reject' && !notes?.trim())) {
        return errorResponse('Provider, verification and a reason for rejection are required', 400);
      }
      const { data, error } = await db.rpc('decide_provider_verification', {
        target_actor: actor.sub, target_artisan: artisan_id, target_verification: verification_id,
        approve: action === 'approve', reason: notes?.trim() || null,
      });
      if (error) return errorResponse('Verification unavailable or provider not ready', 409);
      return json({ artisan: Array.isArray(data) ? data[0] : data });
    }
    return errorResponse('Not found', 404);
  } catch (error) {
    return handleError(error);
  }
});
