/**
 * @fileoverview Turns the name or link that an admin enters into the form the settings store.
 * The web panel has a copy. test/fixtures/streamerNames.json is identical in both repos.
 */

const ONLY_NAME = /^\/([^/]+)\/?$/

const RULES = {
  twitch: {
    hosts: ['twitch.tv', 'www.twitch.tv', 'm.twitch.tv'],
    path: ONLY_NAME,
    otherPages: ['directory', 'videos'],
    normalize: (text) => text.replace(/^@/, '').toLowerCase(),
    valid: /^[a-z0-9_]{2,25}$/,
  },
  kick: {
    hosts: ['kick.com', 'www.kick.com'],
    path: ONLY_NAME,
    otherPages: ['browse', 'categories', 'following'],
    normalize: (text) => text.replace(/^@/, '').toLowerCase(),
    valid: /^[a-z0-9_-]{1,25}$/,
  },
  youtube: {
    hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com'],
    path: /^\/(?:channel\/(?=UC[\w-]{22}(?:\/|$))|(?=@))([^/]+)/,
    otherPages: [],
    // Channel IDs are case-sensitive, handles are not
    normalize: (text) =>
      /^UC[\w-]{22}$/.test(text) ? text : `@${text.replace(/^@/, '').toLowerCase()}`,
    valid: /^(?:UC[\w-]{22}|@[\p{L}\p{M}\p{N}_.·-]{3,30})$/u,
  },
}

function readLink(text, { hosts, path, otherPages }) {
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
    const name = decodeURIComponent(url.pathname).match(path)?.[1]
    return hosts.includes(url.hostname) && !otherPages.includes(name) ? name : null
  } catch {
    return null
  }
}

/**
 * Read a streamer's name or link
 * @param {string} platform
 * @param {string} input
 * @returns {string|null} The name as the settings store it, or null if it can't be one
 */
function parseStreamer(platform, input) {
  const rules = RULES[platform]
  const text = input.trim()
  const found = rules && text.includes('/') ? readLink(text, rules) : text
  if (!rules || !found) return null
  const name = rules.normalize(found)
  return rules.valid.test(name) ? name : null
}

module.exports = { parseStreamer }
