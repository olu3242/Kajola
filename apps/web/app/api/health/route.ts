import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function GET() {
  return NextResponse.json({
    status: 'ok', ts: new Date().toISOString(),
    revision: process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.DEPLOYMENT_SHA ?? null,
    environment: process.env.VERCEL_ENV ?? 'local',
  }, { headers: { 'Cache-Control': 'no-store' } });
}
