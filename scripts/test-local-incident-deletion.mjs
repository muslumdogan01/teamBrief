import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { accounts, localClient, localSettings, localTestPassword, sql, toolEnv, venueId } from './local-tools.mjs'
import { checked, createDecision } from '../src/backend.ts'
import { photoRequest, submitIncident } from '../src/incident-photo-backend.ts'

const png = new File([Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPQXFxDU8QwasGoBaMWjFowasGoBaMWDBULAJIuIEx43rN3AAAAAElFTkSuQmCC', 'base64',
)], 'test.png', { type: 'image/png' })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const reason = 'Synthetic deletion test'
const { url, anon, admin: adminKey } = localSettings()
const [owner, staff, manager, anonymous] = Array.from({ length: 4 }, () => localClient(url, anon))
const admin = localClient(url, adminKey)
const testId = randomUUID()
const email = `deletion-owner-${testId}@teambrief.test`
const password = randomUUID()
const ownerId = checked(await admin.auth.admin.createUser({ email, password, email_confirm: true })).user.id
const rpc = async (client, name, args) => checked(await client.rpc(name, args))
const scope = id => ({ p_venue: venueId, p_report: id })
const preview = id => rpc(owner, 'preview_teambrief_incident_deletion', scope(id))
const cleanupStatus = id => rpc(owner, 'pending_teambrief_incident_cleanup', scope(id))
const deleteArgs = summary => ({ ...scope(summary.id), p_label: summary.label, p_reason: reason, p_summary: summary })
const remove = summary => rpc(owner, 'delete_teambrief_incident', deleteArgs(summary))
const cleanup = (id, actor = owner) => actor.functions.invoke('incident-cleanup', { body: { venue: venueId, report: id } })
const bucket = client => client.storage.from('incident-photos')
const recordIds = []
// localSettings() has already verified the Docker socket and loopback API.
const storageFixtureSql = input => execFileSync('docker', [
  'exec', '-i', 'supabase_db_teambrief', 'psql', '-X', '-U', 'supabase_admin',
  '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-At',
], { env: toolEnv, input, stdio: ['pipe', 'pipe', 'pipe'] })
let managerId

async function submit(photo = false) {
  const id = randomUUID()
  const draft = { label: `Synthetic deletion ${id}`, occurredAt: '2020-01-02T12:00:00Z',
    incidentType: 'other', severity: 'low', appearance: 'Synthetic appearance', description: 'Synthetic private description' }
  await submitIncident(staff, venueId, draft, {
    reportId: id, ...(photo && { photo: { file: png, uploadId: randomUUID() } }),
  }, () => {})
  recordIds.push(id)
  return id
}

const ban = id => createDecision(manager, venueId, id, {
  kind: 'ban', explanation: 'Synthetic ban', severity: 'low', instruction: 'Synthetic instructions',
  reviewAt: new Date(Date.now() + 86400000).toISOString(),
})
const liftArgs = decision => ({
  p_venue_id: venueId, p_decision_id: decision, p_reason: 'Synthetic lift', p_service_note: 'Synthetic update',
})

async function race(id, whenManagerFirst, activeDecision) {
  const old = await preview(id)
  const session = spawn('docker', ['exec', '-i', 'supabase_db_teambrief', 'psql',
    '-X', '-U', 'postgres', '-d', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1'], { env: toolEnv })
  const finished = new Promise(resolve => session.once('close', resolve))
  let output = ''
  session.stdout.on('data', chunk => { output += chunk })
  session.stderr.resume()
  const competingDecision = {
    p_venue_id: venueId, p_report_id: id, p_kind: 'no-ban', p_explanation: 'Synthetic decision',
  }
  const managerSql = activeDecision
    ? `select public.lift_service_ban('${venueId}', '${activeDecision}', 'Synthetic lift', 'Synthetic update');`
    : `select public.create_decision('${venueId}', '${id}', 'no-ban', 'Synthetic decision');`
  const ownerSql = `select public.delete_teambrief_incident('${venueId}', '${id}', '${old.label}', '${reason}', '${JSON.stringify(old)}'::jsonb);`
  session.stdin.write(`
    begin;
    set local role authenticated;
    select set_config('request.jwt.claim.sub', '${whenManagerFirst ? managerId : ownerId}', true);
    ${whenManagerFirst ? managerSql : ownerSql}
    select 'locked ' || pg_backend_pid();
  `)
  let competing
  try {
    for (let i = 0; i < 80 && !output.includes('locked '); i++) await wait(25)
    const pid = output.match(/locked (\d+)/)?.[1]
    assert.ok(pid, 'fixture transaction acquired the report or decision lock')
    const request = whenManagerFirst ? owner.rpc('delete_teambrief_incident', deleteArgs(old)) :
      activeDecision ? manager.rpc('lift_service_ban', liftArgs(activeDecision)) : manager.rpc('create_decision', competingDecision)
    competing = Promise.resolve(request)
    let blocked = false
    for (let i = 0; i < 40 && !blocked; i++) {
      blocked = sql(`select exists (select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))); `).trim() === 't'
      if (!blocked) await wait(25)
    }
    assert.ok(blocked, 'competing request waits for the report or decision transaction')
    session.stdin.end('commit;\n')
    assert.equal(await finished, 0)
    const result = await competing
    assert.ok(result.error)
    if (whenManagerFirst) {
      assert.match(result.error.message, /linked data changed/)
      assert.equal((await preview(id)).status, activeDecision ? 'Ban lifted' : 'No ban')
    } else {
      assert.equal(sql(`select count(*) from public.decisions where report_id = '${id}';`).trim(), '0')
      if (activeDecision) assert.equal(sql(`select count(*) from public.venue_updates where decision_id = '${activeDecision}';`).trim(), '0')
    }
  } finally {
    if (!session.stdin.writableEnded) session.stdin.end('rollback;\n')
    await finished
    await competing
  }
}

try {
  sql(`insert into teambrief_private.app_owners values ('${ownerId}');`)
  checked(await owner.auth.signInWithPassword({ email, password }))
  const fixturePassword = localTestPassword()
  checked(await staff.auth.signInWithPassword({ email: accounts[0].email, password: fixturePassword }))
  managerId = checked(await manager.auth.signInWithPassword({ email: accounts[2].email, password: fixturePassword })).user.id

  const target = await submit(true)
  const unrelated = await submit(true)
  const path = id => sql(`select object_path from public.incident_photos where report_id = '${id}';`).trim()
  const original = path(target)
  const keep = path(unrelated)
  const reserve = async () => {
    const row = checked(await staff.rpc('prepare_incident_edit_photo', {
      ...photoRequest(venueId, target, randomUUID()), p_revision: 0,
    }).single())
    checked(await bucket(staff).upload(row.object_path, png))
    return row.object_path
  }
  const staged = await reserve()
  const replacement = await reserve()
  assert.equal(await rpc(staff, 'edit_incident_report', {
    p_venue_id: venueId, p_report_id: target, p_revision: 0, p_operation_id: randomUUID(),
    p_label: `Synthetic deletion ${target}`, p_occurred_at: '2020-01-02T12:00:00Z', p_incident_type: 'other',
    p_severity: 'low', p_appearance: 'Synthetic appearance', p_description: 'Synthetic edited description',
    p_photo_action: 'replace', p_photo_path: replacement,
  }), original)
  const decision = await ban(target)
  const activePreview = await preview(target)
  assert.equal(activePreview.status, 'Active ban')
  await rpc(manager, 'lift_service_ban', liftArgs(decision))
  const update = sql(`select id from public.venue_updates where decision_id = '${decision}';`).trim()
  await rpc(staff, 'mark_venue_update_read', { p_venue_id: venueId, p_update_id: update })
  const summary = await preview(target)
  assert.deepEqual([summary.status, summary.decisions, summary.decision_history, summary.updates,
    summary.reads, summary.report_history, summary.photos], ['Ban lifted', 1, 2, 1, 1, 1, 3])
  assert.deepEqual(Object.keys(summary).sort(), [
    'decision_history', 'decisions', 'id', 'label', 'occurred_at', 'photos', 'reads', 'report_history', 'revision', 'status', 'updates',
  ].sort())
  assert.deepEqual(checked(await owner.from('incident_reports').select('id').eq('id', target)), [])
  assert.deepEqual(checked(await owner.from('incident_photos').select('report_id').eq('report_id', target)), [])
  assert.ok((await bucket(owner).download(replacement)).error)
  assert.deepEqual(await rpc(owner, 'search_teambrief_incident_deletions', { p_venue: randomUUID(), p_query: target }), [])
  assert.equal((await rpc(owner, 'search_teambrief_incident_deletions', { p_venue: venueId, p_query: target }))[0].id, target)
  for (const actor of [manager, staff, anonymous]) {
    assert.ok((await actor.rpc('search_teambrief_incident_deletions', { p_venue: venueId, p_query: target })).error)
    assert.ok((await actor.rpc('preview_teambrief_incident_deletion', scope(target))).error)
    assert.ok((await actor.rpc('delete_teambrief_incident', deleteArgs(summary))).error)
    assert.ok((await actor.rpc('pending_teambrief_incident_cleanup', scope(target))).error)
  }
  assert.ok((await owner.rpc('teambrief_incident_cleanup_files', { p_report: target })).error)
  assert.throws(() => sql(`delete from public.incident_reports where id = '${target}';`))
  await assert.rejects(remove(activePreview), /linked data changed/)
  await assert.rejects(rpc(owner, 'delete_teambrief_incident', { ...deleteArgs(summary), p_label: 'wrong' }), /person label/)
  await assert.rejects(rpc(owner, 'delete_teambrief_incident', { ...deleteArgs(summary), p_reason: '   ' }), /Enter a reason/)

  await remove(summary)
  await remove(summary)
  assert.equal((await cleanupStatus(target))[0].pending, true)
  assert.ok((await cleanup(target, manager)).error)
  assert.ok((await cleanup(target, anonymous)).error)
  assert.equal(sql(`
    select jsonb_build_array(
      (select count(*) from public.incident_reports where id = '${target}'),
      (select count(*) from public.decisions where id = '${decision}'),
      (select count(*) from public.decision_history where decision_id = '${decision}'),
      (select count(*) from public.venue_updates where id = '${update}'),
      (select count(*) from public.venue_update_reads where update_id = '${update}'),
      (select count(*) from public.incident_photos where report_id = '${target}'),
      (select count(*) from teambrief_private.incident_report_changes where report_id = '${target}'),
      (select count(*) from teambrief_private.incident_photo_uploads where report_id = '${target}'),
      (select count(*) from teambrief_private.incident_deletions
        where report_id = '${target}' and actor_id = '${ownerId}' and reason = '${reason}'),
      (select count(*) from teambrief_private.incident_deletion_guard)
    );`).trim(), '[0, 0, 0, 0, 0, 0, 0, 0, 1, 0]')
  assert.ok((await staff.rpc('prepare_incident_photo', photoRequest(venueId, target, randomUUID()))).error)

  // Fail one exact local test object at the Storage metadata delete boundary.
  // This drives a real non-success response through the local Storage API.
  const fault = `incident_cleanup_test_${testId.replaceAll('-', '')}`
  storageFixtureSql(`
    begin;
    create function storage.${fault}() returns trigger language plpgsql as $$
    begin
      if old.bucket_id = 'incident-photos' and old.name = '${replacement}' then
        raise exception 'Synthetic Storage failure';
      end if;
      return old;
    end;
    $$;
    create trigger ${fault} before delete on storage.objects for each row execute function storage.${fault}();
    commit;
  `)
  try {
    assert.deepEqual(checked(await cleanup(target)), { pending: true })
    assert.equal((await cleanupStatus(target))[0].pending, true)
    assert.equal((await bucket(admin).info(replacement)).error, null)
  } finally {
    storageFixtureSql(`drop trigger ${fault} on storage.objects; drop function storage.${fault}();`)
  }
  assert.deepEqual(checked(await cleanup(target)), { pending: false })
  assert.deepEqual(checked(await cleanup(target)), { pending: false })
  assert.equal((await cleanupStatus(target))[0].pending, false)
  for (const file of [original, replacement, staged]) assert.ok((await bucket(admin).info(file)).error)
  assert.equal((await bucket(staff).download(keep)).error, null)
  assert.equal((await preview(unrelated)).status, 'Pending review')
  await race(await submit(), true)
  await race(await submit(), false)
  for (const managerFirst of [true, false]) {
    const id = await submit()
    await race(id, managerFirst, await ban(id))
  }
  console.log('Owner authorization, dependency cleanup, real Storage failure and retry, and concurrent decisions passed.')
} finally {
  try {
    for (const id of recordIds) {
      const result = await owner.rpc('preview_teambrief_incident_deletion', scope(id))
      if (!result.error) await remove(result.data)
      if ((await cleanupStatus(id))[0]?.pending) assert.deepEqual(checked(await cleanup(id)), { pending: false })
    }
  } finally {
    sql(`delete from teambrief_private.app_owners where user_id = '${ownerId}';`)
  }
}
