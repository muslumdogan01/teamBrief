import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import { createServer } from 'vite'

test('Owner sees the invitation target and can switch pubs after a membership conflict', async t => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' })
  const previous = new Map()
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const { act, render, fireEvent, cleanup } = await import('@testing-library/react')
  const server = await createServer({ server: { middlewareMode: true, watch: null, ws: false }, appType: 'custom' })
  t.after(async () => {
    cleanup()
    await server.close()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const { default: Administration } = await server.ssrLoadModule('/src/Administration.tsx')
  const venues = [{ id: 'demo', name: 'TeamBrief Demo Pub' }, { id: 'south', name: 'South Strand' }]
  const requests = []
  const client = {
    async rpc(name) {
      return { data: name === 'teambrief_administration' ? { venues, members: [], invites: [], audit: [] } : [], error: null }
    },
    functions: {
      async invoke(_name, { body }) {
        requests.push(body)
        return { error: body.venue === 'demo' ? { context: Response.json({
          error: 'Access already exists. Ask the Owner to manage this membership.',
        }, { status: 400 }) } : null }
      },
    },
  }
  const view = render(createElement(Administration, { client, owner: true, venue: 'demo', onSignOut() {} }))
  await view.findByRole('heading', { name: 'Invite a member to TeamBrief Demo Pub' })
  fireEvent.change(view.getByLabelText('Email'), { target: { value: 'synthetic@example.test' } })
  fireEvent.change(view.getByLabelText('Membership role'), { target: { value: 'manager' } })
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Send invitation' })))
  assert.match((await view.findByRole('alert')).textContent, /membership at TeamBrief Demo Pub.*Enable access.*Manage pub/)

  fireEvent.change(view.getByLabelText('Manage pub'), { target: { value: 'south' } })
  await view.findByRole('heading', { name: 'Invite a member to South Strand' })
  await act(async () => fireEvent.click(view.getByRole('button', { name: 'Send invitation' })))
  await view.findByText('Invitation sent.')
  assert.deepEqual(requests, ['demo', 'south'].map(venue => ({
    action: 'send', venue, email: 'synthetic@example.test', role: 'manager',
  })))
})
