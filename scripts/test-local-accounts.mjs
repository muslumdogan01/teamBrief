import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { localClient, localSettings, localTestPassword, sql, venueId } from './local-tools.mjs'
import { checked, createIncident } from '../src/backend.ts'

const app = 'http://127.0.0.1:5173'
const mailpit = 'http://127.0.0.1:54324'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const bootstrapEmail = 'owner-fixture@teambrief.test'
const fixture = randomUUID().slice(0, 8)
const email = label => `${label}-${fixture}@teambrief.test`
const password = randomUUID()
const newPassword = randomUUID()

async function latestMail(recipient, subject, skip = '') {
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${recipient}`)}`)
    assert.equal(result.status, 200)
    const summary = (await result.json()).messages.find(message => message.ID !== skip && message.Subject.toLowerCase() === subject.toLowerCase())
    if (summary) {
      const detail = await (await fetch(`${mailpit}/api/v1/message/${summary.ID}`)).json()
      return { id: summary.ID, text: detail.Text, html: detail.HTML }
    }
    await wait(200)
  }
  assert.fail(`No captured "${subject}" email for ${recipient}`)
}

function invitation(mail) {
  const link = new URL(mail.text.match(/http[^\s]+/)[0])
  assert.equal(link.origin, app)
  assert.equal(link.searchParams.get('account'), 'invite')
  const params = new URLSearchParams(link.hash.slice(1))
  return { token: params.get('invitation'), proof: params.get('proof'), kind: params.get('kind') }
}

async function main() {
  const { url, anon, admin: adminKey } = localSettings()
  const [owner, manager, staff, existing, anonymous] = Array.from({ length: 5 }, () => localClient(url, anon))
  const admin = localClient(url, adminKey)
  if (sql('select count(*) from teambrief_private.app_owners;').trim() === '0') {
    const fixtureOwner = checked(await admin.auth.admin.createUser({
      email: bootstrapEmail, password: localTestPassword(), email_confirm: true,
    })).user.id
    sql(`select teambrief_private.bootstrap_owner('${fixtureOwner}'::uuid);`)
  }
  const ownerEmail = email('owner')
  const ownerId = checked(await admin.auth.admin.createUser({
    email: ownerEmail, password, email_confirm: true,
  })).user.id
  const existingEmail = email('existing')
  checked(await admin.auth.admin.createUser({ email: existingEmail, password, email_confirm: true }))
  await login(existing, existingEmail, password)

  async function login(client, who, pass) {
    return checked(await client.auth.signInWithPassword({ email: who, password: pass })).user.id
  }
  const rpc = async (client, name, args) => checked(await client.rpc(name, args))
  const list = (client, venue) => rpc(client, 'teambrief_administration', { p_venue: venue })
  const create = name => rpc(owner, 'create_teambrief_venue', { p_name: `Fictional account test ${fixture} ${name}` })
  const accept = (client, token, name) => rpc(client, 'accept_teambrief_invite', { p_token: token, p_name: name ?? null })
  const access = (client, venue, user, role, active) => rpc(client, 'set_teambrief_membership', {
    p_venue: venue, p_user: user, p_role: role, p_active: active,
  })
  const send = async (client, body) => {
    const { data, error } = await client.functions.invoke('account-invites', { body })
    if (error) throw new Error((await error.context?.json().catch(() => null))?.error ?? error.message)
    return data.id
  }
  const sendNew = (client, venue, address, role) => send(client, { action: 'send', venue, email: address, role })
  const cancel = (client, venue, id) => rpc(client, 'teambrief_invite_action', {
    p_venue: venue, p_action: 'cancel', p_invite: id,
  })
  const readInvite = async address => invitation(await latestMail(address, 'Your TeamBrief invitation'))
  const permitsSetup = (client, token) => rpc(client, 'teambrief_invite_needs_setup', { p_token: token })

  async function activate(client, link, name) {
    assert.ok(link.proof)
    const session = checked(await client.auth.verifyOtp({ token_hash: link.proof, type: link.kind }))
    assert.ok(session.user.email_confirmed_at)
    assert.equal(await permitsSetup(client, link.token), true, 'generated invitation password must be replaced')
    await assert.rejects(accept(client, link.token), /set a password/i)
    await send(client, { action: 'set-password', token: link.token, password, name })
    const profile = checked(await client.from('profiles').select('display_name').eq('id', session.user.id).single())
    assert.equal(profile.display_name, name)
    const pub = await accept(client, link.token)
    assert.equal(await accept(client, link.token), pub)
    await client.auth.signOut({ scope: 'local' })
    await login(client, session.user.email, password)
    return session.user.id
  }

  try {
    // Give this run a disposable Owner grant. Never bypass the real invitation limit.
    sql(`insert into teambrief_private.app_owners (user_id) values ('${ownerId}');`)
    await login(owner, ownerEmail, password)
    const directSignup = await anonymous.auth.signUp({ email: email('signup'), password })
    assert.ok(directSignup.error)
    assert.equal(await rpc(owner, 'is_teambrief_owner'), true)
    assert.equal(await rpc(existing, 'is_teambrief_owner'), false)
    await assert.rejects(rpc(existing, 'create_teambrief_venue', { p_name: 'Unauthorized' }), /owner/i)
    await assert.rejects(list(existing, venueId), /access denied/i)
    await assert.rejects(rpc(existing, 'bootstrap_owner', { p_user: ownerId }))
    const first = await create('A')
    const second = await create('B')

    const managerEmail = email('manager')
    await sendNew(owner, first, managerEmail, 'manager')
    await assert.rejects(sendNew(owner, first, managerEmail, 'manager'), /already exists/i)
    const initialManagerMail = await latestMail(managerEmail, 'Your TeamBrief invitation')
    const managerLink = invitation(initialManagerMail)
    await assert.rejects(accept(existing, managerLink.token), /unavailable/i)
    await assert.rejects(send(existing, { action: 'set-password', token: managerLink.token, password: newPassword, name: 'Unrelated account' }), /unavailable/i)
    await assert.rejects(rpc(existing, 'complete_teambrief_invite_password', { p_token: managerLink.token, p_user: ownerId, p_name: 'Unauthorized change' }))
    const managerId = await activate(manager, managerLink, 'Fictional Manager')
    await assert.rejects(sendNew(owner, first, managerEmail, 'manager'), /access already exists/i)
    assert.equal((await list(manager, first)).venues.length, 1)
    await assert.rejects(list(manager, second), /access denied/i)
    await assert.rejects(sendNew(manager, second, email('foreign'), 'staff'), /access denied/i)
    await assert.rejects(sendNew(manager, first, email('escalate'), 'manager'), /only owners/i)
    await assert.rejects(access(manager, first, managerId, 'staff', false), /only disable staff/i)
    await assert.rejects(sendNew(manager, first, ownerEmail, 'staff'), /only owners/i)

    const staffEmail = email('staff')
    await sendNew(manager, first, staffEmail, 'staff')
    const firstStaffMail = await latestMail(staffEmail, 'Your TeamBrief invitation')
    const firstStaffLink = invitation(firstStaffMail)
    sql(`update teambrief_private.venue_invites set sent_at=now()-interval '2 minutes' where token='${firstStaffLink.token}';`)
    const staffInvite = (await list(manager, first)).invites.find(item => item.email === staffEmail)
    await send(manager, { action: 'resend', venue: first, invite: staffInvite.id })
    const staffLink = invitation(await latestMail(staffEmail, 'Your TeamBrief invitation', firstStaffMail.id))
    assert.equal(staffLink.kind, 'magiclink')
    assert.equal(await rpc(anonymous, 'teambrief_invite_available', { p_token: firstStaffLink.token }), false)
    const staffId = await activate(staff, staffLink, 'Fictional Staff')
    await assert.rejects(list(staff, first), /access denied/i)
    await assert.rejects(access(staff, first, staffId, 'manager', true), /access denied/i)
    assert.ok((await staff.from('venue_memberships').update({ role: 'manager' }).eq('user_id', staffId)).error)

    const report = await createIncident(staff, first, { label: 'Fictional account permissions report',
      occurredAt: '2020-01-01T12:00:00Z', incidentType: 'other', severity: 'low', appearance: 'Fictional hat',
      description: 'Synthetic local test report.' })
    const reports = async client => checked(await client.from('incident_reports').select('id').eq('venue_id', first))
    assert.ok(report)
    assert.equal((await reports(staff)).length, 1)
    assert.equal((await reports(manager)).length, 1)
    assert.deepEqual(await reports(owner), [])
    assert.deepEqual(await reports(existing), [])
    await access(manager, first, staffId, 'staff', false)
    assert.deepEqual(await reports(staff), [])
    await assert.rejects(accept(staff, staffLink.token), /expired|used/i)
    await assert.rejects(sendNew(manager, first, staffEmail, 'staff'), /access already exists/i)
    await access(owner, first, staffId, 'manager', true)
    assert.equal((await list(staff, first)).members.find(member => member.id === staffId).role, 'manager')
    await access(owner, first, staffId, 'staff', true)
    await assert.rejects(list(staff, first), /access denied/i)
    await access(owner, first, staffId, 'staff', false)
    console.log('PASS: Owner is separate from report access; pub isolation, Manager/Staff restrictions, verified new accounts, role change and disabled access.')

    const ownerInviteId = await sendNew(owner, second, ownerEmail, 'staff')
    const current = async () => sql(`select token from teambrief_private.venue_invites where id='${ownerInviteId}';`).trim()
    const ownerLink = await readInvite(ownerEmail)
    assert.equal(ownerLink.token, await current())
    await accept(owner, ownerLink.token)
    const managerReport = await createIncident(manager, first, { label: 'Fictional former pub report',
      occurredAt: '2020-01-01T12:00:00Z', incidentType: 'other', severity: 'low', appearance: 'Fictional coat',
      description: 'Synthetic report retained after access is disabled.' })
    await access(owner, first, managerId, 'manager', false)
    await assert.rejects(list(manager, first), /access denied/i)
    assert.deepEqual(await reports(manager), [])
    await assert.rejects(sendNew(owner, first, managerEmail, 'manager'), /access already exists/i)
    await sendNew(owner, second, managerEmail, 'manager')
    const moveMail = await latestMail(managerEmail, 'Your TeamBrief invitation', initialManagerMail.id)
    const moveLink = invitation(moveMail)
    assert.equal(moveLink.proof, null)
    checked(await manager.auth.signOut({ scope: 'local' }))
    assert.equal(await login(manager, managerEmail, password), managerId)
    assert.equal(await permitsSetup(manager, moveLink.token), false)
    assert.equal(await accept(manager, moveLink.token), second)
    assert.equal((await list(owner, first)).members.find(member => member.id === managerId).active, false)
    const newMembership = (await list(manager, second)).members.find(member => member.id === managerId)
    assert.equal(newMembership.role, 'manager')
    assert.equal(newMembership.active, true)
    await assert.rejects(list(manager, first), /access denied/i)
    assert.deepEqual(await reports(manager), [])
    assert.equal(sql(`select count(*) from public.incident_reports
      where id='${managerReport}' and venue_id='${first}' and reported_by='${managerId}';`).trim(), '1')
    console.log('PASS: disabled Manager can accept a different pub invitation with the same account and retained report history.')
    await assert.rejects(access(manager, second, ownerId, 'staff', false), /only disable staff/i)

    const pendingId = await sendNew(owner, second, existingEmail, 'staff')
    const initialMail = await latestMail(existingEmail, 'Your TeamBrief invitation')
    const expired = invitation(initialMail)
    assert.equal(expired.proof, null)
    await assert.rejects(send(owner, { action: 'resend', venue: second, invite: pendingId }), /limit/i)
    sql(`update teambrief_private.venue_invites set expires_at=now()-interval '1 second',
      sent_at=now()-interval '2 minutes' where id='${pendingId}';`)
    await assert.rejects(accept(existing, expired.token), /expired/i)
    assert.equal(await rpc(anonymous, 'teambrief_invite_available', { p_token: expired.token }), false)
    await send(owner, { action: 'resend', venue: second, invite: pendingId })
    const resentMail = await latestMail(existingEmail, 'Your TeamBrief invitation', initialMail.id)
    const resent = invitation(resentMail)
    assert.notEqual(resent.token, expired.token)
    await assert.rejects(accept(existing, expired.token), /unavailable/i)
    await cancel(owner, second, pendingId)
    await assert.rejects(accept(existing, resent.token), /unavailable/i)
    assert.equal(await rpc(anonymous, 'teambrief_invite_available', { p_token: resent.token }), false)

    sql(`update teambrief_private.venue_invites set sent_at=now()-interval '2 minutes' where id='${pendingId}';`)
    await sendNew(owner, second, existingEmail, 'staff')
    const activeMail = await latestMail(existingEmail, 'Your TeamBrief invitation', resentMail.id)
    const active = invitation(activeMail)
    assert.equal(await permitsSetup(existing, active.token), false)
    assert.equal(await accept(existing, active.token), second)
    assert.equal(await accept(existing, active.token), second)
    const audit = (await list(owner, second)).audit
    assert.ok(audit.some(event => event.action === 'invite_cancelled' && event.actor_id === ownerId && event.occurred_at))
    assert.ok(audit.some(event => event.action === 'invite_accepted' && event.details.invite_id))
    console.log('PASS: existing-account acceptance, duplicate prevention, per-recipient cooldown, resend rotation, expiry, cancellation and audit.')

    await staff.auth.signOut({ scope: 'local' })
    checked(await staff.auth.resetPasswordForEmail(staffEmail, { redirectTo: `${app}/?account=recovery` }))
    const recoveryMail = await latestMail(staffEmail, 'Reset Your Password')
    const href = (recoveryMail.html.match(/href="([^"]+)"/) ?? [])[1]?.replaceAll('&amp;', '&')
    assert.ok(href)
    const recoveryLink = new URL(href)
    assert.equal(recoveryLink.origin, url)
    const response = await fetch(recoveryLink, { redirect: 'manual' })
    const redirected = new URL(response.headers.get('location'))
    assert.equal(redirected.origin, app)
    assert.equal(redirected.searchParams.get('account'), 'recovery')
    const session = new URLSearchParams(redirected.hash.slice(1))
    assert.equal(session.get('type'), 'recovery')
    checked(await staff.auth.setSession({ access_token: session.get('access_token'), refresh_token: session.get('refresh_token') }))
    checked(await staff.auth.updateUser({ password: newPassword }))
    await staff.auth.signOut({ scope: 'local' })
    assert.ok((await staff.auth.signInWithPassword({ email: staffEmail, password })).error)
    await login(staff, staffEmail, newPassword)
    const reused = new URL((await fetch(recoveryLink, { redirect: 'manual' })).headers.get('location'))
    assert.ok(new URLSearchParams(reused.hash.slice(1)).get('error'))
    assert.deepEqual(await reports(staff), [])
    console.log('PASS: Mailpit recovery email, allowed redirect, single-use recovery, new password and continued pub revocation.')
  } finally {
    sql(`delete from teambrief_private.app_owners where user_id='${ownerId}';`)
    await Promise.all([owner, manager, staff, existing].map(client => client.auth.signOut({ scope: 'local' })))
  }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1 })
