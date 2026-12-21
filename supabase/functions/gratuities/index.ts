import { ApiError, authenticateRequest, createSupabaseClient, errorResponse, handleError, serve } from '../_shared.ts';
import { checkout } from '../payments/sandbox.ts';

serve(async (req: Request) => {
  try {
    if (req.method !== 'POST') return errorResponse('Method not allowed', 405);
    const auth = await authenticateRequest(req);
    const body = await req.json();
    if (!body.booking_id || !Number.isSafeInteger(body.amount_kobo) || body.amount_kobo <= 0) {
      throw new ApiError('Booking and a positive integer tip in kobo are required', 400);
    }
    return await checkout(
      createSupabaseClient(),
      auth,
      body.booking_id,
      'TIP',
      body.method ?? 'card',
      body.amount_kobo,
    );
  } catch (error) {
    return handleError(error);
  }
});
