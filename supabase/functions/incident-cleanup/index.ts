import { createClient } from 'npm:@supabase/supabase-js@2.119.0'

const env = (name: string) => Deno.env.get(name) ?? ''
const origin = env('TEAMBRIEF_APP_ORIGIN')
const api = env('SUPABASE_URL')
const options = { auth: { persistSession: false, autoRefreshToken: false } }
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

Deno.serve(async request => {
  const headers = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  }
  const reply = (body: object, status = 200) => Response.json(body, { status, headers })
  const pending = () => reply({ pending: true })
  if (request.headers.has('Origin') && request.headers.get('Origin') !== origin) {
    return reply({ error: 'Origin not allowed.' }, 403)
  }
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405)
  const authorization = request.headers.get('Authorization')
  if (!authorization?.startsWith('Bearer ')) return reply({ error: 'Sign in to continue.' }, 401)

  const body = await request.json().catch(() => null)
  const { venue, report } = body ?? {}
  if (typeof venue !== 'string' || typeof report !== 'string' || !uuid.test(venue) || !uuid.test(report)) {
    return reply({ error: 'Choose a deleted incident.' }, 400)
  }
  const user = createClient(api, env('SUPABASE_ANON_KEY'), {
    ...options, global: { headers: { Authorization: authorization } },
  })
  const params = { p_report: report }
  const status = await user.rpc('pending_teambrief_incident_cleanup', { p_venue: venue, ...params })
  if (status.error) return reply({ error: 'Owner access required.' }, 403)
  if (!status.data?.length) return reply({ error: 'Deleted incident unavailable.' }, 404)
  if (!status.data[0].pending) return reply({ pending: false })

  try {
    const admin = createClient(api, env('SUPABASE_SERVICE_ROLE_KEY'), options)
    // Keep requests bounded. A later retry can finish exceptionally large jobs.
    for (let batch = 0; batch < 4; batch++) {
      const files = await admin.rpc('teambrief_incident_cleanup_files', params)
      if (files.error) return pending()
      const paths = (files.data as { object_path: string }[]).map(file => file.object_path)
      if (!paths.length) return reply({ pending: false })
      const removed = await admin.storage.from('incident-photos').remove(paths)
      if (removed.error) return pending()

      const finished = await admin.rpc('finish_teambrief_incident_cleanup', { ...params, p_paths: paths })
      if (finished.error) return pending()
      if (finished.data === true) return reply({ pending: false })
    }
  } catch {
    // The durable queue remains available after transport or Storage failures.
  }
  return pending()
})
