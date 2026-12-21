'use client';

import { loginDestination } from '../../../lib/navigation';
import Link from 'next/link';
import { useState } from 'react';
import { AuthShell } from '../../components/shells';
import { Alert, Button, Field, Input } from '../../components/ui';

export default function SignupPage() {
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState(''); const [otp, setOtp] = useState(''); const [fullName, setFullName] = useState('');
  const [message, setMessage] = useState(''); const [tone, setTone] = useState<'success' | 'error'>('error');
  const [loading, setLoading] = useState(false); const [sendingOtp, setSendingOtp] = useState(false); const [otpSent, setOtpSent] = useState(false);

  async function handleSendOtp() {
    if (!phone.trim()) { setMessage('Enter your phone number first.'); return; }
    setMessage(''); setSendingOtp(true);
    try { const response = await fetch('/api/auth/send-otp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: phone.trim(), purpose: 'signup' }) }); const data = await response.json(); if (!response.ok) throw new Error(data.error ?? 'Failed to send OTP.'); setTone('success'); setMessage('OTP sent. Check your phone for the code.'); setOtpSent(true); }
    catch (reason) { setTone('error'); setMessage(reason instanceof Error ? reason.message : 'Unexpected error.'); setOtpSent(false); }
    finally { setSendingOtp(false); }
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); setMessage(''); setLoading(true);
    try { const response = await fetch('/api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: phone.trim(), otp_code: otp.trim(), full_name: fullName.trim(), email: email.trim() }) }); const data = await response.json(); if (!response.ok) throw new Error(data.error ?? 'Signup failed.'); window.location.replace(loginDestination(data.user.role, data.user.role === 'artisan' ? '/artisan/onboarding' : null)); }
    catch (reason) { setTone('error'); setMessage(reason instanceof Error ? reason.message : 'Unexpected error.'); }
    finally { setLoading(false); }
  }

  return <AuthShell><p className="kj-page-header__eyebrow">Create your account</p><h1>Join Kajola</h1><p>Use the phone number on your invitation. Your invitation determines your workspace.</p><form className="kj-form" onSubmit={handleSubmit}>
    <Field label="Full name" htmlFor="signup-name"><Input id="signup-name" value={fullName} onChange={(event) => setFullName(event.target.value)} placeholder="Amina Ade" autoComplete="name" required /></Field>
    <Field label="Email for payment receipts" htmlFor="signup-email"><Input id="signup-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" required /></Field>
    <Field label="Phone number" htmlFor="signup-phone"><Input id="signup-phone" type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="+234 812 345 6789" autoComplete="tel" required /></Field>
    <Button type="button" variant="outline" block onClick={handleSendOtp} disabled={sendingOtp || !phone.trim()}>{sendingOtp ? 'Sending OTP…' : otpSent ? 'Resend OTP' : 'Send OTP'}</Button>
    {otpSent ? <><Field label="OTP code" htmlFor="signup-otp"><Input id="signup-otp" inputMode="numeric" value={otp} onChange={(event) => setOtp(event.target.value)} placeholder="123456" autoComplete="one-time-code" maxLength={6} required /></Field><Button type="submit" block disabled={loading}>{loading ? 'Creating account…' : 'Create account'}</Button></> : null}
  </form>{message ? <div style={{ marginTop: 'var(--space-4)' }}><Alert tone={tone}>{message}</Alert></div> : null}<p className="kj-small kj-muted" style={{ textAlign: 'center' }}>Already registered? <Link href="/auth/login">Log in</Link></p></AuthShell>;
}
