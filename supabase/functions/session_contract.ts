// A gateway token must never substitute for an explicitly supplied application
// session. Direct clients may still present their Kajola bearer token.
export function sessionCredential(headers: Headers): string | null {
  if (headers.has('x-kajola-session')) return headers.get('x-kajola-session')?.trim() || null;
  const authorization = headers.get('authorization');
  return authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() || null : null;
}

type SessionClaims = { sub?: string; tenant_id?: unknown; role?: unknown };
type SessionUser = { id: string; tenant_id: string; role: string; is_active: boolean; tenants?: { slug?: string } };

export function matchesSessionUser(claims: SessionClaims, user: SessionUser | null, tenantSlug?: string): user is SessionUser {
  return Boolean(tenantSlug && user?.is_active && user.id && user.tenant_id && user.role &&
    user.id === claims.sub && user.tenant_id === claims.tenant_id && user.role === claims.role &&
    user.tenants?.slug === tenantSlug);
}
