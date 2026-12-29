/**
 * Flow Trigger OS — unit certification tests
 * Tests the event → workflow binding layer.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  FlowTriggerEngine,
  createFlowTriggerEngine,
  SORF_TRIGGERS,
} from '@kajola/workflow-os';
import { createInMemoryWorkflowOS } from '@kajola/workflow-os';
import { createInMemoryRuntime } from '@kajola/runtime-os';
import type { DomainEvent } from '@kajola/contracts';

function makeEvent(overrides: Partial<DomainEvent> = {}): DomainEvent {
  return {
    id:            `evt_${Date.now()}`,
    name:          'booking.slot.held.v1',
    version:       1,
    tenantId:      'ada-1-tenant',
    aggregateId:   'bk_test',
    aggregateType: 'booking',
    payload:       { bookingId: 'bk_test', holdDurationMs: 0 },
    metadata: {
      operationId:   'opr_test',
      correlationId: 'cor_test',
      actorId:       'usr_test',
      traceId:       'trc_test',
    },
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('Flow Trigger OS', () => {
  let runtime: ReturnType<typeof createInMemoryRuntime>;
  let wfOS: ReturnType<typeof createInMemoryWorkflowOS>;

  beforeEach(() => {
    runtime = createInMemoryRuntime();
    wfOS    = createInMemoryWorkflowOS(runtime.executor);

    // Register handlers required by the hold-expire workflow
    runtime.executor.register('CancelBooking', async (i) => ({ status: 'cancelled', ...i as object }));
  });

  // ── 1. Engine registers and lists triggers ────────────────────────────────
  it('createFlowTriggerEngine loads all SORF_TRIGGERS', () => {
    const engine = createFlowTriggerEngine();
    const names = engine.listTriggers().map((t) => t.eventName);
    expect(names).toContain('booking.slot.held.v1');
    expect(names).toContain('payment.deposit.confirmed.v1');
    expect(names).toContain('dispute.opened.v1');
    expect(names).toContain('provider.registered.v1');
    expect(engine.listTriggers().length).toBe(SORF_TRIGGERS.length);
  });

  // ── 2. Known event starts the right workflow ──────────────────────────────
  it('booking.slot.held.v1 triggers wf_booking_expire_slot_hold_v1', async () => {
    const event = makeEvent({ name: 'booking.slot.held.v1' });
    const result = await wfOS.trigger.processEvent(event, wfOS.runner);

    expect(result.triggered.length).toBe(1);
    expect(result.triggered[0].workflowName).toBe('wf_booking_expire_slot_hold_v1');
    expect(result.triggered[0].runId).toMatch(/^wfr_/);
    expect(result.skipped.length).toBe(0);
  });

  // ── 3. Unknown event produces no triggers ────────────────────────────────
  it('unknown event produces no triggered workflows', async () => {
    const event = makeEvent({ name: 'some.unknown.event.v1' });
    const result = await wfOS.trigger.processEvent(event, wfOS.runner);

    expect(result.triggered.length).toBe(0);
    expect(result.skipped.length).toBe(0);
    expect(result.eventName).toBe('some.unknown.event.v1');
  });

  // ── 4. Single event can trigger multiple workflows ────────────────────────
  it('service.completed.v1 triggers both feedback and review workflows', async () => {
    // Register handlers needed by both workflows
    runtime.executor.register('RequestReview',   async () => ({ requested: true }));
    runtime.executor.register('UpdateTrustScore', async () => ({ updated: true }));

    const event = makeEvent({ name: 'service.completed.v1', payload: { bookingId: 'bk_test' } });
    const result = await wfOS.trigger.processEvent(event, wfOS.runner);

    const names = result.triggered.map((t) => t.workflowName);
    expect(names).toContain('wf_customer_collect_feedback_v1');
    expect(names).toContain('wf_review_collect_and_score_v1');
  });

  // ── 5. contextMapper shapes workflow input correctly ──────────────────────
  it('contextMapper passes holdDurationMs from event payload', async () => {
    const event = makeEvent({
      name:    'booking.slot.held.v1',
      payload: { bookingId: 'bk_test', holdDurationMs: 500 },
    });
    const result = await wfOS.trigger.processEvent(event, wfOS.runner);
    expect(result.triggered.length).toBe(1);

    // Verify the run exists with the correct input
    const run = [...wfOS.repo.runs.values()][0];
    expect(run.input.holdDurationMs).toBe(500);
    expect(run.input.bookingStatus).toBe('held');
  });

  // ── 6. Workflow not found goes to skipped, not thrown ────────────────────
  it('missing workflow registration goes to skipped, engine keeps running', async () => {
    const engine = new FlowTriggerEngine();
    engine.register({ eventName: 'test.event.v1', workflowName: 'wf_does_not_exist_v1' });
    engine.register({
      eventName:    'test.event.v1',
      workflowName: 'wf_booking_expire_slot_hold_v1',
      contextMapper: () => ({ bookingId: 'bk_test', bookingStatus: 'held', holdDurationMs: 0 }),
    });

    const event = makeEvent({ name: 'test.event.v1' });
    const result = await engine.processEvent(event, wfOS.runner);

    expect(result.skipped.length).toBe(1);
    expect(result.skipped[0].workflowName).toBe('wf_does_not_exist_v1');
    expect(result.triggered.length).toBe(1);
    expect(result.triggered[0].workflowName).toBe('wf_booking_expire_slot_hold_v1');
  });

  // ── 7. Result shape ───────────────────────────────────────────────────────
  it('result carries eventId and eventName', async () => {
    const event = makeEvent({ id: 'evt_shape_test', name: 'booking.slot.held.v1' });
    const result = await wfOS.trigger.processEvent(event, wfOS.runner);

    expect(result.eventId).toBe('evt_shape_test');
    expect(result.eventName).toBe('booking.slot.held.v1');
  });

  // ── 8. Provider registered triggers onboarding workflow ──────────────────
  it('provider.registered.v1 triggers wf_provider_onboard_to_active_v1', async () => {
    runtime.executor.register('VerifyProvider',  async () => ({ verified: true }));
    runtime.executor.register('ActivateProvider', async () => ({ activated: true }));

    const event = makeEvent({
      name:         'provider.registered.v1',
      aggregateId:  'pvd_test',
      aggregateType: 'provider',
      payload:      { profileComplete: true },
    });
    const result = await wfOS.trigger.processEvent(event, wfOS.runner);
    expect(result.triggered.some((t) => t.workflowName === 'wf_provider_onboard_to_active_v1')).toBe(true);
  });

  // ── 9. Dispute opened triggers dispute resolution workflow ────────────────
  it('dispute.opened.v1 triggers wf_dispute_resolve_v1', async () => {
    runtime.executor.register('SubmitDisputeEvidence',  async () => ({ submitted: true }));
    runtime.executor.register('ApplyDisputeResolution', async () => ({ applied: true }));
    runtime.executor.register('IssueRefund',            async () => ({ refunded: true }));
    runtime.executor.register('UpdateTrustScore',       async () => ({ updated: true }));

    const event = makeEvent({
      name:         'dispute.opened.v1',
      aggregateId:  'disp_test',
      aggregateType: 'dispute',
      payload:      { bookingId: 'bk_test', reason: 'no-show' },
    });
    const result = await wfOS.trigger.processEvent(event, wfOS.runner);
    expect(result.triggered.some((t) => t.workflowName === 'wf_dispute_resolve_v1')).toBe(true);
  });

  // ── 10. Custom trigger can be registered alongside defaults ───────────────
  it('custom trigger registered on top of defaults is processed', async () => {
    let customRan = false;
    const customRunner = {
      start: async (name: string) => {
        if (name === 'wf_custom_v1') customRan = true;
        return wfOS.runner.start(name === 'wf_custom_v1' ? 'wf_booking_expire_slot_hold_v1' : name, {
          tenantId: 'ada-1-tenant', triggeredBy: 'test', input: { bookingId: 'bk_test', bookingStatus: 'held', holdDurationMs: 0 },
        });
      },
      register: wfOS.runner.register.bind(wfOS.runner),
    };

    const engine = new FlowTriggerEngine();
    engine.register({ eventName: 'custom.event.v1', workflowName: 'wf_custom_v1' });

    const event = makeEvent({ name: 'custom.event.v1', payload: { bookingId: 'bk_test', bookingStatus: 'held', holdDurationMs: 0 } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await engine.processEvent(event, customRunner as any);
    expect(customRan).toBe(true);
  });
});
