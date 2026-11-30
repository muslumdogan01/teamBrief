import type { SupabaseClient } from '@supabase/supabase-js'

export function accountError(error: unknown) {
  return error instanceof Error ? error.message : 'Unable to complete this request. Please try again.'
}

export type InviteLink = { token: string; proof: string | null; kind: 'invite' | 'magiclink' }
type AccountFlow = { kind: 'invite'; link: InviteLink } | { kind: 'recovery' } | null
const inviteStorage = 'teambrief.invitation'
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export function readAccountFlow(): AccountFlow {
  const url = new URL(window.location.href)
  const flow = url.searchParams.get('account')
  if (flow === 'recovery') return { kind: 'recovery' }
  if (flow !== 'invite') return null
  const fragment = new URLSearchParams(url.hash.slice(1))
  const token = fragment.get('invitation')
  if (token && uuid.test(token)) return { kind: 'invite', link: {
    token, proof: fragment.get('proof'), kind: fragment.get('kind') === 'magiclink' ? 'magiclink' : 'invite',
  } }
  try {
    const link: InviteLink = JSON.parse(window.sessionStorage.getItem(inviteStorage) ?? 'null')
    if (link && uuid.test(link.token)) return { kind: 'invite', link }
  } catch { /* A malformed or unavailable tab session cannot resume an invitation. */ }
  return { kind: 'invite', link: { token: '', proof: null, kind: 'invite' } }
}

export function rememberInvite(link: InviteLink) {
  try { window.sessionStorage.setItem(inviteStorage, JSON.stringify(link)) }
  catch { /* The current page can still use the invitation. */ }
  const url = new URL(window.location.href)
  if (url.hash) { url.hash = ''; window.history.replaceState(null, '', url) }
}

export function clearAccountFlow() {
  try { window.sessionStorage.removeItem(inviteStorage) } catch { /* Storage is optional. */ }
  const url = new URL(window.location.href)
  url.searchParams.delete('account')
  url.hash = ''
  window.history.replaceState(null, '', url)
}

export async function inviteRequest(client: SupabaseClient, body: object) {
  const { error } = await client.functions.invoke('account-invites', { body })
  if (!error) return
  if (error.context instanceof Response) {
    const response = await error.context.json().catch(() => null)
    if (typeof response?.error === 'string') throw new Error(response.error)
  }
  throw error
}
