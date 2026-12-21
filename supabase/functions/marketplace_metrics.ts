import { ApiError, createSupabaseClient } from './_shared.ts';

export async function marketplaceMetrics(db: ReturnType<typeof createSupabaseClient>, tenant: string, artisan?: string) {
  const today = Date.now();
  const localDate = (time: number) => new Date(time + 3600000).toISOString().slice(0, 10);
  const days = Array.from({ length: 7 }, (_, index) => ({
    date: localDate(today - (6 - index) * 86400000), count: 0, revenue_kobo: 0,
  }));
  const kpis = { total_completed: 0, completed_count: 0, revenue_kobo: 0, avg_rating: 0,
    bookings_today: 0, bookings_upcoming: 0, cancellation_rate: 0, no_show_rate: 0, bookings_by_day: days };
  let rated = 0, ratings = 0, cancelled = 0, absent = 0, count = 0;
  for (let offset = 0; ; offset += 250) {
    let query = db.from('bookings').select('id,status,starts_at,payments(amount_cents,status,purpose),reviews(rating)')
      .eq('tenant_id', tenant).order('id').range(offset, offset + 249);
    if (artisan) query = query.eq('artisan_id', artisan);
    const { data, error } = await query;
    if (error || !data) throw new ApiError('Booking metrics unavailable', 503);
    for (const booking of data) {
      count++;
      if (booking.status === 'completed') kpis.total_completed++;
      if (booking.status === 'cancelled') cancelled++;
      if (booking.status === 'no_show') absent++;
      const date = booking.starts_at ? localDate(Date.parse(booking.starts_at)) : null;
      if (date === localDate(today) && ['confirmed','checked_in','in_progress','completed'].includes(booking.status)) kpis.bookings_today++;
      if (booking.status === 'confirmed' && Date.parse(booking.starts_at) > today) kpis.bookings_upcoming++;
      const day = days.find(item => item.date === date);
      if (day) day.count++;
      for (const payment of booking.payments ?? []) {
        if (payment.status !== 'successful' || payment.purpose === 'TIP') continue;
        kpis.revenue_kobo += Number(payment.amount_cents);
        if (day) day.revenue_kobo += Number(payment.amount_cents);
      }
      const reviews = Array.isArray(booking.reviews) ? booking.reviews : [booking.reviews].filter(Boolean);
      for (const review of reviews) { rated++; ratings += Number(review.rating); }
    }
    if (data.length < 250) break;
  }
  return { ...kpis, completed_count: kpis.total_completed, avg_rating: rated ? ratings / rated : 0,
    cancellation_rate: count ? cancelled / count : 0, no_show_rate: count ? absent / count : 0 };
}
