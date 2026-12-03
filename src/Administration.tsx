import AccountButton from './AccountButton.tsx'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { accountError, inviteRequest } from './account-flow.ts'
import { checked } from './backend.ts'
import IncidentDeletion from './IncidentDeletion.tsx'

type Role = 'staff' | 'manager'
type Pub = { id: string; name: string }
type Member = { id: string; name: string; email: string; role: Role; active: boolean; owner: boolean }
type Invitation = { id: string; email: string; role: Role; expires: string }
type Audit = { id: number; action: string; actor_email: string; occurred_at: string; details: Record<string, string | boolean> }
type AdministrationData = { venues: Pub[]; members: Member[]; invites: Invitation[]; audit: Audit[] }
const roleName = (role: Role) => role === 'manager' ? 'Manager' : 'Staff'
const date = (value: string) => new Date(value).toLocaleString('en-IE')
const existingMembershipError = 'Access already exists. Ask the Owner to manage this membership.'
const auditActions: Record<string, string> = { pub_created: 'Created pub', membership_changed: 'Changed membership',
  invite_sent: 'Requested invitation delivery', invite_resent: 'Requested invitation resend',
  invite_cancelled: 'Cancelled invitation', invite_accepted: 'Accepted invitation' }

export default function Administration({ client, owner, venue: initialVenue, onBack, onSignOut }: {
  client: SupabaseClient; owner: boolean; venue: string; onBack?: () => void; onSignOut: () => void
}) {
  const [venue, setVenue] = useState(initialVenue)
  const [data, setData] = useState<AdministrationData | null>(null)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Role>('staff')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [version, refresh] = useState(0)
  const [loadedAt, setLoadedAt] = useState(() => Date.now())
  const pending = useRef(false)
  const pubName = data?.venues.find(pub => pub.id === venue)?.name

  useEffect(() => {
    let alive = true
    async function load() {
      setLoading(true)
      try {
        const result = checked(await client.rpc('teambrief_administration', { p_venue: venue || null })) as AdministrationData
        if (alive) {
          setData(result); setLoadedAt(Date.now())
          if (owner && !venue && result.venues.length) setVenue(result.venues[0].id)
        }
      } catch (failure) { if (alive) { setData(null); setError(accountError(failure)) } }
      finally { if (alive) setLoading(false) }
    }
    void load()
    return () => { alive = false }
  }, [client, owner, venue, version])

  async function mutate(action: () => Promise<unknown>, success: string) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError(''); setNotice('')
    try { await action(); setNotice(success) }
    catch (failure) {
      const message = accountError(failure)
      setError(owner && pubName && message === existingMembershipError
        ? `This email already has a membership at ${pubName}. In Pub members, use Enable access if it is disabled or change the role if needed. To invite this account to a different pub, select that pub under Manage pub.`
        : message)
    }
    finally { pending.current = false; setBusy(false); refresh(value => value + 1) }
  }
  function createPub(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void mutate(async () => {
      const id = checked(await client.rpc('create_teambrief_venue', { p_name: name }))
      setVenue(id); setName('')
    }, 'Pub created.')
  }
  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void mutate(async () => {
      await inviteRequest(client, { action: 'send', venue, email, role })
      setEmail('')
    }, 'Invitation sent.')
  }
  function changeAccess(member: Member, nextRole: Role, active: boolean) {
    void mutate(async () => checked(await client.rpc('set_teambrief_membership', {
      p_venue: venue, p_user: member.id, p_role: nextRole, p_active: active,
    })), 'Membership updated.')
  }

  return <div className="administration">
    <header className="topbar"><strong>TeamBrief</strong><div className="account-actions">
      {onBack && <AccountButton type="button" onClick={onBack}>Back to workspace</AccountButton>}
      <AccountButton type="button" onClick={onSignOut}>Sign out</AccountButton>
    </div></header>
    <main className="administration-content">
      <h1>{owner ? 'Administration' : 'Staff access'}</h1>
      {notice && <p className="success-banner" role="status">{notice}</p>}
      {error && <p className="error-banner" role="alert">{error}</p>}
      {owner && <form className="panel account-card account-form" onSubmit={createPub}>
        <h2>Create a pub</h2>
        <label className="account-field">Pub name<input required maxLength={200} value={name} onChange={event => setName(event.target.value)} /></label>
        <div className="account-actions"><AccountButton type="submit" variant="primary" disabled={busy}>Create pub</AccountButton></div>
      </form>}
      {owner && data && data.venues.length > 0 && <label className="panel account-card account-field">Manage pub
        <select disabled={busy} value={venue} onChange={event => {
          setLoading(true); setVenue(event.target.value); setNotice(''); setError('')
        }}>{data.venues.map(pub => <option key={pub.id} value={pub.id}>{pub.name}</option>)}</select>
      </label>}
      {loading && <p role="status">Loading pub access…</p>}
      {data && !loading && venue && <>
        {!owner && <h2>{pubName}</h2>}
        <form className="panel account-card account-form" onSubmit={invite}>
          <h2>{owner && pubName ? `Invite a member to ${pubName}` : 'Invite a pub member'}</h2>
          <label className="account-field">Email<input type="email" autoComplete="off" required maxLength={254}
            value={email} onChange={event => setEmail(event.target.value)} /></label>
          {owner && <label className="account-field">Membership role<select value={role}
            onChange={event => setRole(event.target.value === 'manager' ? 'manager' : 'staff')}>
            <option value="staff">Staff</option><option value="manager">Manager</option>
          </select></label>}
          <div className="account-actions"><AccountButton type="submit" variant="primary" disabled={busy}>Send invitation</AccountButton></div>
        </form>
        <section className="panel account-card account-form">
          <h2>Pub members</h2>
          {data.members.length === 0 && <p>No members yet.</p>}
          <ul className="administration-list">{data.members.map(member => <li key={member.id}>
            <div><strong>{member.name}</strong><div>{member.email}</div>
              <p>{roleName(member.role)}{member.owner ? ' · Owner' : ''} · {member.active ? 'Active' : 'Disabled'}</p></div>
            {(owner || (member.role === 'staff' && member.active && !member.owner)) && <div className="account-actions">
              {owner && <AccountButton disabled={busy} onClick={() => changeAccess(member, member.role === 'manager' ? 'staff' : 'manager', member.active)}>
                Change to {member.role === 'manager' ? 'Staff' : 'Manager'}
              </AccountButton>}
              <AccountButton variant={member.active ? 'danger' : 'secondary'} disabled={busy} onClick={() => changeAccess(member, member.role, !member.active)}>
                {member.active ? 'Disable access' : 'Enable access'}
              </AccountButton>
            </div>}
          </li>)}</ul>
        </section>
        <section className="panel account-card account-form">
          <h2>Pending invitations</h2>
          {data.invites.length === 0 && <p>No pending invitations.</p>}
          <ul className="administration-list">{data.invites.map(item => <li key={item.id}>
            <div><strong>{item.email}</strong><p>{roleName(item.role)} · {Date.parse(item.expires) <= loadedAt ? 'Expired' : 'Expires'} {date(item.expires)}</p></div>
            <div className="account-actions">
              <AccountButton disabled={busy} onClick={() => void mutate(() => inviteRequest(client, { action: 'resend', venue, invite: item.id }), 'Invitation resent.')}>Resend</AccountButton>
              <AccountButton variant="danger" disabled={busy} onClick={() => void mutate(async () => checked(await client.rpc('teambrief_invite_action',
                { p_venue: venue, p_action: 'cancel', p_invite: item.id })), 'Invitation cancelled.')}>Cancel invitation</AccountButton>
            </div>
          </li>)}</ul>
        </section>
        {owner && <IncidentDeletion key={venue} client={client} venue={venue} />}
        {owner && <section className="panel account-card account-form">
          <h2>Administration history</h2>
          {data.audit.length === 0 && <p>No administration events yet.</p>}
          <ol className="administration-list">{data.audit.map(event => <li key={event.id}><div>
            <strong>{auditActions[event.action] ?? event.action}</strong>
            <p>{event.actor_email} · {date(event.occurred_at)}</p>
            <span>{event.details.email || event.details.name || (event.details.user_id &&
              (data.members.find(member => member.id === event.details.user_id)?.email ?? event.details.user_id))}
              {event.details.role && ` · ${roleName(event.details.role as Role)}`}
              {typeof event.details.active === 'boolean' && (event.details.active ? ' · Enabled' : ' · Disabled')}</span>
          </div></li>)}</ol>
        </section>}
      </>}
    </main>
  </div>
}
