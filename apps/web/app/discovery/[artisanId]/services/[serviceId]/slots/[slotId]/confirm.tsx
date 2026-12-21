import Link from 'next/link';

// Older clients can still link to a slot. Resolve current inventory before
// starting the same hold, quote and payment flow as the main marketplace.
export default function ConfirmBookingPage({ params }: { params: { artisanId: string; serviceId: string; slotId: string } }) {
  const { artisanId, serviceId, slotId } = params;
  const path = `/discovery/${encodeURIComponent(artisanId)}/services/${encodeURIComponent(serviceId)}/slots`;
  return <Link href={`${path}?slot=${encodeURIComponent(slotId)}`}>Check current availability</Link>;
}
