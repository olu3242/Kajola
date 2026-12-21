import { NextRequest, NextResponse } from 'next/server';
import { runtimeMode, isLocalMode } from '@/lib/local-mode';
import { durableRequest } from '@/lib/durable-flow-runtime';
import { getRuntimeUser } from '@/lib/server-auth';
import { store } from '@/lib/store';
import { forwardToFunction } from '../../_proxy';

export const dynamic = 'force-dynamic';
const routes = {
  command: 'marketplace-operations/operator-command',
  finance: 'marketplace-operations/finance-worker',
  recover: 'automation/recover',
} as const;

async function authorize(req: NextRequest) {
  const actor = await getRuntimeUser(req);
  if (!actor) return NextResponse.json({ error: 'Sign in required' }, { status: 401 });
  if (!actor.isPlatformOperator) return NextResponse.json({ error: 'Platform operator required' }, { status: 403 });
}

export async function GET(req: NextRequest) {
  const denial = await authorize(req);
  if (denial) return denial;
  const headers = { 'Cache-Control': 'private, no-store' };
  if (isLocalMode) {
    const bookings = store.bookings.slice(-20).map(({ id, booking_state, payment_state, fulfillment_state, settlement_state }) =>
      ({ id, booking_state, payment_state, fulfillment_state, settlement_state }));
    return NextResponse.json({ mode: 'local', bookings, actions: false }, { headers });
  }
  try {
    const queries = {
      bookings: 'bookings?select=id,booking_state,payment_state,fulfillment_state,settlement_state',
      refunds: 'refunds?select=id,booking_id,amount,status&status=in.(REFUND_REQUESTED,REFUND_PROCESSING,REFUND_FAILED)',
      settlements: 'settlements?select=id,booking_id,status,amount',
      exceptions: 'reconciliation_exceptions?select=id,booking_id,exception_type,state,correlation_id&state=in.(OPEN,INVESTIGATING)',
      incidents: 'incident_evidence?select=id,booking_id,incident_type,severity,correlation_id&state=eq.OPEN',
      failures: 'workflow_dead_letters?select=id,failure_class,attempts&status=eq.OPEN',
      commands: 'operator_commands?select=resource_id,command_type,status,correlation_id',
    };
    const rows = await Promise.all(Object.entries(queries).map(async ([key, query]) =>
      [key, await durableRequest<unknown[]>('/rest/v1/' + query + '&order=created_at.desc&limit=30')] as const));
    return NextResponse.json({ mode: runtimeMode, ...Object.fromEntries(rows), actions: runtimeMode === 'sandbox' }, { headers });
  } catch {
    return NextResponse.json({ error: 'Operations data unavailable. Check readiness before retrying.' }, { status: 503 });
  }
}

export async function POST(req: NextRequest) {
  const denial = await authorize(req);
  if (denial) return denial;
  if (runtimeMode !== 'sandbox') return NextResponse.json({ error: 'Sandbox only' }, { status: 403 });
  if (req.headers.get('origin') !== req.nextUrl.origin || !req.headers.get('content-type')?.startsWith('application/json')) {
    return NextResponse.json({ error: 'Same-origin JSON request required' }, { status: 403 });
  }
  const action = req.nextUrl.searchParams.get('action');
  if (action !== 'command' && action !== 'finance' && action !== 'recover') {
    return NextResponse.json({ error: 'Unknown operation' }, { status: 400 });
  }
  return forwardToFunction(routes[action], req);
}
