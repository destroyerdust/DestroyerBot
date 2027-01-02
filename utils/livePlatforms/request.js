const TIMEOUT_MS = 10 * 1000
const TOKEN_MARGIN_MS = 60 * 1000

/** A failed request. The message and the fields never carry the link, a key, a token or the answer */
class PlatformError extends Error {
  constructor(message, { status = null, retryAfterMs = null, reason = null } = {}) {
    super(message)
    this.name = 'PlatformError'
    this.status = status
    this.retryAfterMs = retryAfterMs
    this.reason = reason
  }
}

function getRetryAfterMs({ headers }) {
  const seconds = Number(headers.get('Retry-After'))
  if (seconds > 0) return seconds * 1000
  // Twitch tells the moment instead, in Unix seconds
  const waitMs = Number(headers.get('Ratelimit-Reset')) * 1000 - Date.now()
  return waitMs > 0 ? waitMs : null
}

/**
 * Ask a platform for JSON
 * @param {string} label - The platform's name, for the error
 * @param {string} url
 * @param {RequestInit} [options]
 * @returns {Promise<Object>}
 * @throws {PlatformError}
 */
async function request(label, url, options) {
  let response
  let body
  try {
    response = await fetch(url, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) })
    body = await response.json()
  } catch (error) {
    // Only the name, because the message can contain the link or a part of the answer
    if (!response) throw new PlatformError(`${label} could not be reached (${error.name})`)
    if (response.ok) throw new PlatformError(`${label} sent an unreadable answer (${error.name})`)
  }
  if (response.ok) return body
  throw new PlatformError(`${label} answered with status ${response.status}`, {
    status: response.status,
    retryAfterMs: response.status === 429 ? getRetryAfterMs(response) : null,
    reason: body?.error?.errors?.[0]?.reason,
  })
}

/**
 * Create a function that asks a platform for JSON with an app token, and renews the token
 * @param {{label: string, tokenUrl: string, getKeys: () => {id: string, secret: string},
 * getHeaders?: () => Object}} app
 * @returns {(url: string) => Promise<Object>}
 */
function createAppClient({ label, tokenUrl, getKeys, getHeaders = () => ({}) }) {
  let token = { value: null, expiresAt: 0 }

  async function renewToken() {
    const { id, secret } = getKeys()
    const answer = await request(label, tokenUrl, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: id,
        client_secret: secret,
        grant_type: 'client_credentials',
      }),
    })
    const expiresAt = Date.now() + answer.expires_in * 1000 - TOKEN_MARGIN_MS
    token = { value: answer.access_token, expiresAt }
  }

  const ask = (url) =>
    request(label, url, { headers: { Authorization: `Bearer ${token.value}`, ...getHeaders() } })

  return async (url) => {
    if (Date.now() >= token.expiresAt) await renewToken()
    try {
      return await ask(url)
    } catch (error) {
      if (error.status !== 401) throw error
      await renewToken()
      return ask(url)
    }
  }
}

/**
 * Ask about many items, a limited number per request
 * @param {string[]} items
 * @param {number} size
 * @param {(batch: string[]) => Promise<Object[]>} ask
 * @returns {Promise<Object[]>} The answers of every request in one list
 */
async function askInBatches(items, size, ask) {
  const results = []
  for (let i = 0; i < items.length; i += size) {
    results.push(...(await ask(items.slice(i, i + size))))
  }
  return results
}

module.exports = { PlatformError, request, createAppClient, askInBatches }
