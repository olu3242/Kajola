import { NextRequest, NextResponse } from 'next/server';
import { isLocalMode } from '@/lib/local-mode';
import { getSessionUser } from '@/lib/session';
import { getAvailableSlots } from '@/lib/local-handlers';
import { recordDomainChange } from '@/lib/domain-runtime';
import { store } from '@/lib/store';
import { forwardToFunction } from '../../../_proxy';

export async function POST(req: NextRequest, { params }: { params: Promise<{ bookingId: string }> }) {
  const { bookingId } = await params;
  if (!isLocalMode) return forwardToFunction(`bookings/${encodeURIComponent(bookingId)}/reschedule`, req);
  const user = getSessionUser(req);
  if (!user || user.role !== 'client') return NextResponse.json({ error: 'Customer required' }, { status: 403 });
  const { slot_id } = await req.json().catch(() => ({}));
  const booking = store.bookings.find(row => row.id === bookingId && row.client_id === user.id);
  if (!booking) return NextResponse.json({ error: 'Booking not found' }, { status: 404 });
  const next = getAvailableSlots(booking.provider_id, booking.service_id).find(slot => slot.id === slot_id);
  if (booking.status !== 'confirmed' || !next || (!next.available && booking.starts_at !== next.starts_at)) {
    return NextResponse.json({ error: 'That appointment cannot be moved to this slot.' }, { status: 409 });
  }
  if (booking.starts_at !== next.starts_at) {
    const previous = { starts_at: booking.starts_at, ends_at: booking.ends_at };
    booking.starts_at = next.starts_at;
    booking.ends_at = next.ends_at;
    booking.fulfillment_state = 'SCHEDULED';
    recordDomainChange({ eventType: 'booking.rescheduled', actor: user, tenantId: booking.tenant_id,
      aggregateType: 'booking', aggregateId: booking.id, oldState: previous, newState: { starts_at: next.starts_at, ends_at: next.ends_at } });
  }
  return NextResponse.json({ booking });
}
