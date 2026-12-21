import { store } from '@/lib/store';
import { isLocalMode } from '@/lib/local-mode';
import { NextRequest, NextResponse } from 'next/server';
import { forwardToFunctionWithQuery } from '../../../_proxy';

export async function GET(req: NextRequest, { params: pending }: { params: Promise<{ artisanId: string }> }) {
  const params = await pending;
  if (isLocalMode) {
    const reviews = store.reviews.filter(row => row.provider_id === params.artisanId)
      .map(({ id, rating, comment, created_at }) => ({ id, rating, comment, created_at }));
    return NextResponse.json({ reviews });
  }
  return forwardToFunctionWithQuery(`artisans/${params.artisanId}/reviews`, req);
}
