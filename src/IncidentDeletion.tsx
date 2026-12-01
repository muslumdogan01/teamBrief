import AccountButton from './AccountButton.tsx'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { accountError } from './account-flow.ts'
import { checked } from './backend.ts'

type Incident = { id: string; label: string; occurred_at: string; status: string }
type Summary = Incident & {
  revision: number
  decisions: number
  decision_history: number
  updates: number
  reads: number
  report_history: number
  photos: number
}
type Cleanup = { report_id: string; occurred_at: string; pending: boolean }
const date = (value: string) => new Date(value).toLocaleString('en-IE')
const count = (value: number, singular: string, plural = `${singular}s`) => `${value} ${value === 1 ? singular : plural}`

export default function IncidentDeletion({ client, venue }: { client: SupabaseClient; venue: string }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Incident[] | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [summary, setSummary] = useState<Summary | null>(null)
  const [label, setLabel] = useState('')
  const [reason, setReason] = useState('')
  const [jobs, setJobs] = useState<Cleanup[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [cleanupError, setCleanupError] = useState('')
  const pending = useRef(false)

  async function loadJobs() {
    return checked(await client.rpc('pending_teambrief_incident_cleanup', { p_venue: venue })) as Cleanup[]
  }

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const items = checked(await client.rpc('pending_teambrief_incident_cleanup', { p_venue: venue })) as Cleanup[]
        if (alive) setJobs(items)
      } catch {
        if (alive) setCleanupError('Pending photo cleanup could not be loaded. Reload Administration to try again.')
      }
    })()
    return () => { alive = false }
  }, [client, venue])

  async function run(action: () => Promise<void>) {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError(''); setNotice('')
    try { await action() }
    catch (failure) { setError(accountError(failure)) }
    finally { pending.current = false; setBusy(false) }
  }

  async function search(term: string, before?: string) {
    const rows = checked(await client.rpc('search_teambrief_incident_deletions', {
      p_venue: venue, p_query: term, p_before: before ?? null,
    })) as Incident[]
    setResults(rows)
    setSearchQuery(term)
    setSummary(null)
  }

  async function review(report: string) {
    setSummary(null)
    const result = checked(await client.rpc('preview_teambrief_incident_deletion', {
      p_venue: venue, p_report: report,
    })) as Summary
    setSummary(result); setLabel(''); setReason('')
  }

  async function cleanup(report: string) {
    const status = await Promise.resolve(client.rpc('pending_teambrief_incident_cleanup', {
      p_venue: venue, p_report: report,
    })).catch(() => null)
    let complete = !status?.error && status?.data?.[0]?.pending === false
    if (!complete) {
      const result = await client.functions.invoke<{ pending: boolean }>('incident-cleanup', {
        body: { venue, report },
      }).catch(() => null)
      complete = !result?.error && result?.data?.pending === false
    }
    if (complete) {
      setJobs(previous => previous.filter(job => job.report_id !== report))
      setNotice('Incident and linked data permanently deleted from the live system.')
    } else {
      setNotice('The incident and linked database records were removed. Photo cleanup could not be confirmed.')
      setJobs(previous => previous.some(job => job.report_id === report) ? previous :
        [...previous, { report_id: report, occurred_at: new Date().toISOString(), pending: true }])
    }
    try { setJobs(await loadJobs()); setCleanupError('') }
    catch { setCleanupError('Pending photo cleanup could not be refreshed.') }
  }

  function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!summary || label !== summary.label || !reason.trim()) return
    void run(async () => {
      try {
        checked(await client.rpc('delete_teambrief_incident', {
          p_venue: venue, p_report: summary.id, p_label: label, p_reason: reason.trim(), p_summary: summary,
        }))
      } catch (failure) {
        // A lost response can occur after the database transaction committed.
        const record = await client.rpc('pending_teambrief_incident_cleanup', { p_venue: venue, p_report: summary.id })
        if (record.error || !record.data?.length) throw failure
      }
      setSummary(null)
      setResults(previous => previous?.filter(item => item.id !== summary.id) ?? null)
      await cleanup(summary.id)
    })
  }

  return <section className="panel account-card account-form">
    <h2>Permanently delete an incident</h2>
    <form className="account-form" onSubmit={event => {
      event.preventDefault()
      void run(() => search(query.trim()))
    }}>
      <label className="account-field">Person label or incident ID
        <input value={query} maxLength={100} disabled={busy} onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="account-actions"><AccountButton type="submit" variant="primary" disabled={busy}>Search incidents</AccountButton></div>
    </form>
    {notice && <p className="info-note" role="status">{notice}</p>}
    {error && <p className="error-banner" role="alert">{error}</p>}
    {results?.length === 0 && <p>No incidents found on this page.</p>}
    {results && !summary && <>
      <ul className="administration-list">{results.map(item => <li key={item.id}>
        <div><strong>{item.label}</strong><p>{item.status} · {date(item.occurred_at)}</p></div>
        <AccountButton disabled={busy} onClick={() => void run(() => review(item.id))}>Review deletion</AccountButton>
      </li>)}</ul>
      {results.length === 25 && <AccountButton disabled={busy}
        onClick={() => void run(() => search(searchQuery, results.at(-1)?.id))}>Next page</AccountButton>}
    </>}
    {summary && <form className="account-form incident-deletion-confirmation" onSubmit={remove}>
      <h3>{summary.label}</h3>
      <p>{summary.status} · {date(summary.occurred_at)}</p>
      {summary.status === 'Active ban' && <p className="error-banner" role="alert">
        Deleting this incident will also remove its active ban from the pub.
      </p>}
      <p>This action cannot be undone. Immediate removal from existing backups is not guaranteed.</p>
      <ul>
        <li>{count(summary.decisions, 'decision')} and {count(summary.decision_history, 'decision history entry', 'decision history entries')}</li>
        <li>{count(summary.updates, 'update')} and {count(summary.reads, 'read receipt')}</li>
        <li>{count(summary.report_history, 'report history entry', 'report history entries')}</li>
        <li>{count(summary.photos, 'stored photo')}, including any previous or staged photos</li>
      </ul>
      <label className="account-field">Reason for deletion
        <textarea required maxLength={10000} value={reason} disabled={busy} onChange={event => setReason(event.target.value)} />
      </label>
      <label className="account-field">Type the person label exactly as shown
        <input required value={label} maxLength={200} disabled={busy} onChange={event => setLabel(event.target.value)} />
      </label>
      <div className="account-actions">
        <AccountButton type="submit" variant="danger" disabled={busy || label !== summary.label || !reason.trim()}>
          Permanently delete
        </AccountButton>
        <AccountButton type="button" disabled={busy} onClick={() => void run(() => review(summary.id))}>Refresh summary</AccountButton>
        <AccountButton type="button" disabled={busy} onClick={() => { setSummary(null); setError('') }}>Cancel</AccountButton>
      </div>
    </form>}
    {cleanupError && <p className="error-banner" role="alert">{cleanupError}</p>}
    {jobs.length > 0 && <>
      <h3>Pending photo cleanup</h3>
      <ul className="administration-list">{jobs.map(job => <li key={job.report_id}>
        <div><strong>{job.report_id}</strong><p>{date(job.occurred_at)}</p></div>
        <AccountButton disabled={busy} onClick={() => void run(() => cleanup(job.report_id))}>Retry photo cleanup</AccountButton>
      </li>)}</ul>
    </>}
  </section>
}
