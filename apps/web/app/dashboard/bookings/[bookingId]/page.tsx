'use client';

import { Reschedule } from './Reschedule';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';

type Booking = {
  id: string; provider_id: string; service_id: string; status: string; starts_at: string; ends_at: string;
  total_amount_kobo: number; deposit_amount_kobo: number;
  deposit_paid_at: string | null; service_name?: string; provider_name?: string;
  payment_ref?: string | null;
  payment_status?: string; settlement_status?: string;
  amount_paid_kobo?: number; balance_due_kobo?: number;
  booking_state?: string; fulfillment_state?: string; recovery_state?: string;
  recovery_cases?: Array<{ id: string; state: string; recovery_recommendations: Array<{ id: string; slot_id?: string; rank: number; status: string; starts_at?: string; booking_slots?: { start_at: string; end_at: string } }> }>;
};

export default function BookingDetailPage() {
  const params    = useParams<{ bookingId: string }>();
  const bookingId = params?.bookingId ?? '';
  const router    = useRouter();

  const [booking,   setBooking]   = useState<Booking | null>(null);
  const [loading,   setLoading]   = useState(true);
  const [error,     setError]     = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Review state
  const [rating,   setRating]   = useState(5);
  const [comment,  setComment]  = useState('');
  const [reviewed, setReviewed] = useState(false);

  // Gratuity state
  const [tipKobo,  setTipKobo]  = useState<number | null>(null);
  const [customTip, setCustomTip] = useState('');
  const [tipped,   setTipped]   = useState(false);
  const [tipSkipped, setTipSkipped] = useState(false);

  const applyBooking = useCallback((data: { booking: Booking & { reviewed?: boolean; confirmed_tip?: boolean } }) => {
    setBooking(data.booking);
    setReviewed(Boolean(data.booking.reviewed));
    setTipped(Boolean(data.booking.confirmed_tip));
    setError('');
  }, []);

  const loadBooking = useCallback(async () => {
    const res = await fetch(`/api/bookings/${bookingId}`);
    const data = await res.json();
    if (!res.ok || !data.booking) throw new Error(data.error ?? 'Booking unavailable');
    return data;
  }, [bookingId]);

  async function reload() {
    try { applyBooking(await loadBooking()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to reload'); }
  }

  useEffect(() => {
    let active = true;
    if (bookingId) loadBooking().then(data => { if (active) applyBooking(data); })
      .catch(reason => { if (active) setError(reason.message ?? 'Unable to load'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [bookingId, loadBooking, applyBooking]);

  async function submit(path: string, payload?: Record<string, unknown>, method = 'POST') {
    setSubmitting(true);
    setError('');
    try {
      const res = await fetch(path, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload ?? {}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not save this change.');
      return data;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Check your connection and try again.');
      return null;
    } finally {
      setSubmitting(false);
    }
  }

  async function cancelBooking() {
    if (await submit(`/api/bookings/${bookingId}/status`, { status: 'cancelled' }, 'PATCH')) await reload();
  }

  async function submitReview() {
    if (await submit('/api/reviews', { booking_id: bookingId, rating, comment })) setReviewed(true);
  }

  async function submitTip() {
    const amount = customTip ? Math.round(Number(customTip) * 100) : tipKobo;
    if (!amount || amount <= 0 || !Number.isSafeInteger(amount)) {
      setError('Choose a tip amount or select No tip.');
      return;
    }
    const data = await submit('/api/gratuities', { booking_id: bookingId, amount_kobo: amount });
    if (!data) return;
    if (data.authorization_url) window.location.assign(data.authorization_url);
    else if (data.gratuity?.payment_status === 'CONFIRMED') setTipped(true);
    else setError('Your tip is awaiting verification. Check your receipt before retrying.');
  }

  function rebook() {
    if (!booking) return;
    router.push(`/discovery/${booking.provider_id}/services/${booking.service_id}/slots`);
  }

  async function acceptAlternative(caseId: string, recommendationId: string) {
    if (await submit(`/api/recovery/${caseId}/accept`, { recommendation_id: recommendationId })) await reload();
  }

  async function requestRefund(caseId: string) {
    if (await submit(`/api/recovery/${caseId}/refund`)) await reload();
  }

  if (loading) return <main style={{ padding: 32 }}><p>Loading…</p></main>;
  if (!booking) return <main style={{ padding: 32 }}><p style={{ color: '#b91c1c' }}>{error || 'Not found.'}</p><Link href="/dashboard">Back</Link></main>;

  const canCancel    = ['held', 'awaiting_payment', 'confirmed'].includes(booking.status);
  const isCompleted  = booking.status === 'completed';
  const depositPaid  = !!booking.deposit_paid_at;
  const tipEligible = booking.balance_due_kobo === 0 && booking.payment_status === 'paid' &&
    !['QUEUED', 'PROCESSING', 'SETTLED', 'REVERSED', 'HELD'].includes(booking.settlement_status?.toUpperCase() ?? '');

  return (
    <main style={{ padding: 32, fontFamily: 'system-ui, sans-serif', maxWidth: 700, margin: '0 auto' }}>
      <Link href="/dashboard" style={{ color: '#2563eb', fontSize: 14 }}>← My bookings</Link>

      <h1 style={{ marginTop: 16 }}>{booking.service_name ?? 'Booking'}</h1>

      <div style={{ padding: 20, background: '#f8fafc', borderRadius: 10, border: '1px solid #E5E7EB', marginTop: 16 }}>
        <p><strong>Provider:</strong> {booking.provider_name}</p>
        <p><strong>When:</strong> {new Date(booking.starts_at).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', dateStyle: 'full', timeStyle: 'short' })}</p>
        <p><strong>Status:</strong> <span style={{ textTransform: 'capitalize', fontWeight: 600 }}>{booking.status.replace('_', ' ')}</span></p>
        <p><strong>Total:</strong> ₦{(booking.total_amount_kobo / 100).toLocaleString()}</p>
        <p><strong>Deposit:</strong> ₦{(booking.deposit_amount_kobo / 100).toLocaleString()} {depositPaid ? '✓ Paid' : '(not yet paid)'}</p>
        <p><strong>Payment:</strong> {(booking.payment_status ?? 'unpaid').replace('_', ' ')} · Balance ₦{((booking.balance_due_kobo ?? booking.total_amount_kobo) / 100).toLocaleString()}</p>
        <p><strong>Settlement:</strong> {(booking.settlement_status ?? 'not due').replace('_', ' ')}</p>
        {booking.payment_ref && <p style={{ fontSize: 12, color: '#9CA3AF' }}>Ref: {booking.payment_ref}</p>}
      </div>

      {booking.booking_state === 'REQUIRES_RECOVERY' || ['REQUIRED', 'AWAITING_CUSTOMER', 'REFUND_REQUIRED'].includes(booking.recovery_state ?? '') ? <section style={{ marginTop: 20, padding: 20, borderRadius: 10, background: '#fffbeb', border: '1px solid #f59e0b' }} data-testid="booking-recovery">
        <h2 style={{ marginTop: 0 }}>Your payment is protected</h2>
        <p>{booking.recovery_state === 'REFUND_REQUIRED' ? 'Your refund request is recorded. Settlement remains blocked while it is processed.' : 'We received your payment, but the original slot expired and is no longer available. Choose an alternative below; Kajola will never reassign you automatically. A refund remains available.'}</p>
        {(booking.recovery_cases?.[0]?.recovery_recommendations ?? []).filter((item) => item.status === 'OFFERED').map((item) => <button key={item.id} disabled={submitting} onClick={() => acceptAlternative(booking.recovery_cases![0].id, item.id)} className="kj-btn kj-btn--secondary" style={{ marginRight: 8, marginBottom: 8 }}>
          Accept option {item.rank}{item.booking_slots?.start_at || item.starts_at ? ` · ${new Date(item.booking_slots?.start_at ?? item.starts_at!).toLocaleString('en-NG')}` : ''}
        </button>)}
        {booking.recovery_cases?.[0] && booking.recovery_state !== 'REFUND_REQUIRED' ? <button disabled={submitting} onClick={() => requestRefund(booking.recovery_cases![0].id)} className="kj-btn kj-btn--secondary">Request a refund</button> : null}
      </section> : null}

      {error && <p style={{ color: '#b91c1c', marginTop: 12 }}>{error}</p>}

      <div style={{ marginTop: 20, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {canCancel && (
          <button onClick={cancelBooking} disabled={submitting} data-testid="cancel-booking-btn"
            style={{ padding: '12px 18px', borderRadius: 8, border: 'none', background: '#ef4444', color: '#fff', cursor: 'pointer', fontWeight: 600 }}>
            Cancel booking
          </button>
        )}
        {booking.status === 'confirmed' && <Reschedule bookingId={booking.id} providerId={booking.provider_id} serviceId={booking.service_id} onChanged={reload} />}
        {['confirmed', 'checked_in', 'in_progress', 'completed'].includes(booking.status) && (booking.balance_due_kobo ?? 0) > 0 && depositPaid && (
          <button onClick={() => router.push(`/booking/${bookingId}/pay`)} className="kj-btn kj-btn--primary">Pay remaining balance</button>
        )}
        {isCompleted && (
          <button onClick={rebook}
            style={{ padding: '12px 18px', borderRadius: 8, border: '1px solid #D9922A', background: '#fff', color: '#D9922A', cursor: 'pointer', fontWeight: 600 }}>
            Book again
          </button>
        )}
      </div>

      {/* Gratuity */}
      {isCompleted && !tipped && !tipSkipped && (
        <section style={{ marginTop: 28, padding: 20, background: '#fffbeb', border: '1px solid #FCD34D', borderRadius: 10 }}>
          <h3 style={{ margin: 0 }}>Send a tip 💛</h3>
          <p style={{ color: '#78350F', fontSize: 14 }}>Optional. 100% of the tip is designated for your provider, subject only to payment processing.</p>
          <div style={{ display: 'flex', gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
            {[50000, 100000, 200000].map((amt) => (
              <button key={amt} onClick={() => { setTipKobo(amt); setCustomTip(''); }}
                style={{ padding: '8px 16px', borderRadius: 999, border: `2px solid ${tipKobo === amt ? '#D9922A' : '#D1D5DB'}`, background: tipKobo === amt ? '#D9922A' : '#fff', color: tipKobo === amt ? '#fff' : '#111', cursor: 'pointer' }}>
                ₦{(amt / 100).toLocaleString()}
              </button>
            ))}
            <button onClick={() => { setTipKobo(null); setCustomTip(''); setTipSkipped(true); }} style={{ padding: '8px 16px', borderRadius: 999, border: '2px solid #D1D5DB', background: '#fff', cursor: 'pointer' }}>No tip</button>
          </div>
          <label style={{ display: 'grid', gap: 6, marginTop: 12 }}>Custom amount (₦)<input type="number" min="1" value={customTip} onChange={(event) => { setCustomTip(event.target.value); setTipKobo(null); }} placeholder="Enter amount" style={{ padding: 10, border: '1px solid #D1D5DB', borderRadius: 8 }} /></label>
          {!tipEligible && <p role="status">{booking.balance_due_kobo ? 'Pay the remaining balance before sending a tip.' : 'Tipping is unavailable for this payment.'}</p>}
          <button onClick={submitTip} disabled={submitting || !tipEligible} data-testid="submit-tip-btn"
            style={{ marginTop: 14, padding: '12px 20px', borderRadius: 8, border: 'none', background: '#D9922A', color: '#fff', cursor: 'pointer', fontWeight: 600 }}>
            {tipKobo || customTip ? `Send ${customTip ? `₦${Number(customTip).toLocaleString()}` : `₦${((tipKobo ?? 0) / 100).toLocaleString()}`} tip` : 'Choose a tip amount'}
          </button>
        </section>
      )}
      {tipped && <p style={{ color: '#166534', marginTop: 12, fontWeight: 600 }}>✓ Tip sent! Thank you.</p>}
      {tipSkipped && <p style={{ color: '#374151', marginTop: 12 }}>No tip added. Your receipt is unchanged.</p>}

      {/* Review */}
      {isCompleted && !reviewed && (
        <section style={{ marginTop: 24, padding: 20, background: '#fff', border: '1px solid #E5E7EB', borderRadius: 10 }}>
          <h3 style={{ margin: 0 }}>Rate your experience</h3>
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} onClick={() => setRating(n)}
                style={{ fontSize: 24, background: 'none', border: 'none', cursor: 'pointer', opacity: n <= rating ? 1 : 0.3 }}>
                ⭐
              </button>
            ))}
          </div>
          <textarea value={comment} onChange={(e) => setComment(e.target.value)}
            placeholder="How was your experience?" data-testid="review-comment"
            style={{ display: 'block', width: '100%', minHeight: 80, marginTop: 12, padding: 10, borderRadius: 8, border: '1px solid #D1D5DB', fontSize: 14, boxSizing: 'border-box' }} />
          <button onClick={submitReview} disabled={submitting} data-testid="submit-review-btn"
            style={{ marginTop: 12, padding: '12px 20px', borderRadius: 8, border: 'none', background: '#111827', color: '#fff', cursor: 'pointer', fontWeight: 600 }}>
            Submit review
          </button>
        </section>
      )}
      {reviewed && <p style={{ color: '#166534', marginTop: 12, fontWeight: 600 }}>✓ Review submitted. Thank you!</p>}
    </main>
  );
}
