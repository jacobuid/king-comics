import { test } from 'node:test'
import assert from 'node:assert/strict'
// Test the browser transport without loading the app's Preact-aliased UI modules.
const { createBrowserClient } = await import(new URL('./browser.mjs', import.meta.resolve('@jacobuid/king-auth')).href)

test('remembered sessions reuse access passes and renew only on demand', async () => {
  const descriptors = Object.fromEntries(['localStorage', 'sessionStorage'].map(name =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  const store = () => {
    const values = new Map()
    return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key), get length() { return values.size } }
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: store() })
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: store() })
  const originalNow = Date.now
  let now = originalNow(), renewals = 0, signIns = 0
  Date.now = () => now
  const deadline = new Date(now + 94608000 * 1000).toISOString()
  const send = async (url, options) => {
    if (url.endsWith('/sign-in/email')) {
      signIns++
      assert.equal(JSON.parse(options.body).rememberMe, true)
      return Response.json({ browserSession: { token: 'remembered-credential', expiresAt: deadline } })
    }
    assert.ok(url.endsWith('/access-pass'))
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer remembered-credential')
    renewals++
    return Response.json({ user: { id: 'test-user', emailVerified: true },
      session: { id: 'session-one', expiresAt: deadline }, accessPass: {
      token: `short-pass-${renewals}`, expiresAt: new Date(now + 1800000).toISOString(),
    } })
  }
  try {
    const client = createBrowserClient({ fetch: send })
    await client.request('sign-in/email', { email: 'test@example.test', password: 'test', rememberMe: true })
    assert.equal(localStorage.length, 1)
    assert.equal(sessionStorage.length, 0)
    assert.deepEqual(await Promise.all([client.getAccessToken(), client.getAccessToken()]),
      ['short-pass-1', 'short-pass-1'])
    assert.equal(renewals, 1)
    now += 1800001
    assert.equal(renewals, 1, 'no timer polls or renews while idle')
    assert.equal(await client.getAccessToken(), 'short-pass-2')
    assert.equal(renewals, 2)
    assert.equal(signIns, 1)
    now = Date.parse(deadline) + 1
    assert.equal(await client.getAccessToken(), null, 'passes cannot revive an expired session')
    assert.equal(localStorage.length, 0)
  } finally {
    Date.now = originalNow
    for (const [name, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  }
})
