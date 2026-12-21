'use client';

import { useEffect, useState } from 'react';
import { Operations } from './Operations';
import { AppShell } from '../../components/shells';
import { Alert, Button, Card as SurfaceCard, PageHeader, Skeleton, StatCard } from '../../components/ui';

type Dashboard = {
  generated_at: string;
  marketplace_health: Record<string, number>;
  conversion_funnel: { views: number; clicks: number; bookings: number; conversion_rate: number };
  supply_health: Record<string, number>;
  revenue: Record<string, number>;
  automation_health: Record<string, number>;
  migration_health: {
    applied_migrations: number;
    pending_migrations: number;
    failed_migrations: number;
    drift_status: string;
    last_migration_timestamp: string | null;
    recent: Array<{ id: string; environment: string; migration_name: string; status: string; drift_status: string; applied_at?: string }>;
  };
  liquidity: { requests_with_no_response: any[]; slow_response_artisans: any[]; unmatched_bookings: any[] };
  top_performers: { top_artisans: Array<{ label: string; count: number }>; top_categories: Array<{ label: string; count: number }>; top_zones: Array<{ label: string; count: number }> };
  alerts: Array<{ severity: string; message: string }>;
};

function money(cents: number) {
  return `NGN ${(Number(cents || 0) / 100).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

function label(value: string) {
  return value.replace(/_/g, ' ');
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section style={{ marginTop: 'var(--space-10)' }}><h2 className="kj-heading-2" style={{ marginBottom: 'var(--space-4)' }}>{title}</h2>{children}</section>;
}

function Cards({ data, moneyKeys = [] }: { data: Record<string, number>; moneyKeys?: string[] }) {
  return (
    <div className="kj-grid kj-grid--cards">
      {Object.entries(data).map(([key, value]) => <StatCard key={key} label={label(key)} value={String(moneyKeys.includes(key) ? money(value) : value)} />)}
    </div>
  );
}

function RankingTable({ rows }: { rows: Array<{ label: string; count: number }> }) {
  return (
    <table className="kj-table">
      <tbody>
        {rows.map((row) => (
          <tr key={row.label}>
            <td>{row.label}</td><td style={{ textAlign: 'right' }}>{row.count}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function AdminDashboardPage() {
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [failedEvents, setFailedEvents] = useState<any[]>([]);
  const [flowRuntime, setFlowRuntime] = useState<{ flow_status?: Record<string, number>; recent_flows?: any[] }>({});
  const [error, setError] = useState('');
  const [revision,setRevision] = useState(0);
  const [local,setLocal] = useState(false);

  async function load(refresh = false) {
    try {
    const [dashboardRes, eventsRes, runtimeRes] = await Promise.all([
      fetch(`/api/admin/dashboard${refresh ? '?refresh=true' : ''}`),
      fetch('/api/admin/events?status=failed'),
      fetch('/api/operator/runtime')
    ]);
    const dashboardData = await dashboardRes.json();
    const eventsData = await eventsRes.json();
    const runtimeData = await runtimeRes.json();
    if (!dashboardRes.ok) {
      setError(dashboardData.error ?? 'Unable to load dashboard');
      return;
    }
    setLocal(!!dashboardData.local);
    setRevision(previous=>previous+1);
    setDashboard(dashboardData.dashboard ?? null);
    setFailedEvents(eventsData.events ?? []);
    if (runtimeRes.ok) setFlowRuntime(runtimeData);
    setError('');
    } catch { setError('Could not refresh operations. Check your connection.'); }
  }

  async function retryEvent(eventId: string) {
    const response = await fetch('/api/admin/events/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event_id: eventId })
    }).catch(()=>null);
    if (!response?.ok) { setError('Event retry failed. Review the event before retrying.'); return; }
    await load(true);
  }

  useEffect(() => {
    const initial = window.setTimeout(() => void load(), 0);
    const id = window.setInterval(() => load(), 30000);
    return () => { window.clearTimeout(initial); window.clearInterval(id); };
  }, []);

  if (error) return <AppShell persona="admin"><Alert tone="error">{error}</Alert><Button onClick={()=>load(true)}>Retry</Button></AppShell>;
  if (local) return <AppShell persona="admin"><PageHeader eyebrow="Local simulation" title="Operator dashboard" action={<Button onClick={()=>load(true)}>Refresh</Button>} /><Operations refresh={revision} /></AppShell>;
  if (!dashboard) return <AppShell persona="admin"><Skeleton count={5} /></AppShell>;

  const maxFunnel = Math.max(dashboard.conversion_funnel.views, 1);

  return (
    <AppShell persona="admin">
      <PageHeader eyebrow="Kajola operations" title="Operator dashboard" description={`Updated ${new Date(dashboard.generated_at).toLocaleString()}`} action={<Button variant="outline" onClick={() => load(true)}>Refresh</Button>} />

      {dashboard.alerts.length ? (
        <Section title="Alerts">
          <div style={{ display: 'grid', gap: 10 }}>
            {dashboard.alerts.map((alert) => (
              <Alert key={alert.message} tone={alert.severity === 'critical' ? 'error' : 'info'}><strong>{alert.severity}</strong>: {alert.message}</Alert>
            ))}
          </div>
        </Section>
      ) : null}

      <Operations refresh={revision} />
      <Section title="Marketplace Health"><Cards data={dashboard.marketplace_health} /></Section>
      <Section title="Supply Health"><Cards data={dashboard.supply_health} /></Section>
      <Section title="Revenue"><Cards data={dashboard.revenue} moneyKeys={['revenue_today', 'revenue_last_7_days', 'avg_booking_value']} /></Section>
      <Section title="Automation Health"><Cards data={dashboard.automation_health} /></Section>
      <Section title="Flow Orchestration">
        <Cards data={flowRuntime.flow_status ?? { active_flows: 0 }} />
        {(flowRuntime.recent_flows ?? []).length === 0 ? <p>No booking flows have started in this runtime.</p> : (
          <table className="kj-table">
            <thead><tr><th>Flow</th><th>Business object</th><th>Status</th><th>Correlation</th></tr></thead>
            <tbody>{(flowRuntime.recent_flows ?? []).map((flow) => (
              <tr key={flow.id}><td>{flow.flowKey}@{flow.flowVersion}</td><td>{flow.workflowType}:{flow.workflowId}</td><td>{flow.status}</td><td>{flow.correlationId}</td></tr>
            ))}</tbody>
          </table>
        )}
      </Section>
      <Section title="Migration Health">
        <Cards data={{
          applied_migrations: dashboard.migration_health.applied_migrations,
          pending_migrations: dashboard.migration_health.pending_migrations,
          failed_migrations: dashboard.migration_health.failed_migrations
        }} />
        <SurfaceCard>
          <p>Drift status: <strong>{dashboard.migration_health.drift_status}</strong></p>
          <p>Last migration: {dashboard.migration_health.last_migration_timestamp ? new Date(dashboard.migration_health.last_migration_timestamp).toLocaleString() : 'Not recorded'}</p>
        </SurfaceCard>
      </Section>

      <Section title="Conversion Funnel">
        <SurfaceCard>
          {(['views', 'clicks', 'bookings'] as const).map((key) => (
            <div key={key}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>{key}</span><strong>{dashboard.conversion_funnel[key]}</strong></div>
              <div className="kj-progress"><span style={{ width: `${(dashboard.conversion_funnel[key] / maxFunnel) * 100}%` }} /></div>
            </div>
          ))}
          <p>Conversion rate: {dashboard.conversion_funnel.conversion_rate}%</p>
        </SurfaceCard>
      </Section>

      <Section title="Liquidity Monitor">
        <Cards data={{
          requests_with_no_response: dashboard.liquidity.requests_with_no_response.length,
          slow_response_artisans: dashboard.liquidity.slow_response_artisans.length,
          unmatched_bookings: dashboard.liquidity.unmatched_bookings.length
        }} />
      </Section>

      <Section title="Top Performers">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 16 }}>
          <div><h3>Artisans</h3><RankingTable rows={dashboard.top_performers.top_artisans} /></div>
          <div><h3>Categories</h3><RankingTable rows={dashboard.top_performers.top_categories} /></div>
          <div><h3>Zones</h3><RankingTable rows={dashboard.top_performers.top_zones} /></div>
        </div>
      </Section>

      <Section title="Failed Events">
        {failedEvents.length === 0 ? <p>No failed events.</p> : (
          <table className="kj-table">
            <tbody>
              {failedEvents.map((event) => (
                <tr key={event.id}>
                  <td>{event.event_type}</td><td>{event.error_message ?? 'Failed'}</td><td style={{ textAlign: 'right' }}><Button variant="outline" onClick={() => retryEvent(event.id)}>Retry</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </AppShell>
  );
}
