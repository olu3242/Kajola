'use client';

import { useEffect, useState } from 'react';
import { AppShell } from '../../components/shells';

type Payment = {
  id: string;
  status: string;
  amount_cents: number;
  currency: string;
  created_at: string;
  provider: string;
  provider_reference?: string;
  reference?: string;
};

export default function PaymentsPage() {
  const [payments, setPayments] = useState<Payment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    async function load() {
      const res = await fetch('/api/payments/history');
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Unable to load payments');
      } else {
        setPayments(data.payments ?? []);
      }
      setLoading(false);
    }
    load().catch(() => { setError('Unable to load payments.'); setLoading(false); });
  }, []);

  return (
    <AppShell persona="customer" wide={false}>
      <h1>Payments</h1>
      {loading ? (
        <p role="status">Loading…</p>
      ) : error ? (
        <p role="alert" style={{ color: '#b91c1c' }}>{error}</p>
      ) : payments.length === 0 ? (
        <p>No payments found.</p>
      ) : (
        <div style={{ display: 'grid', gap: 20, marginTop: 24 }}>
          {payments.map((payment) => (
            <div key={payment.id} style={{ padding: 20, borderRadius: 18, background: '#f8fafc', border: '1px solid #e5e7eb' }}>
              <p style={{ margin: 0, fontWeight: 700 }}>{payment.provider}</p>
              <p style={{ margin: '8px 0' }}>Amount: {payment.currency} {payment.amount_cents / 100}</p>
              <p style={{ margin: '8px 0' }}>Status: {payment.status}</p>
              <p style={{ margin: '8px 0' }}>Reference: {payment.reference ?? payment.provider_reference}</p>
              <p style={{ margin: '8px 0', color: '#6b7280' }}>{new Date(payment.created_at).toLocaleString()}</p>
            </div>
          ))}
        </div>
      )}
    </AppShell>
  );
}
