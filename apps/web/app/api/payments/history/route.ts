import { store } from '@/lib/store';
import { isLocalMode } from '@/lib/local-mode';
import { getSessionUser } from '@/lib/session';
import { NextRequest, NextResponse } from 'next/server';
import { forwardToFunctionWithQuery } from '../../_proxy';

export async function GET(req: NextRequest) {
  if (isLocalMode) {
    const user = getSessionUser(req);
    if (!user || user.role !== 'client') return NextResponse.json({ error: 'Customer session required' }, { status: 403 });
    const ids = new Set(store.bookings.filter(item => item.client_id === user.id).map(item => item.id));
    const payments = store.payments.filter(item => ids.has(item.booking_id)).map(item => ({
      id: item.id, amount_cents: item.amount_kobo, currency: 'NGN', status: item.status,
      provider: 'Local simulation', reference: item.reference, created_at: item.created_at,
    }));
    return NextResponse.json({ payments });
  }
  return forwardToFunctionWithQuery('payments/history', req);
}
