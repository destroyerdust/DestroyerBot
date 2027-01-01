const { getNextDate, getPostTime, getToday } = require('../birthdayDates')
const { PlatformError, askInBatches, request } = require('./request')

const API_URL = 'https://www.googleapis.com/youtube/v3'
const MAX_IDS = 50
const NEWEST_UPLOADS = 3
const QUOTA_TIMEZONE = 'America/Los_Angeles'
const label = 'YouTube'

function getNextMidnight() {
  const now = new Date()
  const tomorrow = getNextDate(QUOTA_TIMEZONE, getToday(QUOTA_TIMEZONE, now), now)
  return getPostTime(tomorrow, { hour: 0, timezone: QUOTA_TIMEZONE })
}

async function ask(resource, params) {
  const query = new URLSearchParams({ ...params, key: process.env.YOUTUBE_API_KEY })
  try {
    return (await request(label, `${API_URL}/${resource}?${query}`)).items ?? []
  } catch (error) {
    if (error.reason !== 'quotaExceeded') throw error
    throw new PlatformError("YouTube's daily limit is reached", {
      status: error.status,
      retryAfterMs: getNextMidnight() - Date.now(),
    })
  }
}

async function getNewestVideoIds(platformId) {
  try {
    const items = await ask('playlistItems', {
      part: 'contentDetails',
      // The playlist with every upload. Made from the ID, so that it needs no request and no field
      playlistId: platformId.replace(/^UC/, 'UU'),
      maxResults: NEWEST_UPLOADS,
    })
    return items.map(({ contentDetails }) => contentDetails.videoId)
  } catch (error) {
    // A channel without uploads has no playlist
    if (error.status === 404) return []
    throw error
  }
}

// An active Premiere is "live" too, but has no duration
const isLive = ({ snippet, contentDetails, liveStreamingDetails }) =>
  snippet.liveBroadcastContent === 'live' &&
  contentDetails.duration &&
  liveStreamingDetails?.actualStartTime

// The next scheduled stream of each channel
// shortcut: forgotten when the bot restarts. Store it on LiveChannel if streams are still missed
const scheduledIds = new Map()

/** Remember the scheduled stream that starts first. One per channel, because requests are limited */
function rememberScheduled(channels, videos) {
  for (const { platformId } of channels) scheduledIds.delete(platformId)
  const getStart = ({ liveStreamingDetails }) =>
    Date.parse(liveStreamingDetails?.scheduledStartTime)
  const scheduled = videos
    .filter(({ snippet }) => snippet.liveBroadcastContent === 'upcoming')
    .sort((a, b) => getStart(b) - getStart(a))
  for (const { id, snippet } of scheduled) scheduledIds.set(snippet.channelId, id)
}

module.exports = {
  label,
  checkEveryMs: 5 * 60 * 1000,
  refreshEveryMs: 6 * 60 * 60 * 1000,
  isSetUp: () => Boolean(process.env.YOUTUBE_API_KEY),
  // Each channel uses 288 of the 10,000 requests a day
  getMaxChannels: () => Number(process.env.YOUTUBE_MAX_CHANNELS) || 30,
  // Stays right when a stream drops and returns as another video
  getUrl: ({ platformId }) => `https://www.youtube.com/channel/${platformId}/live`,

  async lookUp(name) {
    const [channel] = await ask('channels', {
      part: 'snippet',
      [name.startsWith('@') ? 'forHandle' : 'id']: name,
    })
    return channel ? { platformId: channel.id, name: channel.snippet.title } : null
  },

  async refresh(platformIds) {
    const channels = await askInBatches(platformIds, MAX_IDS, (batch) =>
      ask('channels', { part: 'snippet', id: batch.join(','), maxResults: MAX_IDS })
    )
    return new Map(channels.map(({ id, snippet }) => [id, snippet.title]))
  },

  async check(channels) {
    // Newer uploads can push a live or scheduled stream out of the newest ones
    const knownIds = channels.map(({ currentStreamId }) => currentStreamId).filter(Boolean)
    const scheduled = channels.map(({ platformId }) => scheduledIds.get(platformId)).filter(Boolean)
    const videoIds = new Set([...knownIds, ...scheduled])
    for (const { platformId } of channels) {
      for (const id of await getNewestVideoIds(platformId)) videoIds.add(id)
    }
    const videos = await askInBatches([...videoIds], MAX_IDS, (batch) =>
      ask('videos', { part: 'snippet,contentDetails,liveStreamingDetails', id: batch.join(',') })
    )

    rememberScheduled(channels, videos)

    const live = new Map()
    for (const video of videos.filter(isLive)) {
      const { channelId, title, thumbnails } = video.snippet
      if (live.has(channelId) && !knownIds.includes(video.id)) continue
      live.set(channelId, {
        streamId: video.id,
        title,
        game: '',
        imageUrl: (thumbnails.maxres ?? thumbnails.high)?.url ?? null,
        startedAt: new Date(video.liveStreamingDetails.actualStartTime),
      })
    }
    return live
  },
}
