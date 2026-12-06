const { createHash, timingSafeEqual } = require('node:crypto')

const bucket = 'king-comics-profiles'

// Cache signature verifiers per origin and transport; never forward account credentials.
const { createKingAuthVerifier } = require('@jacobuid/king-auth/verifier')
const verifierCaches = new WeakMap()
async function authenticatedOwner(event, send = fetch) {
  const origin = event.headers?.origin
  const allowed = (process.env.AUTH_ALLOWED_ORIGINS ?? 'https://jacobuid.github.io,http://localhost:5173,http://localhost:4173,http://127.0.0.1:5175').split(',')
  const authorization = event.headers?.authorization
  if (!allowed.includes(origin) || !/^Bearer [^\s]+$/i.test(authorization ?? '')) return null
  let cache = verifierCaches.get(send)
  if (!cache) { cache = new Map(); verifierCaches.set(send, cache) }
  let verifier = cache.get(origin)
  if (!verifier) {
    const site = new URL(origin)
    verifier = createKingAuthVerifier({ origin, verification: 'access-pass', fetch: send,
      allowLocalhost: site.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname) })
    cache.set(origin, verifier)
  }
  const request = new Request('https://king-comics.invalid/profiles', {
    headers: { Origin: origin, Authorization: authorization },
  })
  const session = await verifier.getSession(request)
  const id = session?.user?.id
  return session?.user?.emailVerified && typeof id === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(id) ? id : null
}

function ownerClient(client, ownerId) {
  if (!/^[a-zA-Z0-9-]{1,128}$/.test(ownerId)) throw new Error('Invalid account ID')
  return {
    send(command) {
      for (const field of ['Key', 'Prefix']) {
        if (command.input[field] !== undefined) {
          if (!command.input[field].startsWith('profiles/')) throw new Error('Invalid profile path')
          command.input[field] = command.input[field].replace(/^profiles\//, `profiles/users/${ownerId}/`)
        }
      }
      return client.send(command)
    },
  }
}

async function listProfiles(client, commands) {
  const profiles = []
  let continuation
  do {
    const page = await client.send(new commands.ListObjectsV2Command({
      Bucket: bucket, Prefix: 'profiles/', ContinuationToken: continuation,
    }))
    for (const item of page.Contents ?? []) {
      const id = item.Key.split('/').pop().replace(/\.json$/, '')
      if (!/^[a-f0-9]{64}$/.test(id)) continue
      const profile = await readProfileById(client, commands.GetObjectCommand, id)
      if (!profile || profile.type === 'profile-moved') continue
      profiles.push({ profileId: id, name: profile.name, avatar: profile.avatar ?? '', theme: profile.theme ?? 'blue' })
    }
    continuation = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (continuation)
  return response(200, { profiles })
}

function normalizeName(name) {
  return String(name ?? '').trim().normalize('NFKC').toLowerCase()
}

function profileId(username, pin) {
  return createHash('sha256').update(`${username}:${pin}`).digest('hex')
}

function profileKey(username, pin) {
  return `profiles/${profileId(username, pin)}.json`
}

function pinHash(username, pin) {
  return createHash('sha256').update(`${username}:${pin}`).digest('hex')
}

function validPin(pin) {
  return /^\d{4}$/.test(String(pin ?? ''))
}

function validAvatar(avatar) {
  return avatar === '' || /^[a-z0-9]+(?:-[a-z0-9]+)*\.jpg$/.test(String(avatar ?? ''))
}

function validTheme(theme) {
  return ['blue', 'red', 'green', 'orange', 'purple', 'pink', 'yellow']
    .includes(String(theme ?? ''))
}

function safeEqual(first, second) {
  const firstBuffer = Buffer.from(String(first))
  const secondBuffer = Buffer.from(String(second))
  return firstBuffer.length === secondBuffer.length && timingSafeEqual(firstBuffer, secondBuffer)
}

function cleanProgress(progress) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return {}

  return Object.fromEntries(Object.entries(progress)
    .slice(0, 5000)
    .filter(([comicId, item]) => (
      comicId.length <= 300 && item && typeof item === 'object' && !Array.isArray(item)
    )))
}

function timestamp(item) {
  return typeof item?.updatedAt === 'string' ? item.updatedAt : ''
}

function mergeProgress(savedProgress, deviceProgress) {
  const merged = { ...cleanProgress(savedProgress) }

  for (const [comicId, deviceItem] of Object.entries(cleanProgress(deviceProgress))) {
    if (!merged[comicId] || timestamp(deviceItem) >= timestamp(merged[comicId])) {
      merged[comicId] = deviceItem
    }
  }

  return merged
}

function renamedProfile(savedProfile, displayName, pin, deviceProgress) {
  const username = normalizeName(displayName)
  const previousProfileIds = username === savedProfile.username
    ? (savedProfile.previousProfileIds ?? [])
    : [
        ...(Array.isArray(savedProfile.previousProfileIds) ? savedProfile.previousProfileIds : []),
        profileId(savedProfile.username, pin),
      ].filter((id, index, ids) => ids.indexOf(id) === index).slice(-50)
  return {
    ...savedProfile,
    name: displayName,
    username,
    pinHash: pinHash(username, pin),
    previousProfileIds,
    progress: mergeProgress(savedProfile.progress, deviceProgress),
    updatedAt: new Date().toISOString(),
  }
}

function movedMarker(savedProfile, movedProfile, pin) {
  return {
    version: 1,
    type: 'profile-moved',
    name: savedProfile.name,
    username: savedProfile.username,
    pinHash: savedProfile.pinHash,
    movedToName: movedProfile.name,
    movedToProfileId: profileId(movedProfile.username, pin),
    updatedAt: new Date().toISOString(),
  }
}

function response(statusCode, body) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  }
}

function movedResponse(profile) {
  return response(409, {
    code: 'PROFILE_MOVED',
    error: 'This profile was renamed on another device.',
    movedToName: profile.movedToName,
    movedToProfileId: profile.movedToProfileId,
  })
}

function requestBody(event) {
  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
    : event.body

  if (!rawBody || rawBody.length > 1_000_000) throw new Error('INVALID_REQUEST')
  return JSON.parse(rawBody)
}

async function readProfile(client, GetObjectCommand, username, pin) {
  try {
    const result = await client.send(new GetObjectCommand({
      Bucket: bucket,
      Key: profileKey(username, pin),
    }))

    return {
      etag: result.ETag,
      profile: JSON.parse(await result.Body.transformToString()),
    }
  } catch (error) {
    if (error.name === 'NoSuchKey' || [403, 404].includes(error.$metadata?.httpStatusCode)) return null
    throw error
  }
}

async function readProfileById(client, GetObjectCommand, id) {
  try {
    const result = await client.send(new GetObjectCommand({
      Bucket: bucket,
      Key: `profiles/${id}.json`,
    }))
    return JSON.parse(await result.Body.transformToString())
  } catch (error) {
    if (error.name === 'NoSuchKey' || [403, 404].includes(error.$metadata?.httpStatusCode)) return null
    throw error
  }
}

// Account ownership is enforced by ownerClient before every storage operation.
// Reading progress must not depend on a PIN saved on a particular device.
async function syncOwnedProfile(client, commands, id, body) {
  if (!/^[a-f0-9]{64}$/.test(String(id ?? ''))) return response(400, { error: 'The profile ID was not valid.' })
  if (body.avatar !== undefined && !validAvatar(body.avatar)) return response(400, { error: 'That avatar was not valid.' })
  if (body.theme !== undefined && !validTheme(body.theme)) return response(400, { error: 'That theme was not valid.' })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let saved
    try {
      saved = await client.send(new commands.GetObjectCommand({ Bucket: bucket, Key: `profiles/${id}.json` }))
    } catch (error) {
      if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) return response(404, { error: 'That profile no longer exists.' })
      throw error
    }
    const original = JSON.parse(await saved.Body.transformToString())
    if (original.type === 'profile-moved') return movedResponse(original)
    const profile = {
      ...original,
      progress: mergeProgress(original.progress, body.progress),
      avatar: body.avatar === undefined ? (original.avatar ?? '') : body.avatar,
      theme: body.theme === undefined ? (original.theme ?? 'blue') : body.theme,
      updatedAt: new Date().toISOString(),
    }
    try {
      await client.send(new commands.PutObjectCommand({
        Bucket: bucket, Key: `profiles/${id}.json`, Body: JSON.stringify(profile),
        ContentType: 'application/json', IfMatch: saved.ETag,
      }))
      return response(200, { profileId: id, name: profile.name, avatar: profile.avatar, theme: profile.theme, progress: profile.progress })
    } catch (error) {
      if (error.name !== 'PreconditionFailed' && error.$metadata?.httpStatusCode !== 412) throw error
    }
  }
  return response(409, { error: 'Two devices synced at once. Please try again.' })
}

async function createProfile(client, commands, body) {
  const displayName = String(body.name ?? '').trim().normalize('NFKC')
  const username = normalizeName(displayName)

  if (!username || displayName.length > 40 || !validPin(body.pin)) {
    return response(400, { error: 'Enter a name and a four-digit PIN.' })
  }

  const now = new Date().toISOString()
  const profile = {
    version: 1,
    name: displayName,
    username,
    pinHash: pinHash(username, body.pin),
    avatar: validAvatar(body.avatar) ? body.avatar : '',
    theme: validTheme(body.theme) ? body.theme : 'blue',
    progress: cleanProgress(body.progress),
    createdAt: now,
    updatedAt: now,
  }

  try {
    await client.send(new commands.PutObjectCommand({
      Bucket: bucket,
      Key: profileKey(username, body.pin),
      Body: JSON.stringify(profile),
      ContentType: 'application/json',
      IfNoneMatch: '*',
    }))
  } catch (error) {
    if (error.name === 'PreconditionFailed' || error.$metadata?.httpStatusCode === 412) {
      return response(409, { error: 'That profile name already exists. Open it with its PIN instead.' })
    }
    throw error
  }

  return response(201, {
    name: profile.name,
    profileId: profileId(username, body.pin),
    avatar: profile.avatar,
    theme: profile.theme,
    progress: profile.progress,
  })
}

async function loadProfile(client, commands, credentials) {
  const username = normalizeName(credentials.name)
  if (!username || !validPin(credentials.pin)) {
    return response(400, { error: 'Enter a profile name and four-digit PIN.' })
  }

  const saved = await readProfile(client, commands.GetObjectCommand, username, credentials.pin)
  if (!saved) return response(404, { error: 'No synced profile was found with that name and PIN.' })
  if (!safeEqual(saved.profile.pinHash, pinHash(username, credentials.pin))) {
    return response(401, { error: 'That PIN is not correct.' })
  }
  if (saved.profile.type === 'profile-moved') return movedResponse(saved.profile)

  return response(200, {
    name: saved.profile.name,
    profileId: profileId(username, credentials.pin),
    avatar: saved.profile.avatar ?? '',
    theme: saved.profile.theme ?? 'blue',
    progress: saved.profile.progress,
  })
}

async function updateProfile(client, commands, body) {
  const username = normalizeName(body.name)
  if (!username || !validPin(body.pin)) {
    return response(400, { error: 'Enter a profile name and four-digit PIN.' })
  }
  if (body.avatar !== undefined && !validAvatar(body.avatar)) {
    return response(400, { error: 'That avatar was not valid.' })
  }
  if (body.theme !== undefined && !validTheme(body.theme)) {
    return response(400, { error: 'That theme was not valid.' })
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const saved = await readProfile(client, commands.GetObjectCommand, username, body.pin)
    if (!saved) return response(404, { error: 'No synced profile was found with that name.' })
    if (!safeEqual(saved.profile.pinHash, pinHash(username, body.pin))) {
      return response(401, { error: 'That PIN is not correct.' })
    }
    if (saved.profile.type === 'profile-moved') return movedResponse(saved.profile)

    const progress = mergeProgress(saved.profile.progress, body.progress)
    const profile = {
      ...saved.profile,
      avatar: body.avatar === undefined ? (saved.profile.avatar ?? '') : body.avatar,
      theme: body.theme === undefined ? (saved.profile.theme ?? 'blue') : body.theme,
      progress,
      updatedAt: new Date().toISOString(),
    }

    try {
      await client.send(new commands.PutObjectCommand({
        Bucket: bucket,
        Key: profileKey(username, body.pin),
        Body: JSON.stringify(profile),
        ContentType: 'application/json',
        IfMatch: saved.etag,
      }))
      return response(200, {
        name: profile.name,
        profileId: profileId(username, body.pin),
        avatar: profile.avatar,
        theme: profile.theme,
        progress,
      })
    } catch (error) {
      if (error.name !== 'PreconditionFailed' && error.$metadata?.httpStatusCode !== 412) throw error
    }
  }

  return response(409, { error: 'Two devices synced at once. Please try again.' })
}

async function renameProfile(client, commands, body) {
  const username = normalizeName(body.currentName)
  const displayName = String(body.name ?? '').trim().normalize('NFKC')
  const nextUsername = normalizeName(displayName)

  if (!username || !nextUsername || displayName.length > 40 || !validPin(body.pin)) {
    return response(400, { error: 'Enter a profile name and four-digit PIN.' })
  }

  const saved = await readProfile(client, commands.GetObjectCommand, username, body.pin)
  if (!saved) return response(404, { error: 'No synced profile was found with that name.' })
  if (!safeEqual(saved.profile.pinHash, pinHash(username, body.pin))) {
    return response(401, { error: 'That PIN is not correct.' })
  }
  if (saved.profile.type === 'profile-moved') return movedResponse(saved.profile)

  const currentKey = profileKey(username, body.pin)
  const nextKey = profileKey(nextUsername, body.pin)
  const profile = renamedProfile(saved.profile, displayName, body.pin, body.progress)

  try {
    await client.send(new commands.PutObjectCommand({
      Bucket: bucket,
      Key: nextKey,
      Body: JSON.stringify(profile),
      ContentType: 'application/json',
      ...(currentKey === nextKey ? { IfMatch: saved.etag } : { IfNoneMatch: '*' }),
    }))
  } catch (error) {
    if (error.name === 'PreconditionFailed' || error.$metadata?.httpStatusCode === 412) {
      return response(409, {
        error: currentKey === nextKey
          ? 'This profile changed on another device. Please try again.'
          : 'That profile name is already being used with this PIN.',
      })
    }
    throw error
  }

  if (currentKey !== nextKey) {
    const marker = movedMarker(saved.profile, profile, body.pin)
    try {
      await client.send(new commands.PutObjectCommand({
        Bucket: bucket,
        Key: currentKey,
        Body: JSON.stringify(marker),
        ContentType: 'application/json',
        IfMatch: saved.etag,
      }))
    } catch (error) {
      if (error.name === 'PreconditionFailed' || error.$metadata?.httpStatusCode === 412) {
        return response(409, { error: 'This profile changed on another device. Please try again.' })
      }
      throw error
    }
  }

  return response(200, {
    name: profile.name,
    profileId: profileId(nextUsername, body.pin),
    avatar: profile.avatar ?? '',
    theme: profile.theme ?? 'blue',
    progress: profile.progress,
  })
}

async function deleteProfile(client, commands, id, pin) {
  if (!/^[a-f0-9]{64}$/.test(String(id ?? ''))) {
    return response(400, { error: 'The profile ID was not valid.' })
  }
  if (!validPin(pin)) return response(400, { error: 'Enter a four-digit PIN.' })

  const idsToDelete = []
  const visited = new Set()
  let currentId = id

  for (let depth = 0; depth < 8; depth += 1) {
    if (visited.has(currentId)) return response(409, { error: 'This profile move could not be resolved.' })
    visited.add(currentId)

    const profile = await readProfileById(client, commands.GetObjectCommand, currentId)
    if (!profile) return response(404, { error: 'That profile no longer exists.' })
    if (!safeEqual(profile.pinHash, pinHash(profile.username, pin))) {
      return response(401, { error: 'That PIN is not correct.' })
    }

    idsToDelete.push(currentId)
    if (profile.type !== 'profile-moved') break
    currentId = profile.movedToProfileId
  }

  if (idsToDelete.length === 8) {
    const lastProfile = await readProfileById(
      client,
      commands.GetObjectCommand,
      idsToDelete[idsToDelete.length - 1],
    )
    if (lastProfile?.type === 'profile-moved') {
      return response(409, { error: 'This profile has been renamed too many times.' })
    }
  }

  const finalProfile = await readProfileById(client, commands.GetObjectCommand, currentId)
  for (const previousId of finalProfile?.previousProfileIds ?? []) {
    if (/^[a-f0-9]{64}$/.test(previousId)) idsToDelete.push(previousId)
  }

  for (const profileIdToDelete of new Set(idsToDelete)) {
    await client.send(new commands.DeleteObjectCommand({
      Bucket: bucket,
      Key: `profiles/${profileIdToDelete}.json`,
    }))
  }
  return response(200, { deleted: true })
}

function requestCredentials(event, body = {}) {
  return {
    name: event.headers?.['x-profile-name'] ?? body.name,
    pin: event.headers?.['x-profile-pin'] ?? body.pin,
  }
}

exports.handler = async (event, storage) => {
  try {
    const ownerId = await authenticatedOwner(event)
    if (!ownerId) return response(401, { error: 'Sign in to access your profiles.' })
    const commands = storage.commands
    const client = ownerClient(storage.client, ownerId)
    const method = event.requestContext?.http?.method ?? event.httpMethod

    if (event.rawPath === '/profiles' && method === 'GET') {
      if (!event.headers?.['x-profile-name']) return await listProfiles(client, commands)
      return await loadProfile(client, commands, requestCredentials(event))
    }
    if (event.rawPath === '/profiles' && method === 'DELETE') {
      return await deleteProfile(
        client,
        commands,
        event.headers?.['x-profile-id'],
        event.headers?.['x-profile-pin'],
      )
    }

    const body = requestBody(event)
    if (event.rawPath === '/profiles' && method === 'POST') {
      return await createProfile(client, commands, body)
    }
    if (event.rawPath === '/profiles' && method === 'PUT') {
      if (event.headers?.['x-profile-id']) return await syncOwnedProfile(client, commands, event.headers['x-profile-id'], body)
      return await updateProfile(client, commands, { ...body, ...requestCredentials(event, body) })
    }
    if (event.rawPath === '/profiles' && method === 'PATCH') {
      const credentials = requestCredentials(event, body)
      return await renameProfile(client, commands, {
        ...body,
        currentName: credentials.name,
        pin: credentials.pin,
      })
    }

    return response(404, { error: 'Not found.' })
  } catch (error) {
    console.error(error)
    if (error.message === 'INVALID_REQUEST' || error instanceof SyntaxError) {
      return response(400, { error: 'The request was not valid.' })
    }
    return response(500, { error: 'Profile sync is temporarily unavailable.' })
  }
}

exports._test = {
  syncOwnedProfile,
  createProfile,
  loadProfile,
  updateProfile,
  renameProfile,
  deleteProfile,
  authenticatedOwner,
  ownerClient,
  listProfiles,
  cleanProgress,
  mergeProgress,
  movedMarker,
  normalizeName,
  pinHash,
  profileId,
  profileKey,
  renamedProfile,
  validAvatar,
  validPin,
  validTheme,
}
