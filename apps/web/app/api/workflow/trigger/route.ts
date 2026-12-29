import { NextRequest, NextResponse } from 'next/server';
import { createInMemoryWorkflowOS } from '@kajola/workflow-os';
import { createInMemoryRuntime } from '@kajola/runtime-os';
import type { DomainEvent } from '@kajola/contracts';

export const runtime = 'nodejs';
export const maxDuration = 60;

// Singleton workflow OS — each deployment gets one in-memory instance.
// Production would swap in Supabase-backed repositories; interface is identical.
let wfOS: ReturnType<typeof createInMemoryWorkflowOS> | null = null;

function getWorkflowOS() {
  if (!wfOS) {
    const executor = createInMemoryRuntime().executor;
    wfOS = createInMemoryWorkflowOS(executor);
  }
  return wfOS;
}

export async function POST(req: NextRequest) {
  let event: DomainEvent;
  try {
    event = (await req.json()) as DomainEvent;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!event.id || !event.name || !event.tenantId) {
    return NextResponse.json(
      { error: 'Missing required fields: id, name, tenantId' },
      { status: 422 },
    );
  }

  const { trigger, runner } = getWorkflowOS();
  const result = await trigger.processEvent(event, runner);

  return NextResponse.json(result, { status: 200 });
}
