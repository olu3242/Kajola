import { NextRequest, NextResponse } from 'next/server';
import { isLocalMode } from '@/lib/local-mode';
import { getRuntimeUser } from '@/lib/server-auth';
import { forwardToFunctionWithQuery } from '../../_proxy';

export async function GET(req: NextRequest) {
  const actor = await getRuntimeUser(req);
  if (!actor) return NextResponse.json({error:'Sign in required'}, {status:401});
  if (!actor.isPlatformOperator && actor.role !== 'tenant_admin') {
    return NextResponse.json({error:'Operator access required'}, {status:403});
  }
  if (isLocalMode) return NextResponse.json({local:true});
  return forwardToFunctionWithQuery('admin_dashboard', req);
}
