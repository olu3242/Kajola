const routes: Record<string, string[]> = {
  artisan: ['/artisan'],
  client: ['/dashboard', '/booking', '/payment'],
  owner: ['/owner'],
  tenant_admin: ['/owner', '/admin'],
  admin: ['/admin'],
  super_admin: ['/admin'],
};

export function mayVisit(role: string, path: string) {
  return (routes[role] ?? []).some((prefix) => path === prefix || path.startsWith(prefix + '/'));
}

export function loginDestination(role: string, requested?: string | null): string {
  const fallback = role === 'artisan' ? '/artisan/dashboard' :
    role === 'owner' || role === 'tenant_admin' ? '/owner/dashboard' :
    role === 'admin' || role === 'super_admin' ? '/admin/dashboard' : '/discovery';
  if (!requested?.startsWith('/') || requested.startsWith('//') || requested.includes('\\')) return fallback;
  try {
    const url = new URL(requested, 'https://kajola.invalid');
    if (url.origin !== 'https://kajola.invalid' || url.pathname.startsWith('//')) return fallback;
    if (!(mayVisit(role, url.pathname) || /^\/discovery(?:\/|$)/.test(url.pathname))) return fallback;
    return url.pathname + url.search;
  } catch {
    return fallback;
  }
}
