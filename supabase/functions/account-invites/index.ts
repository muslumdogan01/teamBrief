import { createClient } from 'npm:@supabase/supabase-js@2.119.0'
import nodemailer from 'npm:nodemailer@7.0.13'

const env = (name: string) => Deno.env.get(name) ?? ''
const origin = env('TEAMBRIEF_APP_ORIGIN')
const api = env('SUPABASE_URL')
const key = env('SUPABASE_ANON_KEY')
const clientOptions = { auth: { persistSession: false, autoRefreshToken: false } }

function approvedOrigin() {
  const url = new URL(origin)
  const loopback = ['127.0.0.1', 'localhost'].includes(url.hostname)
  if (url.origin !== origin || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
    throw new Error('Invalid application origin.')
  }
  return url
}

Deno.serve(async request => {
  const cors = {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  }
  const reply = (body: object, status = 200) => Response.json(body, { status, headers: cors })
  if (request.headers.get('Origin') && request.headers.get('Origin') !== origin) return reply({ error: 'Origin not allowed.' }, 403)
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
  if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405)
  const bearer = request.headers.get('Authorization')
  if (!bearer?.startsWith('Bearer ')) return reply({ error: 'Sign in to continue.' }, 401)

  let input
  let link
  const mailHost = env('TEAMBRIEF_SMTP_HOST')
  const from = env('TEAMBRIEF_SMTP_FROM')
  try {
    link = approvedOrigin()
    input = await request.json()
  } catch {
    return reply({ error: 'Invitation delivery is unavailable.' }, 503)
  }
  const client = createClient(api, key, { ...clientOptions, global: { headers: { Authorization: bearer } } })
  if (input?.action === 'set-password') {
    const { password, token } = input
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || Array.from(name).length > 100) return reply({ error: 'Enter a valid name.' }, 400)
    if (typeof password !== 'string' || password.length < 12 || new TextEncoder().encode(password).length > 72) {
      return reply({ error: 'Use at least 12 characters and at most 72 bytes for your password.' }, 400)
    }
    const user = await client.auth.getUser(bearer.slice(7))
    if (user.error || !user.data.user) return reply({ error: 'Sign in to continue.' }, 401)
    const setup = await client.rpc('teambrief_invite_needs_setup', { p_token: token })
    if (setup.error || !setup.data) return reply({ error: 'Invitation unavailable for password setup.' }, 403)
    const admin = createClient(api, env('SUPABASE_SERVICE_ROLE_KEY'), clientOptions)
    const changed = await admin.auth.admin.updateUserById(user.data.user.id, { password })
    if (changed.error) return reply({ error: changed.error.message }, 400)
    const complete = await admin.rpc('complete_teambrief_invite_password', { p_token: token, p_user: user.data.user.id, p_name: name })
    if (complete.error) return reply({ error: 'Invitation unavailable for password setup.' }, 403)
    return reply({ complete: true })
  }
  if (!input || !['send', 'resend'].includes(input.action)) return reply({ error: 'Invalid invitation action.' }, 400)
  if (!mailHost || !from || (!['localhost', '127.0.0.1'].includes(link.hostname) && !env('TEAMBRIEF_SMTP_USER'))) {
    return reply({ error: 'Invitation delivery is unavailable.' }, 503)
  }
  const { data: invite, error } = await client.rpc('teambrief_invite_action', {
    p_venue: input.venue, p_action: input.action, p_email: input.email ?? null,
    p_role: input.role ?? null, p_invite: input.invite ?? null,
  })
  if (error) return reply({ error: error.message }, error.code === '42501' ? 403 : 400)

  link.searchParams.set('account', 'invite')
  const fragment = new URLSearchParams({ invitation: invite.token })
  try {
    if (invite.setup) {
      const admin = createClient(api, env('SUPABASE_SERVICE_ROLE_KEY'), clientOptions)
      const result = await (invite.new_user
        ? admin.auth.admin.generateLink({ type: 'invite', email: invite.email })
        : admin.auth.admin.generateLink({ type: 'magiclink', email: invite.email }))
      if (result.error) throw result.error
      fragment.set('proof', result.data.properties.hashed_token)
      fragment.set('kind', invite.new_user ? 'invite' : 'magiclink')
    }
    link.hash = fragment.toString()
    const user = env('TEAMBRIEF_SMTP_USER')
    const secure = env('TEAMBRIEF_SMTP_SECURE') === 'true'
    const mailer = nodemailer.createTransport({
      host: mailHost, port: Number(env('TEAMBRIEF_SMTP_PORT') || '587'), secure,
      requireTLS: Boolean(user) && !secure,
      auth: user ? { user, pass: env('TEAMBRIEF_SMTP_PASSWORD') } : undefined,
      connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 12000,
    })
    await mailer.sendMail({ from, to: { name: '', address: invite.email }, subject: 'Your TeamBrief invitation',
      text: `You have been invited to join a pub on TeamBrief. Open this link to accept within 48 hours:\n\n${link.href}\n\nIf you already have an account, sign in with the invited email address.` })
    return reply({ id: invite.id })
  } catch {
    return reply({ error: 'Invitation saved, but delivery failed. Use Resend after one minute.' }, 502)
  }
})
