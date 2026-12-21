import { describe, expect, it } from 'vitest';
import {
  DeferredRuntime, InMemoryFlowRepository, PersistentFlowOrchestrator, SupabaseWorkflowWorker,
  type FlowEvent,
} from '@kajola/orchestration';
import { BOOKING_HOLD_MS, WF_HOLD_EXPIRE, futureBookingReminders } from '@kajola/workflow-os';
import { bookingFlow } from '../../apps/web/lib/booking-flow';
import { runtimeRetryDecision } from '../../supabase/functions/runtime_helpers';
import { sandboxAction } from '../../supabase/functions/process-events/policy';

describe('B13/B26 durable booking coordination', () => {
  it('keeps early payment and completion replayable across worker restarts', async () => {
    const repo = new InMemoryFlowRepository();
    const restart = () => new PersistentFlowOrchestrator(repo, new DeferredRuntime());
    await restart().registerFlow(bookingFlow);
    const flow = await restart().startFlow({
      flowKey: bookingFlow.key, flowVersion: bookingFlow.version, workflowType: 'booking', workflowId: 'b',
      actor: { type: 'SYSTEM', id: 'worker' }, tenantId: 't', correlationId: 'corr',
    });
    const event = (eventType: string): FlowEvent => ({
      eventId: eventType, eventType, correlationId: 'corr', tenantId: 't', workflowId: 'b',
      occurredAt: new Date().toISOString(), schemaVersion: 1, payload: {},
    });
    const pay = event('payment.succeeded');
    const done = event('booking.completed');
    const deliver = (value: FlowEvent) => restart().processEvent(flow.id, value);
    const work = async (node: string, output?: unknown) => {
      const step = (await restart().resolveNext(flow.id)).find((s) => s.nodeId === node);
      expect(step).toBeDefined();
      return restart().completeWork(flow.id, step!.id, output);
    };
    await expect(deliver(pay)).rejects.toThrow('FLOW_EVENT_EARLY');
    await expect(deliver(done)).rejects.toThrow('FLOW_EVENT_EARLY');
    expect(repo.receipts).toHaveLength(0);
    await work('schedule_hold_expiry');
    await deliver(pay);
    await deliver(event('booking.confirmed'));
    expect((await repo.getInstance(flow.id))?.context.lastEvent).toEqual(pay);
    await work('payment_route', { route: 'provider_payment' });
    await expect(deliver(done)).rejects.toThrow('FLOW_EVENT_EARLY');
    await work('notify_provider');
    await work('notify_customer');
    await work('schedule_reminders');
    await deliver(done);
    await work('request_review');
    const closed = await work('prepare_settlement');
    expect(closed.status).toBe('COMPLETED');
    for (let i = 0; i < 20; i++) await deliver(pay);
    expect(repo.receipts).toHaveLength(3);
    expect(repo.audits.filter((entry) => entry.action === 'flow.completed')).toHaveLength(1);
    expect(closed.checkpoints.map(({ key }) => key)).toEqual(['booking_confirmed','service_completed']);
  });

  it('uses the PostgreSQL deadline and omits overdue reminders', () => {
    expect(BOOKING_HOLD_MS).toBe(300000);
    const timer = WF_HOLD_EXPIRE.steps[0].timerMs;
    if (typeof timer !== 'function') throw new Error('deadline timer missing');
    expect(timer({ state: {} } as Parameters<typeof timer>[0])).toBe(300000);
    expect(timer({ state: { heldUntil: '2020-01-01T00:00:00Z' } } as Parameters<typeof timer>[0])).toBe(0);
    const now = Date.parse('2026-12-01T00:00:00Z');
    expect(futureBookingReminders('2026-12-01T02:00:00Z', now)).toHaveLength(0);
    expect(futureBookingReminders('2026-12-01T04:00:00Z', now).map((r) => r.hours)).toEqual([2]);
    expect(futureBookingReminders('2026-12-03T04:00:00Z', now).map((r) => r.hours)).toEqual([24,2]);
  });

  it('sends only a lease-bound failure class when an integration is unavailable', async () => {
    const bodies: string[] = [];
    const worker = new SupabaseWorkflowWorker({
      url: 'https://example.invalid', serviceRoleKey: 'synthetic', runtimeMode: 'sandbox', workerId: 'worker',
      fetch: async (url, init) => {
        bodies.push(String(init?.body));
        if (String(url).endsWith('claim_ready_flow_steps')) return Response.json([{
          id: 'step', attempt: 2, lease_owner: 'worker', node_id: 'retry', flow_instance_id: 'f', idempotency_key: 'stable',
        }]);
        if (String(url).endsWith('fail_flow_work')) return Response.json('READY');
        return new Response(null, { status: 204 });
      },
    }, async () => { throw new Error('upstream private details'); });
    expect(await worker.runOnce()).toMatchObject({ claimed: 1, retried: 1, deadLettered: 0 });
    expect(bodies.join('')).not.toContain('private details');
    expect(JSON.parse(bodies[2])).toMatchObject({ target_step: 'step', expected_attempt: 2, worker_id: 'worker' });
  });
});

describe('B14/B27 sandbox actions', () => {
  const event = { event_type: 'provider.onboarded', payload: { user_id: 'u' } };
  const config = { channel: 'in_app', title: 'Welcome', body: 'Complete your profile', user_id: 'payload.user_id' };
  it('isolates channels, blocks arbitrary effects and avoids duplicate booking sends', () => {
    const action = { action_type: 'send_notification', config };
    expect(sandboxAction(event, action)?.recipient).toBe('u');
    expect(sandboxAction({ ...event, event_type: 'booking.confirmed' }, action)).toBeNull();
    expect(() => sandboxAction(event, { ...action, config: { ...config, channel: 'sms' } })).toThrow('DENIED');
    expect(() => sandboxAction(event, { ...action, config: { ...config, user_id: 'arbitrary' } })).toThrow('DENIED');
    expect(() => sandboxAction(event, { action_type: 'trigger_reward' })).toThrow('DENIED');
  });

  it('backs off and stops after three failed attempts', () => {
    const attempts = [0,1,2].map((count) => runtimeRetryDecision({ currentRetryCount: count, failureClass: 'DEPENDENCY_FAILURE' }));
    expect(attempts.map((attempt) => attempt.nextStatus)).toEqual(['pending','pending','failed']);
    expect(attempts[1].delaySeconds).toBeGreaterThan(attempts[0].delaySeconds);
    expect(runtimeRetryDecision({ currentRetryCount: 0, failureClass: 'POLICY_VIOLATION' }).retry).toBe(false);
  });
});
