const { askInBatches, createAppClient } = require('./request')

const API_URL = 'https://api.twitch.tv/helix'
const MAX_IDS = 100
const label = 'Twitch'

const getKeys = () => ({
  id: process.env.TWITCH_CLIENT_ID,
  secret: process.env.TWITCH_CLIENT_SECRET,
})
const ask = createAppClient({
  label,
  tokenUrl: 'https://id.twitch.tv/oauth2/token',
  getKeys,
  getHeaders: () => ({ 'Client-Id': getKeys().id }),
})

// A display name in another script is not in the link, so the login is shown instead
const getName = ({ login, display_name: displayName }) =>
  displayName.toLowerCase() === login ? displayName : login

module.exports = {
  label,
  checkEveryMs: 60 * 1000,
  refreshEveryMs: 60 * 60 * 1000,
  isSetUp: () => Boolean(getKeys().id && getKeys().secret),
  getUrl: ({ name }) => `https://www.twitch.tv/${name.toLowerCase()}`,

  async lookUp(login) {
    const { data } = await ask(`${API_URL}/users?${new URLSearchParams({ login })}`)
    return data.length > 0 ? { platformId: data[0].id, name: getName(data[0]) } : null
  },

  async refresh(platformIds) {
    const users = await askInBatches(platformIds, MAX_IDS, async (batch) => {
      const query = new URLSearchParams(batch.map((id) => ['id', id]))
      return (await ask(`${API_URL}/users?${query}`)).data
    })
    return new Map(users.map((user) => [user.id, getName(user)]))
  },

  async check(channels) {
    const platformIds = channels.map(({ platformId }) => platformId)
    const streams = await askInBatches(platformIds, MAX_IDS, async (batch) => {
      // Without "first", an answer stops after 20 streams
      const query = [['first', MAX_IDS], ...batch.map((id) => ['user_id', id])]
      return (await ask(`${API_URL}/streams?${new URLSearchParams(query)}`)).data
    })
    const live = streams.filter(({ type }) => type === 'live')
    return new Map(
      live.map((stream) => [
        stream.user_id,
        {
          streamId: stream.id,
          title: stream.title,
          game: stream.game_name,
          // The link is the same for every stream, so Discord would show the picture of an old one
          imageUrl:
            stream.thumbnail_url &&
            `${stream.thumbnail_url.replace('{width}x{height}', '1280x720')}?stream=${stream.id}`,
          startedAt: new Date(stream.started_at),
        },
      ])
    )
  },
}
