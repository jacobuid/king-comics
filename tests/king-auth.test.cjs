const assert = require('node:assert/strict')
const test = require('node:test')
const { _test, handler } = require('../infrastructure/sync-api/index.cjs')

test('requires a trusted origin and bearer credential before accessing storage', async () => {
  let called = false
  const send = async () => { called = true; throw Error('Should not call') }
  assert.equal(await _test.authenticatedOwner({ headers: {} }, send), null)
  assert.equal(await _test.authenticatedOwner({ headers: {
    origin: 'https://untrusted.example', authorization: 'Bearer secret',
  } }, send), null)
  assert.equal(called, false)
  assert.equal((await handler({ headers: {}, rawPath: '/profiles' })).statusCode, 401)
})

test('verifies signed passes with cached keys and rejects expired or wrong-origin credentials', async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose')
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true })
  const key = { ...await exportJWK(publicKey), kid: 'comics-test', alg: 'EdDSA', use: 'sig' }
  const origin = 'https://jacobuid.github.io'
  const now = Math.floor(Date.now() / 1000)
  const sign = (overrides = {}) => new SignJWT({
    iss: 'https://kingauth.app/api/browser', aud: origin, sub: 'owner-a', sid: 's1',
    iat: now, exp: now + 1800, kind: 'king-auth-access',
    user: { id: 'owner-a', emailVerified: true },
    session: { id: 's1', createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86400000).toISOString() }, ...overrides,
  }).setProtectedHeader({ alg: 'EdDSA', kid: 'comics-test' }).sign(privateKey)
  const event = value => ({ headers: { origin, authorization: 'Bearer ' + value } })
  let calls = 0
  const send = async (url, options) => {
    assert.ok(String(url).endsWith('/jwks'))
    assert.equal(new Headers(options.headers).get('Origin'), origin)
    calls++
    return Response.json({ keys: [key] })
  }
  const valid = await sign()
  assert.equal(await _test.authenticatedOwner(event(valid), send), 'owner-a')
  assert.equal(await _test.authenticatedOwner(event(valid), send), 'owner-a')
  assert.equal(calls, 1)
  for (const value of ['opaque-credential', await sign({ aud: 'https://wrong.example' }),
    await sign({ iat: now - 3600, exp: now - 1800 }),
    await sign({ user: { id: 'owner-a', emailVerified: false } })]) {
    assert.equal(await _test.authenticatedOwner(event(value), send), null)
  }
  await assert.rejects(_test.authenticatedOwner(event(valid), async () => new Response(null, { status: 503 })))
})

test('each account owns multiple profiles and cannot read, list, modify, rename or delete another account profiles', async () => {
  const objects = new Map()
  class GetObjectCommand { constructor(input) { this.input = input } }
  class PutObjectCommand { constructor(input) { this.input = input } }
  class DeleteObjectCommand { constructor(input) { this.input = input } }
  class ListObjectsV2Command { constructor(input) { this.input = input } }
  const commands = { GetObjectCommand, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command }
  const storage = { async send(command) {
    const { Key, Body, Prefix, IfNoneMatch } = command.input
    if (command instanceof PutObjectCommand) {
      if (IfNoneMatch && objects.has(Key)) throw Object.assign(Error(), { name: 'PreconditionFailed' })
      objects.set(Key, Body)
      return {}
    }
    if (command instanceof GetObjectCommand) {
      if (!objects.has(Key)) throw Object.assign(Error(), { name: 'NoSuchKey' })
      return { ETag: 'etag', Body: { transformToString: async () => objects.get(Key) } }
    }
    if (command instanceof DeleteObjectCommand) { objects.delete(Key); return {} }
    return { Contents: [...objects.keys()].filter(key => key.startsWith(Prefix)).map(Key => ({ Key })) }
  } }
  const a = _test.ownerClient(storage, 'owner-a')
  const b = _test.ownerClient(storage, 'owner-b')
  const first = { name: 'Hero', pin: '1234', progress: { comic: { page: 8 } } }
  assert.equal((await _test.createProfile(a, commands, first)).statusCode, 201)
  assert.equal((await _test.createProfile(a, commands, { name: 'Sidekick', pin: '5678' })).statusCode, 201)
  const id = _test.profileId('hero', '1234')
  assert.equal((await _test.syncOwnedProfile(b, commands, id, { progress: {} })).statusCode, 404)
  assert.equal((await _test.syncOwnedProfile(a, commands, '../escape', {})).statusCode, 400)
  const synced = await _test.syncOwnedProfile(a, commands, id, {
    progress: { anotherComic: { page: 3, updatedAt: '2026-11-16T00:00:00.000Z' } },
    avatar: 'sonic-1.jpg', theme: 'green',
  })
  assert.equal(synced.statusCode, 200, 'the owner can sync without a profile PIN')
  assert.equal(JSON.parse(synced.body).progress.comic.page, 8, 'sync keeps existing remote progress')
  assert.equal(JSON.parse(synced.body).progress.anotherComic.page, 3)
  assert.equal(JSON.parse(synced.body).theme, 'green')
  assert.equal((await _test.syncOwnedProfile(a, commands, id, { avatar: '../bad' })).statusCode, 400)
  assert.equal((await _test.loadProfile(b, commands, first)).statusCode, 404)
  assert.equal((await _test.updateProfile(b, commands, first)).statusCode, 404)
  assert.equal((await _test.renameProfile(b, commands, { currentName: 'Hero', name: 'Villain', pin: '1234' })).statusCode, 404)
  assert.equal((await _test.deleteProfile(b, commands, id, '1234')).statusCode, 404)
  assert.equal(JSON.parse((await _test.listProfiles(b, commands)).body).profiles.length, 0)
  assert.equal(JSON.parse((await _test.listProfiles(a, commands)).body).profiles.length, 2)
  assert.equal((await _test.createProfile(b, commands, first)).statusCode, 201)
  assert.equal((await _test.deleteProfile(b, commands, id, '1234')).statusCode, 200)
  assert.equal((await _test.loadProfile(a, commands, first)).statusCode, 200)
  await _test.renameProfile(a, commands, { currentName: 'Hero', name: 'New Hero', pin: '1234' })
  const moved = await _test.syncOwnedProfile(a, commands, id, {})
  assert.equal(JSON.parse(moved.body).code, 'PROFILE_MOVED')
  assert.equal((await _test.syncOwnedProfile(a, commands, JSON.parse(moved.body).movedToProfileId, {})).statusCode, 200)
})
