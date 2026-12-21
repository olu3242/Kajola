import { serve, json, errorResponse, createSupabaseClient, handleError, pilotTenant, ApiError } from '../_shared.ts';
import { publicSlot } from '../marketplace_contract.ts';

serve(async (req: Request) => {
  if (req.method !== 'GET') return errorResponse('Method not allowed', 405);
  try {
    const params = new URL(req.url).searchParams;
    const db = createSupabaseClient();
    const id = params.get('slot_id');
    const { data, error } = await db.rpc('list_marketplace_slots', {
      target_tenant: await pilotTenant(db),
      target_slot: id, target_artisan: params.get('artisan_id') ?? params.get('provider_id'),
      target_service: params.get('service_id'), row_limit: Number(params.get('limit')) || 50,
      row_offset: Number(params.get('offset')) || 0,
    });
    if (error) throw new ApiError('Availability unavailable', 503);
    const slots = (data ?? []).map(publicSlot);
    if (id && !slots.length) return errorResponse('Slot no longer available', 404);
    return json(id ? { booking_slot: slots[0] } : { slots, booking_slots: slots });
  } catch (error) {
    return handleError(error);
  }
});
