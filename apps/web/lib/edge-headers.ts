// The Supabase gateway validates its public project key. Application identity
// is a separate signed credential, checked against the active marketplace session.
export function edgeHeaders(accessToken?: string | null): Headers {
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!key) throw new Error('SUPABASE_ANON_KEY_MISSING');
  const headers = new Headers({
    'Content-Type': 'application/json',
    apikey: key,
    Authorization: `Bearer ${key}`,
  });
  if (accessToken) headers.set('x-kajola-session', accessToken);
  return headers;
}
