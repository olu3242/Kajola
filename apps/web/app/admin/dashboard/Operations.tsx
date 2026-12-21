'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Input, Select, Skeleton } from '../../components/ui';

type Row = Record<string, string | number>;
type Application = { id: string; artisan_id: string; artisans: { business_name: string } | null };
type Rule = { id: string; name: string; is_active: boolean };
type Queues = {
  mode: string; actions: boolean; bookings: Row[]; settlements?: Row[]; refunds?: Row[];
  failures?: Row[]; exceptions?: Row[]; incidents?: Row[]; commands?: Row[];
};
type Task = { label: string; path: string; body: Record<string, unknown>; method?: 'PATCH' };
const decisions = [
  ['SETTLEMENT_HOLD', 'Hold settlement'], ['SAFE_RETRY', 'Retry settlement'],
  ['APPROVE_SANDBOX_RECIPIENT', 'Approve sandbox recipient'], ['RECONCILIATION_RESOLVE', 'Resolve discrepancy'],
];
const cases = '/api/operator/cases';
const needsReason = (task: Task) => task.path.includes('artisans/') || task.path.endsWith('command') || task.path.endsWith('recover');
async function read(path: string, options?: RequestInit) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? 'Unable to load ' + path);
  return body;
}

export function Operations({ refresh }: { refresh: number }) {
  const [data, setData] = useState<Queues>();
  const [applications, setApplications] = useState<Application[]>([]);
  const [approved, setApproved] = useState<Application[]>([]);
  const [rules, setRules] = useState<Rule[]>([]);
  const [task, setTask] = useState<Task>();
  const confirmation = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLElement | null>(null);

  function startDecision(next: Task) {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTask(next);
  }

  useEffect(() => {
    if (task) confirmation.current?.focus();
    else {
      trigger.current?.focus();
      trigger.current = null;
    }
  }, [task]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const queue: Queues = await read(cases, { signal });
      if (signal?.aborted) return;
      setData(queue);
      if (queue.actions) {
        const [pending, active, automation] = await Promise.all([
          read('/api/admin/artisan-verifications?status=pending', { signal }),
          read('/api/admin/artisan-verifications?status=approved', { signal }),
          read('/api/admin/automation-rules', { signal }),
        ]);
        if (signal?.aborted) return;
        setApplications(pending.verifications);
        setApproved(active.verifications);
        setRules(automation.rules);
      }
      setError('');
    } catch (err) {
      if (!signal?.aborted) {
        setError(err instanceof Error ? err.message : 'Operations unavailable');
        setData(undefined);
      }
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [load, refresh]);

  function command(label: string, operation: string, booking: string | number, refund?: string | number) {
    startDecision({ label, path: cases+'?action=command', body: { command_type: operation, resource_id: booking, refund_id: refund, idempotency_key: crypto.randomUUID() } });
  }

  async function confirm(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!task || busy) return;
    const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim();
    if (needsReason(task) && !reason) { setError('Enter the reason for this decision.'); return; }
    setBusy(true);
    setNotice('');
    try {
      const extra = task.path.includes('artisans/') ? { notes: reason } : task.path.endsWith('command') ? { reason_code: reason } :
        task.path.endsWith('recover') ? { reason } : {};
      const result = await read(task.path, { method: task.method ?? 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...task.body, ...extra }) });
      setTask(undefined);
      await load();
      setNotice(result.reconciled === false ? 'Discrepancy remains open.' : 'Request processed. Check the updated records for the final outcome.');
    } catch (err) { setError(err instanceof Error ? err.message : 'Action unavailable'); }
    finally { setBusy(false); }
  }
  function decide(item: Application, accept: boolean, label: string) {
    startDecision({ label, path: '/api/admin/artisans/'+(accept ? 'approve' : 'reject'), body: { artisan_id: item.artisan_id, verification_id: item.id } });
  }
  if (!data) return error ? <Alert tone="error">{error}</Alert> : <Skeleton count={2} />;
  return <section className="kj-stack" aria-label="Booking and provider oversight" style={{ overflowWrap: 'anywhere' }}>
    <h2 className="kj-heading-2">Booking oversight</h2>
    <p>{data.actions ? 'Sandbox only. Review the latest 30 records in each queue before acting.' : 'Read-only view · '+data.mode}</p>
    {notice && <p role="status">{notice}</p>}
    {error && <Alert tone="error">{error}</Alert>}
    {data.actions && task && <Card><form key={JSON.stringify(task)} className="kj-form" onSubmit={confirm}>
      <h3 ref={confirmation} tabIndex={-1}>{task.label}</h3><p>{String(task.body.resource_id ?? task.body.artisan_id ?? task.body.booking_id ?? task.body.dead_letter_id ?? task.body.id)}</p>
      {needsReason(task) && <label>Reason or support case<Input name="reason" required maxLength={256} /></label>}
      <Button type="submit" disabled={busy}>{busy ? 'Processing…' : 'Confirm decision'}</Button>
      <Button type="button" disabled={busy} variant="outline" onClick={() => setTask(undefined)}>Cancel</Button>
    </form></Card>}
    {data.actions && <Card>
      <h3>Provider verification</h3>
      {!applications.length && <p>No pending applications.</p>}
      {applications.map(item => <div key={item.id}><p>{item.artisans?.business_name ?? item.artisan_id}</p>
        <Button disabled={!!task} onClick={()=>decide(item,true,'Approve provider')}>Approve</Button>
        <Button disabled={!!task} variant="outline" onClick={()=>decide(item,false,'Reject application')}>Reject</Button></div>)}
      <details><summary>Approved providers ({approved.length})</summary>
        {approved.map(item => <p key={item.id}>{item.artisans?.business_name ?? item.artisan_id} <Button disabled={!!task} variant="outline" onClick={()=>decide(item,false,'Suspend provider')}>Suspend</Button></p>)}
      </details>
    </Card>}
    {data.actions && <Card><h3>Exceptions and recovery</h3>
      {!data.incidents?.length && !data.exceptions?.length && !data.failures?.length && !data.refunds?.length && <p>No open cases.</p>}
      {[...(data.incidents ?? []), ...(data.exceptions ?? [])].map(item => <p key={item.id}>{item.incident_type ?? item.exception_type} · {item.booking_id} · {item.correlation_id}</p>)}
      {data.failures?.map(item => <p key={item.id}>{item.failure_class} · {item.attempts} attempts <Button disabled={!!task} variant="outline" onClick={()=>startDecision({ label:'Replay failed work', path:cases+'?action=recover',body:{dead_letter_id:item.id} })}>Replay</Button></p>)}
      {data.refunds?.map(item => <p key={item.id}>{item.booking_id} · NGN {(Number(item.amount)/100).toFixed(2)} · {item.status} {item.status==='REFUND_REQUESTED' &&
        <Button disabled={!!task} onClick={()=>command('Approve requested refund','APPROVED_REFUND',item.booking_id,item.id)}>Approve refund</Button>}</p>)}
    </Card>}
    {!data.bookings.length && <p>No bookings recorded.</p>}
    {data.bookings.map(item => <Card key={item.id}>
      <strong>{item.id}</strong><p>Booking · {item.booking_state}</p><p>Payment · {item.payment_state}</p>
      <p>Service · {item.fulfillment_state}</p><p>Settlement · {item.settlement_state}</p>
      {data.actions && <Select aria-label={'Action for booking '+item.id} value="" disabled={!!task} onChange={event=>{
        const op = event.currentTarget.value;
        const label = event.currentTarget.selectedOptions[0].text;
        if (op === 'finance' || op === 'reconcile' || op === 'queue') {
          const path = op==='finance' ? cases+'?action=finance' : op==='queue' ? '/api/settlements' : '/api/operator/reconciliation';
          startDecision({label,path,body:{booking_id:item.id}});
        } else if (op) command(label,op,item.id);
      }}>
        <option value="">Select an action</option><option value="reconcile">Reconcile payment</option>
        {decisions.map(([code,label]) => <option key={code} value={code}>{label}</option>)}
        <option value="queue">Queue settlement</option><option value="finance">Process sandbox transfer or refund</option>
      </Select>}
    </Card>)}
    {data.actions && <Card><h3>Settlements and command history</h3>
      {data.settlements?.map(item => <p key={item.id}>{item.booking_id} · NGN {(Number(item.amount)/100).toFixed(2)} · {item.status}</p>)}
      {data.commands?.map(item => <p key={item.correlation_id}>{item.command_type} · {item.status} · {item.correlation_id}</p>)}
      <h3>Automation rules</h3>
      {!rules.length && <p>No rules configured.</p>}
      {rules.map(rule => <p key={rule.id}>{rule.name} <Button disabled={!!task} variant="outline" onClick={()=>startDecision({ label:(rule.is_active?'Disable ':'Enable ')+rule.name, path:'/api/admin/automation-rules',method:'PATCH',body:{ id:rule.id,is_active:!rule.is_active } })}>{rule.is_active?'Disable':'Enable'}</Button></p>)}
    </Card>}
  </section>;
}
