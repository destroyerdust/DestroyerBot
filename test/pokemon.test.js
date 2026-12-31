const { test } = require('node:test')
const assert = require('node:assert/strict')

// The real logger loads .env with override and prints to the test output.
const noop = () => {}
require.cache[require.resolve('../logger')] = {
  loaded: true,
  exports: { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop },
}

let card
globalThis.fetch = async (url) => {
  const isList = /\/(series|cards)(\?|$)/.test(String(url))
  return Response.json(isList ? [{ id: card?.id, name: card?.name }] : card)
}
const pokemon = require('../commands/pokemon/pokemon')

async function run(subcommand) {
  let answer
  await pokemon.execute({
    user: { id: 'user', username: 'tester' },
    deferred: true,
    options: { getSubcommand: () => subcommand, getString: () => card.name },
    deferReply: noop,
    editReply: async (payload) => {
      answer = payload
    },
  })
  assert.ok(answer.embeds, `expected a card, got: ${answer.content}`)
  return answer.embeds[0].toJSON()
}

for (const subcommand of ['random', 'search']) {
  test(`/pokemon ${subcommand} shows a card that has no image`, async () => {
    card = { id: `${subcommand}-1`, localId: '1', name: 'Mudkip' }
    const embed = await run(subcommand)
    assert.equal(embed.title, 'Mudkip')
    assert.equal(embed.image, undefined)
  })

  test(`/pokemon ${subcommand} shows the card image when there is one`, async () => {
    const image = 'https://assets.tcgdex.net/en/base/base1/58'
    card = { id: `${subcommand}-2`, localId: '58', name: 'Pikachu', image }
    const embed = await run(subcommand)
    assert.equal(embed.image.url, `${image}/high.webp`)
  })
}
