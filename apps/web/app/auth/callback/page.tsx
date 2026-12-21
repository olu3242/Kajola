import Link from 'next/link';
import { AuthShell } from '../../components/shells';

export default function AuthCallbackPage() {
  return <AuthShell>
    <h1>Use your invitation</h1>
    <p>The Kajola pilot uses the phone number on your invitation to find your workspace.</p>
    <Link className="kj-btn kj-btn--primary" href="/auth/login">Sign in with your phone</Link>
  </AuthShell>;
}
