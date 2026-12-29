'use client';

import { useEffect, useState } from 'react';

type Metrics = {
  total_completed: number; revenue_kobo: number; avg_rating: number;
  bookings_today: number; bookings_upcoming: number;
};

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ padding: 20, borderRadius: 12, background: '#f8fafc', border: '1px solid #E5E7EB' }}>
      <p style={{ margin: 0, color: '#6B7280', fontSize: 13 }}>{label}</p>
      <p style={{ margin: '6px 0 0', fontSize: 22, fontWeight: 700 }}>{value}</p>
    </div>
  );
}

function AiInsightsPanel({ metrics }: { metrics: Metrics }) {
  const [insight, setInsight] = useState('');
  const [loading, setLoading] = useState(false);
  const [loaded,  setLoaded]  = useState(false);

  async function fetchInsight() {
    setLoading(true);
    try {
      const prompt = `I am a service provider on Kajola. Here are my current metrics:
- Completed jobs: ${metrics.total_completed}
- Revenue this period: ₦${(metrics.revenue_kobo / 100).toLocaleString()}
- Average rating: ${metrics.avg_rating.toFixed(1)}/5
- Bookings today: ${metrics.bookings_today}
- Upcoming bookings: ${metrics.bookings_upcoming}

Give me 2–3 specific, actionable recommendations to grow my business this week. Be concise and practical.`;

      const res  = await fetch('/api/agent/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId:  'agt_provider_success_v1',
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      const data = await res.json();
      setInsight(data.response ?? 'Could not load insights. Please try again.');
    } catch {
      setInsight('Failed to load AI insights. Please check your connection and try again.');
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }

  return (
    <div style={{
      marginTop: 28, padding: 20, borderRadius: 12,
      background: 'linear-gradient(135deg, #EFF6FF 0%, #F5F3FF 100%)',
      border: '1px solid #BFDBFE',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 16, color: '#1E40AF' }}>✦ AI Business Insights</h2>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#3B82F6' }}>Personalised recommendations from your Provider Success agent</p>
        </div>
        {(!loaded || loading) && (
          <button
            onClick={fetchInsight}
            disabled={loading}
            style={{
              padding: '8px 16px', borderRadius: 8, border: 'none',
              background: loading ? '#93C5FD' : '#2563eb',
              color: '#fff', cursor: loading ? 'default' : 'pointer',
              fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap',
            }}
          >
            {loading ? 'Analysing…' : 'Get insights'}
          </button>
        )}
      </div>

      {!loaded && !loading && (
        <p style={{ margin: 0, color: '#6B7280', fontSize: 13 }}>
          Click &quot;Get insights&quot; to receive AI-powered recommendations based on your performance metrics.
        </p>
      )}

      {loaded && insight && (
        <div style={{ marginTop: 4 }}>
          <div style={{ fontSize: 14, lineHeight: 1.65, color: '#1E3A5F', whiteSpace: 'pre-wrap' }}>
            {insight}
          </div>
          <button
            onClick={fetchInsight}
            disabled={loading}
            style={{
              marginTop: 14, padding: '6px 14px', borderRadius: 6, border: '1px solid #BFDBFE',
              background: 'transparent', color: '#2563eb',
              cursor: loading ? 'default' : 'pointer', fontSize: 12,
            }}
          >
            Refresh insights
          </button>
        </div>
      )}
    </div>
  );
}

export default function ArtisanDashboardPage() {
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [error,   setError]   = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/artisan/dashboard')
      .then((r) => r.json())
      .then((d) => {
        if (d.error) setError(d.error);
        else setMetrics(d.metrics ?? d);
        setLoading(false);
      })
      .catch(() => { setError('Failed to load'); setLoading(false); });
  }, []);

  return (
    <main style={{ padding: 32, fontFamily: 'system-ui, sans-serif', maxWidth: 860, margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h1 style={{ margin: 0 }}>Provider Dashboard</h1>
        <div style={{ display: 'flex', gap: 16 }}>
          <a href="/artisan/workspace" style={{ color: '#2563eb', fontWeight: 600 }}>Today&apos;s workspace →</a>
          <a href="/logout" style={{ color: '#ef4444' }}>Log out</a>
        </div>
      </div>

      {error && <p style={{ color: '#b91c1c', background: '#fef2f2', padding: 12, borderRadius: 8, marginTop: 16 }}>{error}</p>}

      {loading ? <p style={{ marginTop: 24 }}>Loading…</p> : metrics ? (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 14, marginTop: 24 }}>
            <Stat label="Completed jobs"     value={metrics.total_completed.toString()} />
            <Stat label="Revenue (NGN)"      value={`₦${(metrics.revenue_kobo / 100).toLocaleString()}`} />
            <Stat label="Avg rating"         value={metrics.avg_rating.toFixed(1)} />
            <Stat label="Bookings today"     value={metrics.bookings_today.toString()} />
            <Stat label="Upcoming bookings"  value={metrics.bookings_upcoming.toString()} />
          </div>
          <AiInsightsPanel metrics={metrics} />
        </>
      ) : null}
    </main>
  );
}
