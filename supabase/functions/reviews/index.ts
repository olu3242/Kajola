import {
  ApiError,
  authenticateRequest,
  createSupabaseClient,
  errorResponse,
  handleError,
  json,
  serve,
} from '../_shared.ts';

const allowedTags = new Set([
  'fast',
  'professional',
  'clean',
  'great_value',
  'on_time',
  'late',
  'rude',
  'poor_quality',
]);

serve(async (req: Request) => {
  try {
    const supabase = createSupabaseClient();
    const url = new URL(req.url);
    const path = url.pathname.split('/').filter(Boolean);

    if (req.method === 'POST' && path.length === 1) {
      const auth = await authenticateRequest(req);
      return await createReview(supabase, auth, await req.json());
    }

    if (req.method === 'GET' && path.length === 3 && path[0] === 'artisans' && path[2] === 'reviews') {
      return await listArtisanReviews(supabase, path[1], url.searchParams);
    }

    return errorResponse('Method not allowed', 405);
  } catch (err) {
    return handleError(err);
  }
});

async function createReview(supabase: ReturnType<typeof createSupabaseClient>, auth: any, body: any) {
  const { booking_id, rating, comment = '', tags = [] } = body;
  if (!booking_id || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new ApiError('booking_id and rating between 1 and 5 are required', 400);
  }
  if (auth.role !== 'client') throw new ApiError('Forbidden', 403);

  if (typeof comment !== 'string' || comment.length > 2000) throw new ApiError('Invalid review comment', 400);
  const cleanTags = Array.isArray(tags)
    ? [...new Set(tags.map((tag) => String(tag).trim().toLowerCase()).filter((tag) => allowedTags.has(tag)))]
    : [];
  const { data, error } = await supabase.rpc('pilot_review', {
    target_booking: booking_id,
    target_customer: auth.sub,
    stars: rating,
    review_text: comment,
    tags: cleanTags,
  });
  const review = Array.isArray(data) ? data[0] : data;
  if (error || !review) throw new ApiError('Only completed bookings can be reviewed once', 409);
  return json({ review: { ...review, tags: cleanTags } }, 201);
}

async function listArtisanReviews(
  supabase: ReturnType<typeof createSupabaseClient>,
  artisanId: string,
  params: URLSearchParams,
) {
  const limit = Math.min(Number(params.get('limit') || 20), 50);
  const offset = Number(params.get('offset') || 0);
  const rating = params.get('rating');

  let query = supabase
    .from('reviews')
    .select('id, artisan_id, rating, comment, created_at, review_tags(tag)')
    .eq('artisan_id', artisanId)
    .is('flagged_at', null)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (rating) query = query.eq('rating', Number(rating));
  const { data, error } = await query;
  if (error) throw new ApiError(error.message, 500);

  return json({ reviews: data ?? [], pagination: { limit, offset } });
}
