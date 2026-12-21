import { describe, expect, it } from 'vitest';
import { loginDestination, mayVisit } from '../../apps/web/lib/navigation';
import { matchesProvider, providerCard, serviceCard, publicSlot, servicePrice } from '../../supabase/functions/marketplace_contract';

describe('Marketplace request contracts', () => {
  it('returns a provider to the protected onboarding path after login', () => {
    expect(loginDestination('artisan', '/artisan/onboarding')).toBe('/artisan/onboarding');
    expect(loginDestination('client', '/artisan/onboarding')).toBe('/discovery');
    expect(loginDestination('client', '/payment/callback?reference=sample&bookingId=abc')).toBe('/payment/callback?reference=sample&bookingId=abc');
    expect(mayVisit('artisan', '/owner/dashboard')).toBe(false);
    expect(mayVisit('tenant_admin', '/owner/payment-settings')).toBe(true);
    expect(mayVisit('client', '/dashboard-invalid')).toBe(false);
  });

  it.each(['//example.invalid', '/\\example.invalid', '/artisan/../admin', 'https://example.invalid', 'javascript:void(0)'])(
    'rejects an unapproved destination %s', (url) => {
      expect(loginDestination('artisan', url)).toBe('/artisan/dashboard');
    });

  it('keeps native and browser pricing in integer kobo', () => {
    expect(servicePrice({ price_kobo: 1000000 })).toBe(1000000);
    expect(servicePrice({ price_cents: 1000000 })).toBe(1000000);
    expect(servicePrice({ price_kobo: 1000000, price_cents: 2000000 })).toBeNull();
    for (const amount of [0, 99, -100, 100.5, Number.MAX_SAFE_INTEGER + 1]) expect(servicePrice({ price_kobo: amount })).toBeNull();
  });

  it('returns searchable, filterable cards with a stable provider and service identity', () => {
    const service = { id: 'service', name: 'Box Braids', price_cents: 1000000, duration_minutes: 90 };
    const card = providerCard({ id: 'provider', business_name: 'Studio', category: 'Hair', city: 'Victoria Island',
      artisan_stats: [{ completed_jobs: 3, total_reviews: 2, avg_rating: 4.5 }], services: [service] }, '2027-01-20T10:00:00Z');
    expect(serviceCard(service)).toMatchObject({ id: 'service', price_kobo: 1000000 });
    expect(card).toMatchObject({ id: 'provider', completed_jobs: 3, avg_rating: 4.5, total_reviews: 2, starting_price_kobo: 1000000 });
    expect(matchesProvider(card, new URLSearchParams('q=braids&city=victoria-island&rating=4&maxPrice=10000&available=1'))).toBe(true);
    for (const term of ['city=ikeja', 'q=barber', 'category=Home', 'rating=5', 'maxPrice=9999']) {
      expect(matchesProvider(card, new URLSearchParams(term))).toBe(false);
    }
  });

  it('retains the database slot id, preserves native timestamps and exposes web aliases', () => {
    const slot = { id: 'a1', start_at: '2027-01-20T10:00:00Z', end_at: '2027-01-20T11:00:00Z', status: 'available' };
    expect(publicSlot(slot)).toEqual({ ...slot, starts_at: slot.start_at, ends_at: slot.end_at, available: true });
    expect(publicSlot({ ...slot, status: 'held' }).available).toBe(false);
  });
});
