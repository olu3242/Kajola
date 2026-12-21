import { NextResponse } from 'next/server';

// Registration is invitation-only. A browser-submitted Google profile cannot
// establish marketplace membership.
export async function POST() {
  return NextResponse.json({ error: 'Sign in with the phone number on your Kajola invitation.' }, { status: 403 });
}
