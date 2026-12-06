let ownerId = null
let tokenGetter = () => null

export function setAuthOwner(id, getAccessToken = () => null) {
  ownerId = id
  tokenGetter = getAccessToken
}

export function getAuthOwner() {
  return ownerId
}

export function accountStorageKey(key) {
  return `${key}:user:${ownerId ?? 'signed-out'}`
}

export function getAuthToken() {
  return tokenGetter()
}
