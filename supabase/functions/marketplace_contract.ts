type Service = { id: string; name: string; price_cents: number; duration_minutes: number; category?: string; description?: string };
type Profile = {
  id: string; business_name: string; category: string; city?: string; state?: string;
  profile_photo_url?: string; description?: string; headline?: string; rating?: number; reviews_count?: number;
  profile_media?: { url: string }[]; services: Service[];
  artisan_stats?: { completed_jobs?: number; avg_rating?: number; total_reviews?: number; trust_score?: number }[];
};

export function serviceCard(service: Service) {
  return { ...service, price_kobo: Number(service.price_cents), currency: 'NGN' };
}

export function providerCard(row: Profile, next?: string) {
  const stats = Array.isArray(row.artisan_stats) ? row.artisan_stats[0] : row.artisan_stats;
  const trust = Number(stats?.trust_score) || 60;
  const gallery = Array.isArray(row.profile_media) ? row.profile_media.map(item => item?.url).filter(url => /^https:\/\//.test(url)) : [];
  return {
    id: row.id, business_name: row.business_name, category: row.category, city: row.city ?? '', state: row.state,
    about: row.description, headline: row.headline,
    image_url: row.profile_photo_url?.startsWith('https://') ? row.profile_photo_url : undefined, gallery_urls: gallery,
    is_verified: true, verified: true, avg_rating: Number(stats?.avg_rating ?? row.rating ?? 0),
    completed_jobs: Number(stats?.completed_jobs ?? 0), total_reviews: Number(stats?.total_reviews ?? row.reviews_count ?? 0),
    trust_score: trust, badges: [trust >= 90 ? 'Top Rated' : trust >= 75 ? 'Reliable' : 'Verified'],
    available_services: row.services.map(service => service.name),
    starting_price_kobo: Math.min(...row.services.map(service => Number(service.price_cents))),
    earliest_availability: next ?? null,
  };
}

const normalize = (term: string) => term.trim().toLowerCase().replace(/[-_]+/g, ' ');

export function matchesProvider(card: ReturnType<typeof providerCard>, params: URLSearchParams) {
  const term = normalize(params.get('q') || params.get('search') || '');
  const maximum = Number(params.get('maxPrice'));
  const rating = Number(params.get('rating'));
  const category = normalize(params.get('category') ?? '');
  const city = normalize(params.get('city') ?? '');
  return (!city || normalize(card.city) === city) &&
    (!category || normalize(card.category).includes(category)) &&
    (!term || [card.business_name, card.category, card.about, card.headline, ...card.available_services].some(value => normalize(value ?? '').includes(term))) &&
    (!maximum || card.starting_price_kobo <= maximum * 100) && (!rating || card.avg_rating >= rating) &&
    (!params.get('available') || !!card.earliest_availability);
}

export function publicSlot(row: { id: string; start_at: string; end_at: string; status: string }) {
  return { ...row, starts_at: row.start_at, ends_at: row.end_at, available: row.status === 'available' };
}

export function servicePrice(input: { price_kobo?: number; price_cents?: number }) {
  const amount = input.price_kobo ?? input.price_cents;
  if (!amount || !Number.isSafeInteger(amount) || amount < 100) return null;
  if (input.price_kobo != null && input.price_cents != null && input.price_kobo !== input.price_cents) return null;
  return amount;
}
