import { serve, json, errorResponse, createSupabaseClient, pilotTenant, handleError, ApiError } from '../_shared.ts';
import { matchesProvider, providerCard, serviceCard } from '../marketplace_contract.ts';

serve(async (req: Request) => {
  if (req.method !== 'GET') return errorResponse('Method not allowed', 405);
  try {
    const url = new URL(req.url);
    const segments = url.pathname.split('/').filter(Boolean);
    const [id, resource] = segments.slice(segments.lastIndexOf('artisans') + 1);
    const artisanId = id || url.searchParams.get('id');
    const db = createSupabaseClient();
    const tenant = await pilotTenant(db);
    let query = db.from('artisans')
      .select('id,business_name,category,city,state,profile_photo_url,description,headline,rating,reviews_count,profile_media,artisan_stats(completed_jobs,avg_rating,total_reviews,trust_score),services!inner(id,name,price_cents,duration_minutes,category,description)')
      .eq('tenant_id', tenant).eq('verified', true).eq('is_active', true).eq('onboarding_status', 'verified')
      .eq('services.tenant_id', tenant).eq('services.status', 'published').eq('services.is_active', true)
      .eq('services.currency', 'NGN').gte('services.price_cents', 100).order('created_at', { ascending: false });
    if (artisanId) query = query.eq('id', artisanId);
    // The invitation-only catalog is bounded. Apply filters before page slicing.
    const { data, error } = await query.limit(100);
    if (error) throw new ApiError('Catalog unavailable', 503);
    if (artisanId && !data?.length) return errorResponse('Provider unavailable', 404);
    if (artisanId && resource === 'services') return json({ services: data![0].services.map(serviceCard) });
    if (artisanId && resource === 'reviews') {
      const reviews = await db.from('reviews').select('id,rating,comment,created_at')
        .eq('tenant_id', tenant).eq('artisan_id', artisanId).is('flagged_at', null).order('created_at', { ascending: false }).limit(50);
      if (reviews.error) throw new ApiError('Reviews unavailable', 503);
      return json({ reviews: reviews.data });
    }
    if (resource) return errorResponse('Unknown provider resource', 404);
    const cards = await Promise.all((data ?? []).map(async row => {
      const inventory = await db.rpc('list_marketplace_slots', { target_tenant: tenant, target_artisan: row.id, row_limit: 1 });
      if (inventory.error) throw new ApiError('Availability unavailable', 503);
      return providerCard(row, inventory.data?.[0]?.start_at);
    }));
    if (artisanId) return json({ artisan: cards[0] });
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
    const results = cards.filter(card => matchesProvider(card, url.searchParams)).sort((a,b) => b.trust_score - a.trust_score);
    return json({ artisans: results.slice(offset, offset + limit), related: false });
  } catch (error) {
    return handleError(error);
  }
});
