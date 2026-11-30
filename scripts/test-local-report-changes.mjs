import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { accounts, localClient, localSettings, localTestPassword, sql, toolEnv, venueId } from './local-tools.mjs'
import { checked, createDecision, loadTeamTotals } from '../src/backend.ts'
import { discardIncidentPhoto, photoRequest, submitIncident } from '../src/incident-photo-backend.ts'
import { editDraft, editIncident } from '../src/incident-report-changes.ts'
import { photoBucket } from '../src/incident-photo-files.ts'

const png = new File([Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGPQXFxDU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAJIuIEx43rN3AAAAAElFTkSuQmCC', 'base64',
)], 'test.png', { type: 'image/png' })
const noProgress = () => {}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const noBan = { kind: 'no-ban', explanation: 'Fictional review for a concurrency test.' }
const ref = (id, revision = 0) => ({ p_venue_id: venueId, p_report_id: id, p_revision: revision })
const withdrawal = (id, revision = 0) => ({
  ...ref(id, revision), p_operation_id: randomUUID(), p_reason: 'Fictional duplicate report.',
})
const edit = (id, revision = 0, values = {}) => ({
  ...ref(id, revision), p_operation_id: randomUUID(), p_label: 'Fictional edited report',
  p_occurred_at: '2020-01-02T13:00:00.000Z', p_incident_type: 'causing_disturbance',
  p_severity: 'medium', p_appearance: 'Imaginary green hat', p_description: 'Corrected fictional account.',
  p_photo_action: 'keep', p_photo_path: null, ...values,
})

async function main() {
  const { url, anon } = localSettings()
  const [owner, otherStaff, manager, anonymous] = Array.from({ length: 4 }, () => localClient(url, anon))
  const password = localTestPassword()
  const sessions = await Promise.all([owner, otherStaff, manager].map(async (client, index) =>
    checked(await client.auth.signInWithPassword({ email: accounts[index].email, password }))))
  const [ownerId, , managerId] = sessions.map(session => session.user.id)
  const storage = client => client.storage.from(photoBucket)

  async function submit(photo) {
    const reportId = randomUUID()
    const attempt = { reportId, ...(photo && { photo: { file: photo, uploadId: randomUUID() } }) }
    await submitIncident(owner, venueId, {
      label: `Fictional report change ${reportId.slice(0, 8)}`, occurredAt: '2020-01-02T12:00:43.000Z',
      incidentType: 'other', severity: 'low', appearance: 'Imaginary red hat', description: 'Synthetic local test report.',
    }, attempt, noProgress)
    return reportId
  }
  async function readReport(id, actor = owner) {
    const row = checked(await actor.from('incident_reports')
      .select('*, photo:incident_photos(object_path)').eq('id', id).single())
    return { ...row, photo: Array.isArray(row.photo) ? row.photo[0] ?? null : row.photo }
  }
  async function available(path) {
    assert.equal((await storage(owner).download(path)).error, null)
    assert.equal((await storage(manager).info(path)).error, null)
    assert.ok((await storage(otherStaff).download(path)).error)
    assert.ok((await storage(anonymous).download(path)).error)
  }
  async function gone(path) {
    assert.ok((await storage(owner).download(path)).error)
    for (let i = 0; i < 20; i++) {
      if (sql(`select count(*) from storage.objects where name = '${path}';`).trim() === '0') return
      await wait(25)
    }
    assert.fail('Retired test bytes were not removed')
  }

  async function verifyDecisionLock(reportId) {
    const session = spawn('docker', ['exec', '-i', 'supabase_db_teambrief', 'psql',
      '-X', '-U', 'postgres', '-d', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1'], { env: toolEnv })
    const finished = new Promise(resolve => session.once('close', resolve))
    let output = ''
    session.stdout.on('data', chunk => { output += chunk })
    session.stdin.write(`
      begin;
      set local role authenticated;
      select set_config('request.jwt.claim.sub', '${managerId}', true);
      select public.create_decision('${venueId}', '${reportId}', 'no-ban', 'Fictional decision holding the report lock.');
      select 'decision locked ' || pg_backend_pid();
    `)
    let edits
    try {
      for (let i = 0; i < 80 && !output.includes('decision locked '); i++) await wait(25)
      const lockerPid = output.match(/decision locked (\d+)/)?.[1]
      assert.ok(lockerPid, 'manager must hold the uncommitted decision lock')
      edits = Promise.all([
        owner.rpc('edit_incident_report', edit(reportId)),
        owner.rpc('withdraw_incident_report', withdrawal(reportId)),
      ])
      let blocked = false
      for (let i = 0; i < 40 && !blocked; i++) {
        blocked = sql(`select exists (select 1 from pg_stat_activity where ${lockerPid} = any(pg_blocking_pids(pid))); `).trim() === 't'
        if (!blocked) await wait(25)
      }
      assert.ok(blocked, 'the author write must wait on the manager transaction')
      session.stdin.end('commit;\n')
      assert.equal(await finished, 0)
      for (const result of await edits) {
        assert.equal(result.error?.code, '55000')
        assert.match(result.error.message, /reviewed or withdrawn/)
      }
    } finally {
      if (!session.stdin.writableEnded) session.stdin.end('rollback;\n')
      await finished
      if (edits) await edits
    }
  }

  try {
    const id = await submit(png)
    const original = await readReport(id)
    const old = original.photo.object_path
    await available(old)
    for (const actor of [otherStaff, manager, anonymous]) {
      assert.ok((await actor.rpc('edit_incident_report', edit(id))).error)
      assert.ok((await actor.rpc('withdraw_incident_report', withdrawal(id))).error)
      assert.ok((await actor.rpc('prepare_incident_edit_photo', { ...ref(id), p_upload_id: randomUUID() })).error)
    }
    assert.ok((await owner.from('incident_reports').update({ label: 'Direct write' }).eq('id', id)).error)
    assert.ok((await owner.from('incident_reports').delete().eq('id', id)).error)
    const future = new Date(Date.now() + 86_400_000).toISOString()
    assert.equal((await owner.rpc('edit_incident_report', edit(id, 0, { p_occurred_at: future }))).error?.code, '23514')

    // Both editors use the same base revision. Exactly one can commit.
    const operations = [edit(id), edit(id, 0, { p_label: 'Concurrent edited report' })]
    const concurrent = await Promise.all(operations.map(args => owner.rpc('edit_incident_report', args)))
    assert.equal(concurrent.filter(result => !result.error).length, 1)
    const loser = concurrent.find(result => result.error)
    assert.equal(loser.error.code, '55000')
    assert.match(loser.error.message, /report changed/i)
    const winner = operations[concurrent.findIndex(result => !result.error)]
    checked(await owner.rpc('edit_incident_report', winner))
    assert.match((await owner.rpc('edit_incident_report', { ...winner, p_label: 'Mismatched retry' })).error.message, /different details/)
    const edited = await readReport(id)
    assert.equal(edited.revision, 1)
    assert.equal(edited.label, winner.p_label)
    assert.equal(edited.photo.object_path, old)
    assert.equal(edited.occurred_at, '2020-01-02T13:00:00+00:00')
    assert.equal(edited.created_at, original.created_at)
    assert.equal(edited.reported_by, ownerId)
    assert.deepEqual(JSON.parse(sql(`
      select jsonb_agg(to_jsonb(c) - array['request_hash','retired_photo_path']) from teambrief_private.incident_report_changes c
      where report_id = '${id}';
    `))[0].changed_fields, ['label', 'occurred_at', 'incident_type', 'severity', 'appearance', 'description'])
    assert.equal(sql(`select count(*) from teambrief_private.incident_report_changes
      where report_id = '${id}' and actor_id = '${ownerId}' and occurred_at is not null and kind = 'edited';`).trim(), '1')
    console.log('Permissions, concurrent edits, deduplication, validated text/time, and audit passed.')

    const report = {
      id, revision: edited.revision, label: edited.label, occurredAt: edited.occurred_at,
      incidentType: edited.incident_type, severity: edited.severity, description: edited.description, appearance: edited.appearance,
    }
    const replacement = { file: png, uploadId: randomUUID() }
    const replacementId = randomUUID()
    const reserve = () => owner.rpc('prepare_incident_edit_photo', {
      ...photoRequest(venueId, id, replacement.uploadId), p_revision: 1,
    }).single()
    const { object_path: staged } = checked(await reserve())
    assert.ok((await storage(owner).upload(staged, new File(['GIF89a'], 'invalid.gif', { type: 'image/gif' }))).error)
    const incomplete = await owner.rpc('edit_incident_report', edit(id, 1, { p_photo_action: 'replace', p_photo_path: staged }))
    assert.match(incomplete.error.message, /upload incomplete/i)
    await available(old)
    assert.equal((await readReport(id)).revision, 1)

    // Fail after the replacement was uploaded and the database began updating its links.
    const invalidDraft = { ...editDraft(report), label: '' }
    await assert.rejects(editIncident(owner, venueId, report, invalidDraft, replacementId, replacement, false, noProgress), /incident_reports_label_check/)
    assert.equal(replacement.path, staged)
    assert.equal((await readReport(id)).photo.object_path, old)
    assert.equal(checked(await reserve()).uploaded, true)
    await available(old)
    assert.ok((await storage(owner).download(staged)).error)

    const validDraft = { ...editDraft(report), description: 'Valid replacement after the failed attempt.' }
    const successfulId = randomUUID()
    await editIncident(owner, venueId, report, validDraft, successfulId, replacement, false, noProgress)
    await editIncident(owner, venueId, report, validDraft, successfulId, replacement, false, noProgress)
    assert.equal((await readReport(id)).photo.object_path, staged)
    assert.equal((await readReport(id)).revision, 2)
    await available(staged)
    await gone(old)

    const cancelled = { file: png, uploadId: randomUUID() }
    const cancelledPath = checked(await owner.rpc('prepare_incident_edit_photo', {
      ...photoRequest(venueId, id, cancelled.uploadId), p_revision: 2,
    }).single()).object_path
    checked(await storage(owner).upload(cancelledPath, png))
    await discardIncidentPhoto(owner, venueId, id, cancelled.uploadId)
    await gone(cancelledPath)
    await available(staged)

    const updated = { ...report, revision: 2, description: validDraft.description }
    const unavailableDeletion = {
      rpc: owner.rpc.bind(owner),
      storage: { from: () => ({ remove: async () => { throw new Error('Simulated Storage connection failure') } }) },
    }
    await editIncident(unavailableDeletion, venueId, updated, editDraft(updated), randomUUID(), null, true, noProgress)
    assert.equal((await readReport(id)).photo, null)
    assert.equal((await readReport(id)).revision, 3)
    assert.ok((await storage(owner).download(staged)).error)
    assert.equal(sql(`select count(*) from teambrief_private.incident_photo_uploads u
      join storage.objects o on o.name = u.object_path and o.bucket_id = 'incident-photos'
      where u.object_path = '${staged}' and not u.committed and u.abandoned_at is not null;`).trim(), '1')
    execFileSync('npm', ['run', 'cleanup:local:photos', '--', id], { stdio: ['ignore', 'pipe', 'pipe'] })
    await gone(staged)
    console.log('Storage failure, incomplete upload, transaction rollback, retry, cancel, replacement, and removal passed.')

    const before = await loadTeamTotals(manager, venueId)
    assert.ok((await owner.rpc('withdraw_incident_report', { ...withdrawal(id, 3), p_reason: '  ' })).error)
    const withdraw = withdrawal(id, 3)
    checked(await owner.rpc('withdraw_incident_report', withdraw))
    checked(await owner.rpc('withdraw_incident_report', withdraw))
    for (const actor of [owner, manager]) {
      const row = await readReport(id, actor)
      assert.equal(row.revision, 4)
      assert.equal(row.withdrawal_reason, withdraw.p_reason)
      assert.ok(row.withdrawn_at)
    }
    const after = await loadTeamTotals(manager, venueId)
    assert.equal(after.awaiting_review, before.awaiting_review - 1)
    await assert.rejects(createDecision(manager, venueId, id, noBan), /withdrawn/)
    assert.equal((await owner.rpc('edit_incident_report', edit(id, 4))).error.code, '55000')

    await verifyDecisionLock(await submit())

    const race = await submit()
    const [authorResult, managerResult] = await Promise.all([
      owner.rpc('withdraw_incident_report', withdrawal(race)),
      manager.rpc('create_decision', { p_venue_id: venueId, p_report_id: race, p_kind: 'no-ban', p_explanation: noBan.explanation }),
    ])
    assert.equal(Number(!authorResult.error) + Number(!managerResult.error), 1)
    assert.equal((authorResult.error ?? managerResult.error).code, '55000')
    await readReport(race, manager)
    assert.equal(sql(`select count(*) from public.decisions where report_id = '${race}' and decided_by = '${managerId}'`).trim(), authorResult.error ? '1' : '0')
    assert.equal(Boolean((await readReport(race)).withdrawn_at), !authorResult.error)
    assert.equal(sql(`select count(*) from teambrief_private.incident_report_changes where report_id = '${id}'
      and kind = 'withdrawn' and changed_fields = array['withdrawn_at', 'withdrawal_reason']`).trim(), '1')
    console.log('Withdrawal reason, status, totals, audit, decided report rejection, and decision race passed.')
  } finally {
    await Promise.all([owner, otherStaff, manager].map(client => client.auth.signOut({ scope: 'local' })))
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
