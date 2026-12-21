'use client';

import { useEffect, useState } from 'react';

export default function LogoutPage() {
  const [error, setError] = useState(false);
  useEffect(() => {
    window.localStorage.removeItem('kajola_access_token');
    window.localStorage.removeItem('kajola_refresh_token');
    fetch('/api/auth/logout', { method: 'POST', body: '{}' })
      .then((response) => {
        if (response.ok) window.location.replace('/');
        else setError(true);
      }).catch(() => setError(true));
  }, []);
  return <main className="kj-shell__main" role="status">{error
    ? <>Could not sign out. <button onClick={() => window.location.reload()}>Try again</button></>
    : 'Signing out…'}</main>;
}
