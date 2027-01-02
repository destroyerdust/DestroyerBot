const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Collection, MessageType } = require('discord.js')
const { buildTranscript } = require('../utils/transcript')

const AT = new Date('2027-06-15T12:00:00Z')
const message = (fields) => ({
  url: 'https://discord.com/channels/1/2/3',
  author: { id: '300', username: 'alex', displayName: 'Alex' },
  member: null,
  createdAt: AT,
  editedAt: null,
  system: false,
  type: MessageType.Default,
  cleanContent: '',
  attachments: new Collection(),
  embeds: [],
  stickers: new Collection(),
  messageSnapshots: new Collection(),
  ...fields,
})
const files = (...attachments) => new Collection(attachments.map((file, i) => [String(i), file]))
const build = (messages, maxBytes) => buildTranscript('Ticket #0042: Help', messages, maxBytes)
const single = (fields) => {
  const pages = build([message(fields)])
  assert.equal(pages.length, 1)
  return pages[0]
}

test('a message has its author, time and text', () => {
  const html = single({ cleanContent: 'Hello\nthere', member: { displayName: 'Ally' } })
  assert.match(html, /^<!doctype html>/)
  assert.match(html, /<title>Ticket #0042: Help<\/title>/)
  assert.match(html, /<b>Ally<\/b> \(@alex, 300\)/)
  assert.match(
    html,
    /href="https:\/\/discord\.com\/channels\/1\/2\/3"[^>]*>2027-06-15 12:00:00 UTC</
  )
  assert.match(html, /Hello\nthere/)
  assert.doesNotMatch(html, /edited/)
  assert.match(single({ cleanContent: 'Hello', editedAt: AT }), /edited/)
})

test('everything that a person wrote is escaped', () => {
  const attack = `<script>alert("1")</script><img src=x onerror='alert(1)'>&amp;`
  const html = buildTranscript(attack, [
    message({
      cleanContent: attack,
      author: { id: '300', username: attack, displayName: attack },
      attachments: files({ name: `"><script>.png`, url: `https://cdn.example/"><script>` }),
      embeds: [
        {
          author: { name: attack },
          title: attack,
          description: attack,
          fields: [{ name: attack, value: attack }],
          footer: { text: attack },
        },
      ],
      stickers: files({ name: attack }),
    }),
  ])[0]
  assert.doesNotMatch(html, /<script|<img/i)
  const escaped =
    '&lt;script&gt;alert(&quot;1&quot;)&lt;/script&gt;&lt;img src=x onerror=&#39;alert(1)&#39;&gt;&amp;amp;'
  assert.ok(html.includes(`<title>${escaped}</title>`))
  assert.ok(html.includes(`<b>${escaped}</b>`))
  // The title twice, the author twice, the text, the sticker and six texts of the embed
  assert.equal(html.split(escaped).length - 1, 12)
  assert.ok(html.includes('href="https://cdn.example/&quot;&gt;&lt;script&gt;"'))
})

test('only web links to attachments can be clicked', () => {
  const html = single({
    attachments: files(
      { name: 'a.png', url: 'https://cdn.example/a.png' },
      { name: 'b.png', url: 'javascript:alert(1)' },
      { name: 'c.png', url: 'data:text/html,x' }
    ),
  })
  assert.match(html, /<a href="https:\/\/cdn\.example\/a\.png"[^>]*>a\.png<\/a>/)
  assert.doesNotMatch(html, /javascript:|data:/)
  assert.match(html, /b\.png/)
  assert.match(html, /c\.png/)
})

test('messages without text say what they are', () => {
  const html = single({ system: true, type: MessageType.RecipientAdd })
  assert.match(html, /RecipientAdd/)
  assert.match(single({ stickers: files({ name: 'Wave' }) }), /Sticker: Wave/)
  const forwarded = message({ cleanContent: 'From elsewhere' })
  assert.match(
    single({ messageSnapshots: new Collection([['1', forwarded]]) }),
    /Forwarded[^]*From elsewhere/
  )
})

test('a long transcript is split into files that fit, in order and without gaps', () => {
  const messages = Array.from({ length: 500 }, (_, i) =>
    message({ cleanContent: `Message ${i}. ${'é<'.repeat(50)}` })
  )
  const pages = build(messages, 20_000)
  assert.ok(pages.length > 2)
  for (const [i, page] of pages.entries()) {
    assert.ok(Buffer.byteLength(page) <= 20_000, `file ${i} is too big`)
    assert.match(page, /^<!doctype html>[^]*<\/html>$/)
    assert.ok(page.includes(`Part ${i + 1} of ${pages.length}`))
  }
  const numbers = [...pages.join('').matchAll(/Message (\d+)\./g)].map(([, number]) => +number)
  assert.deepEqual(
    numbers,
    messages.map((_, i) => i)
  )
  assert.doesNotMatch(build(messages)[0], /Part 1/)
})
