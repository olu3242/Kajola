import type { DomainEvent } from '@kajola/contracts';
import type { WorkflowRunner } from './workflow-runner';

export type FlowTrigger = {
  eventName: string;
  workflowName: string;
  contextMapper?: (event: DomainEvent) => Record<string, unknown>;
};

export type FlowTriggerResult = {
  eventId:      string;
  eventName:    string;
  triggered:    Array<{ workflowName: string; runId: string }>;
  skipped:      Array<{ workflowName: string; reason: string }>;
};

export class FlowTriggerEngine {
  private triggers = new Map<string, FlowTrigger[]>();

  register(trigger: FlowTrigger): void {
    const list = this.triggers.get(trigger.eventName) ?? [];
    list.push(trigger);
    this.triggers.set(trigger.eventName, list);
  }

  async processEvent(event: DomainEvent, runner: WorkflowRunner): Promise<FlowTriggerResult> {
    const matches = this.triggers.get(event.name) ?? [];
    const triggered: FlowTriggerResult['triggered'] = [];
    const skipped:   FlowTriggerResult['skipped']   = [];

    for (const trigger of matches) {
      const input = trigger.contextMapper
        ? trigger.contextMapper(event)
        : event.payload;

      try {
        const run = await runner.start(trigger.workflowName, {
          tenantId:    event.tenantId,
          triggeredBy: event.metadata.actorId,
          correlationId: event.metadata.correlationId,
          input,
        });
        triggered.push({ workflowName: trigger.workflowName, runId: run.runId });
      } catch (err) {
        skipped.push({
          workflowName: trigger.workflowName,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { eventId: event.id, eventName: event.name, triggered, skipped };
  }

  listTriggers(): FlowTrigger[] {
    return [...this.triggers.values()].flat();
  }
}

// ── SORF default trigger table ─────────────────────────────────────────────

export const SORF_TRIGGERS: FlowTrigger[] = [
  {
    eventName:    'booking.slot.held.v1',
    workflowName: 'wf_booking_expire_slot_hold_v1',
    contextMapper: (e) => ({
      bookingId:      e.aggregateId,
      bookingStatus:  'held',
      holdDurationMs: e.payload.holdDurationMs ?? 15 * 60 * 1000,
    }),
  },
  {
    eventName:    'payment.deposit.confirmed.v1',
    workflowName: 'wf_booking_full_lifecycle_v1',
    contextMapper: (e) => ({ bookingId: e.aggregateId, ...e.payload }),
  },
  {
    eventName:    'payment.deposit.failed.v1',
    workflowName: 'wf_payment_recover_failed_deposit_v1',
    contextMapper: (e) => ({ bookingId: e.aggregateId, ...e.payload }),
  },
  {
    eventName:    'payment.deposit.paid.v1',
    workflowName: 'wf_payment_deposit_to_payout_v1',
    contextMapper: (e) => ({ bookingId: e.aggregateId, serviceStatus: 'pending', ...e.payload }),
  },
  {
    eventName:    'service.assigned.v1',
    workflowName: 'wf_service_field_delivery_v1',
    contextMapper: (e) => ({ bookingId: e.aggregateId, ...e.payload }),
  },
  {
    eventName:    'service.completed.v1',
    workflowName: 'wf_customer_collect_feedback_v1',
    contextMapper: (e) => ({ bookingId: e.aggregateId, ...e.payload }),
  },
  {
    eventName:    'service.completed.v1',
    workflowName: 'wf_review_collect_and_score_v1',
    contextMapper: (e) => ({ bookingId: e.aggregateId, ...e.payload }),
  },
  {
    eventName:    'dispute.opened.v1',
    workflowName: 'wf_dispute_resolve_v1',
    contextMapper: (e) => ({ disputeId: e.aggregateId, bookingId: e.payload.bookingId, ...e.payload }),
  },
  {
    eventName:    'provider.registered.v1',
    workflowName: 'wf_provider_onboard_to_active_v1',
    contextMapper: (e) => ({ providerId: e.aggregateId, ...e.payload }),
  },
  {
    eventName:    'quote.requested.v1',
    workflowName: 'wf_quote_convert_to_booking_v1',
    contextMapper: (e) => ({ quoteId: e.aggregateId, ...e.payload }),
  },
  {
    eventName:    'customer.created.v1',
    workflowName: 'wf_customer_lifecycle_segment_v1',
    contextMapper: (e) => ({ customerId: e.aggregateId, ...e.payload }),
  },
];

export function createFlowTriggerEngine(triggers: FlowTrigger[] = SORF_TRIGGERS): FlowTriggerEngine {
  const engine = new FlowTriggerEngine();
  for (const t of triggers) { engine.register(t); }
  return engine;
}
