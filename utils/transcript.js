/**
 * @fileoverview Turns the messages of a ticket into HTML files. Everything in them was written by
 * people, so nothing goes in without `escapeHtml`.
 */

const { MessageType } = require('discord.js')

// Below Discord's limit of 10 MiB for each file
const MAX_BYTES = 8 * 1024 * 1024
const PAGE_BYTES = 1024 // Room for everything around the messages, without the title
const STYLE = `body{max-width:50em;margin:2em auto;padding:0 1em;font:1rem/1.5 system-ui,sans-serif}
article{padding:.75em 0;border-top:1px solid #ccc}
p,blockquote{margin:.25em 0;white-space:pre-wrap;overflow-wrap:anywhere}
blockquote{padding-left:.75em;border-left:3px solid #ccc}
header a{color:#666}`

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (character) => ENTITIES[character])

const formatTime = (date) => `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`

function renderAttachment({ name, url }) {
  const label = escapeHtml(name)
  const isWebLink = /^https?:\/\//i.test(url)
  return `<p>File: ${isWebLink ? `<a href="${escapeHtml(url)}" rel="noreferrer">${label}</a>` : label}</p>`
}

function renderEmbed({ author, title, description, fields, footer }) {
  const lines = [
    author?.name,
    title,
    description,
    ...fields.flatMap(({ name, value }) => [name, value]),
    footer?.text,
  ]
  return `<blockquote>${lines.filter(Boolean).map(escapeHtml).join('\n')}</blockquote>`
}

function renderContent({ attachments, cleanContent, content, embeds, stickers }) {
  // discord.js can't clean a message that was forwarded from a channel the bot doesn't see
  const text = cleanContent ?? content
  return [
    text && `<p>${escapeHtml(text)}</p>`,
    ...embeds.map(renderEmbed),
    ...attachments.map(renderAttachment),
    ...stickers.map(({ name }) => `<p>Sticker: ${escapeHtml(name)}</p>`),
  ]
}

function renderMessage(message) {
  const { author, createdAt, editedAt, member, messageSnapshots, system, type, url } = message
  const name = member?.displayName ?? author.displayName
  const time = `<a href="${escapeHtml(url)}" rel="noreferrer">${formatTime(createdAt)}</a>`
  const parts = [
    `<header><b>${escapeHtml(name)}</b> (@${escapeHtml(author.username)}, ${escapeHtml(author.id)}) ${time}${editedAt ? ' edited' : ''}</header>`,
    system && `<p>(${MessageType[type]})</p>`,
    ...renderContent(message),
    ...messageSnapshots.map(
      (snapshot) => `<p>Forwarded:</p>${renderContent(snapshot).filter(Boolean).join('')}`
    ),
  ]
  return `<article>${parts.filter(Boolean).join('\n')}</article>\n`
}

/** Put the messages in groups that each fit in one file */
function splitArticles(articles, maxBytes) {
  const groups = [[]]
  let size = 0
  for (const article of articles) {
    const bytes = Buffer.byteLength(article)
    if (size + bytes > maxBytes && groups.at(-1).length > 0) {
      groups.push([])
      size = 0
    }
    groups.at(-1).push(article)
    size += bytes
  }
  return groups
}

/**
 * Write the HTML files of a ticket
 * @param {string} title
 * @param {import('discord.js').Message[]} messages - The oldest first
 * @param {number} [maxBytes] - The size limit of one file
 * @returns {string[]} At least one file
 */
function buildTranscript(title, messages, maxBytes = MAX_BYTES) {
  const heading = escapeHtml(title)
  const room = maxBytes - PAGE_BYTES - 2 * Buffer.byteLength(heading)
  const groups = splitArticles(messages.map(renderMessage), room)
  return groups.map((articles, index) => {
    const part = groups.length > 1 ? `<p>Part ${index + 1} of ${groups.length}</p>\n` : ''
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${heading}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${heading}</h1>
${part}${articles.join('')}</body>
</html>`
  })
}

module.exports = { buildTranscript }
