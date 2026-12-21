'use client';

import { useState } from 'react';

type Slot = { id: string; starts_at: string; available: boolean };

export function Reschedule({ bookingId, providerId, serviceId, onChanged }: {
  bookingId: string; providerId: string; serviceId: string; onChanged: () => Promise<void>;
}) {
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function choose(slotId?: string) {
    setBusy(true);
    setError('');
    try {
      const response = slotId
        ? await fetch(`/api/bookings/${bookingId}/reschedule`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slot_id: slotId, idempotency_key: crypto.randomUUID() }),
          })
        : await fetch('/api/booking-slots?' + new URLSearchParams({ artisan_id: providerId, service_id: serviceId }));
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? 'Unable to change your appointment.');
      if (slotId) {
        await onChanged();
        setSlots(null);
      } else {
        setSlots(data.slots.filter((slot: Slot) => slot.available));
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Please try again.');
      setSlots(null);
    } finally {
      setBusy(false);
    }
  }

  return <div>
    <button disabled={busy} className="kj-btn kj-btn--secondary" onClick={() => slots ? setSlots(null) : choose()}>
      {busy ? 'Checking…' : slots ? 'Keep my current time' : 'Change appointment time'}
    </button>
    {error && <p role="alert">{error}</p>}
    {slots && <section><h3>{slots.length ? 'Choose a new time in Lagos' : 'No other times are available.'}</h3>
      <div className="kj-stack">{slots.map(slot => <button className="kj-btn kj-btn--secondary" key={slot.id}
        disabled={busy} onClick={() => choose(slot.id)}>
        Move to {new Date(slot.starts_at).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' })}
      </button>)}</div>
    </section>}
  </div>;
}
