const { askInBatches, createAppClient } = require('./request')

const API_URL = 'https://api.kick.com/public/v1'
const MAX_CHANNELS = 50
const MAX_STREAMS = 100
const label = 'Kick'

const getKeys = () => ({ id: process.env.KICK_CLIENT_ID, secret: process.env.KICK_CLIENT_SECRET })
const ask = createAppClient({ label, tokenUrl: 'https://id.kick.com/oauth/token', getKeys })

module.exports = {
  label,
  checkEveryMs: 60 * 1000,
  refreshEveryMs: 60 * 60 * 1000,
  isSetUp: () => Boolean(getKeys().id && getKeys().secret),
  getUrl: ({ name }) => `https://kick.com/${name}`,

  async lookUp(slug) {
    const { data } = await ask(`${API_URL}/channels?${new URLSearchParams({ slug })}`)
    return data.length > 0
      ? { platformId: String(data[0].broadcaster_user_id), name: data[0].slug }
      : null
  },

  async refresh(platformIds) {
    const channels = await askInBatches(platformIds, MAX_CHANNELS, async (batch) => {
      const query = new URLSearchParams(batch.map((id) => ['broadcaster_user_id', id]))
      return (await ask(`${API_URL}/channels?${query}`)).data
    })
    return new Map(channels.map(({ broadcaster_user_id: id, slug }) => [String(id), slug]))
  },

  async check(channels) {
    const platformIds = channels.map(({ platformId }) => platformId)
    const streams = await askInBatches(platformIds, MAX_STREAMS, async (batch) => {
      const query = new URLSearchParams(batch.map((id) => ['user_id', id]))
      return (await ask(`${API_URL}/users/livestreams?${query}`)).data
    })
    return new Map(
      streams.map((stream) => [
        String(stream.broadcaster_user.id),
        {
          streamId: stream.id,
          title: stream.title,
          game: stream.category?.name ?? '',
          imageUrl: stream.thumbnail,
          startedAt: new Date(stream.started_at),
        },
      ])
    )
  },
}
