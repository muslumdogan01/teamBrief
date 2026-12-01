import AccountButton from './AccountButton.tsx'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { checked } from './backend.ts'
import { accountError, inviteRequest } from './account-flow.ts'
import type { InviteLink } from './account-flow.ts'

export function RecoveryRequest({ client, onBack }: { client: SupabaseClient; onBack: () => void }) {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending.current) return
    pending.current = true
    setBusy(true)
    const redirect = new URL('/?account=recovery', window.location.origin)
    try { await client.auth.resetPasswordForEmail(email.trim(), { redirectTo: redirect.href }) }
    catch { /* Return the same response regardless of account existence. */ }
    finally { pending.current = false; setBusy(false); setSent(true) }
  }
  return <main className="auth-page"><form className="panel account-card account-form" onSubmit={submit}>
    <h1>Reset your password</h1>
    {sent ? <p role="status">If an account exists for that email, a reset link will arrive shortly.</p> : <>
      <label className="account-field">Email<input type="email" autoComplete="email" required value={email}
        onChange={event => setEmail(event.target.value)} /></label>
    </>}
    <div className="account-actions">
      {!sent && <AccountButton type="submit" variant="primary" disabled={busy}>{busy ? 'Sending…' : 'Send reset link'}</AccountButton>}
      <AccountButton onClick={onBack}>Back to sign in</AccountButton>
    </div>
  </form></main>
}

export function InviteVerification({ client, link, onBack, signIn }: {
  client: SupabaseClient; link: InviteLink; onBack: () => void; signIn: React.ReactNode
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  if (!link.token) return <main className="auth-page"><section className="panel account-card account-form">
    <h1>Invitation unavailable</h1>
    <p>Ask your pub administrator for a new link.</p>
    <div className="account-actions"><AccountButton onClick={onBack}>Back to sign in</AccountButton></div>
  </section></main>
  if (!link.proof) return signIn
  async function verify() {
    if (busy || !link.proof) return
    setBusy(true); setError('')
    try {
      if (!checked(await client.rpc('teambrief_invite_available', { p_token: link.token }))) {
        throw new Error('This invitation has expired, was cancelled, or has already been used.')
      }
      checked(await client.auth.verifyOtp({ token_hash: link.proof, type: link.kind }))
    } catch (error) { setError(accountError(error)) }
    finally { setBusy(false) }
  }
  return <main className="auth-page"><section className="panel account-card account-form">
    <h1>Activate your TeamBrief account</h1>
    <p>Verify your invitation to set up your account.</p>
    {error && <p className="error-banner" role="alert">{error}</p>}
    <div className="account-actions">
      <AccountButton variant="primary" onClick={verify} disabled={busy}>{busy ? 'Verifying…' : 'Verify invitation'}</AccountButton>
      <AccountButton onClick={onBack}>Back to sign in</AccountButton>
    </div>
  </section></main>
}

export function CompleteAccount({ client, user, invite, recovery, onDone, onBack, onSignOut }: {
  client: SupabaseClient; user: User | null; invite?: InviteLink; recovery: boolean;
  onDone: () => void; onBack: () => void; onSignOut: () => void
}) {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [savedPassword, setSavedPassword] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [inviteStatus, setInviteStatus] = useState<'loading' | 'setup' | 'ready' | 'unavailable'>('loading')
  useEffect(() => {
    const token = invite?.token
    if (!token || !user?.id) return
    let alive = true
    async function check() {
      try {
        const setup = checked(await client.rpc('teambrief_invite_needs_setup', { p_token: token }))
        if (alive) setInviteStatus(setup ? 'setup' : 'ready')
      } catch (error) {
        if (alive) { setError(accountError(error)); setInviteStatus('unavailable') }
      }
    }
    void check()
    return () => { alive = false }
  }, [client, invite?.token, user?.id])
  const setup = inviteStatus === 'setup'
  const changePassword = (!invite && recovery) || (setup && !savedPassword)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setError('')
    if (changePassword && password !== confirmation) { setError('Passwords do not match.'); return }
    if (setup && !name.trim()) { setError('Enter your name.'); return }
    setBusy(true)
    try {
      if (changePassword) {
        if (invite) await inviteRequest(client, { action: 'set-password', token: invite.token, password, name: name.trim() })
        else checked<unknown>(await client.auth.updateUser({ password }))
        setSavedPassword(true); setPassword(''); setConfirmation('')
      }
      if (invite) checked(await client.rpc('accept_teambrief_invite', { p_token: invite.token, p_name: null }))
      onDone()
    } catch (error) { setError(accountError(error)) }
    finally { setBusy(false) }
  }

  const valid = invite ? Boolean(invite.token && user) : Boolean(user && recovery)
  const showSubmit = valid && (!invite || inviteStatus === 'setup' || inviteStatus === 'ready')
  return <main className="auth-page"><form className="panel account-card account-form" onSubmit={submit}>
    <h1>{invite ? 'Accept your invitation' : 'Choose a new password'}</h1>
    {!valid ? <p>This link is invalid or has expired. Request a new link to continue.</p>
      : invite && inviteStatus === 'loading' ? <p role="status">Checking invitation…</p>
      : invite && inviteStatus === 'unavailable' ? <p role="alert" className="error-banner">{error}</p> : <>
      {invite && <p>Signed in as <strong>{user?.email}</strong>. Use the email address that received the invitation.</p>}
      {setup && <label className="account-field">Name<input autoComplete="name" required maxLength={100} value={name}
        onChange={event => setName(event.target.value)} /></label>}
      {changePassword && <>
        <label className="account-field">New password<input type="password" autoComplete="new-password" required minLength={12}
          value={password} onChange={event => setPassword(event.target.value)} /></label>
        <label className="account-field">Confirm new password<input type="password" autoComplete="new-password" required minLength={12}
          value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>
      </>}
      {error && <p role="alert" className="error-banner">{error}</p>}
    </>}
    <div className="account-actions">
      {showSubmit && <AccountButton type="submit" variant="primary" disabled={busy}>
        {busy ? 'Saving…' : invite ? 'Accept invitation' : 'Save new password'}
      </AccountButton>}
      {invite && user && <AccountButton disabled={busy} onClick={onSignOut}>Sign out to switch account</AccountButton>}
      <AccountButton disabled={busy} onClick={onBack}>{user ? 'Continue without this link' : 'Back to sign in'}</AccountButton>
    </div>
  </form></main>
}
