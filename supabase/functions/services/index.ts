import { serve, json, errorResponse, createSupabaseClient, handleError, pilotTenant, ApiError } from '../_shared.ts';
import { serviceCard } from '../marketplace_contract.ts';

serve(async (req: Request) => {
  if (req.method !== 'GET') return errorResponse('Method not allowed', 405);
  try {
    const params = new URL(req.url).searchParams;
    const db = createSupabaseClient();
    const tenant = await pilotTenant(db);
    const service = params.get('service_id');
    const artisan = params.get('artisan_id');
    let query = db.from('services')
      .select('id,artisan_id,name,price_cents,duration_minutes,description,category,artisans!inner(id)')
      .eq('tenant_id', tenant).eq('status', 'published').eq('is_active', true).eq('currency', 'NGN')
      .gte('price_cents', 100).eq('artisans.tenant_id', tenant).eq('artisans.verified', true)
      .eq('artisans.is_active', true).eq('artisans.onboarding_status', 'verified');
    if (service) query = query.eq('id', service);
    if (artisan) query = query.eq('artisan_id', artisan);
    const offset = Math.max(0, Number(params.get('offset')) || 0);
    const limit = Math.min(100, Math.max(1, Number(params.get('limit')) || 20));
    const { data, error } = await query.order('created_at', { ascending: false }).range(offset, offset + limit - 1);
    if (error) throw new ApiError('Services unavailable', 503);
    const services = (data ?? []).map(serviceCard);
    if (service && !services.length) return errorResponse('Service unavailable', 404);
    return json(service ? { service: services[0] } : { services });
  } catch (error) {
    return handleError(error);
  }
});
