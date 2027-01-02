/**
 * @fileoverview When a stream starts and ends, without Discord or MongoDB.
 * A session is one stream for the members of a server, also if it dropped for a moment.
 */

const TEN_MINUTES_MS = 10 * 60 * 1000

/**
 * Work out what a check changes about a channel
 * @param {Object} channel - A LiveChannel
 * @param {{streamId: string, title: string, game: string, imageUrl: string|null, startedAt: Date}}
 * [stream] - The live stream, if there is one
 * @param {Date} now
 * @returns {Object} The fields to save
 */
function advance(channel, stream, now) {
  const { status, streamId, lastLiveAt, endedAt, lastCheckedAt } = channel
  if (!stream) {
    if (status === 'live') return { status: 'ending', endedAt: now, lastCheckedAt: now }
    const isOver = status === 'ending' && now - endedAt >= TEN_MINUTES_MS
    return { ...(isOver && { status: 'offline', currentStreamId: null }), lastCheckedAt: now }
  }

  const { title, game, imageUrl, startedAt } = stream
  const seen = {
    status: 'live',
    currentStreamId: stream.streamId,
    title,
    game,
    imageUrl,
    endedAt: null,
    lastLiveAt: now,
    lastCheckedAt: now,
  }
  const isSameSession =
    status !== 'offline' &&
    (stream.streamId === streamId || startedAt - lastLiveAt <= TEN_MINUTES_MS)
  if (isSameSession) return seen

  return {
    ...seen,
    streamId: stream.streamId,
    startedAt,
    // Seen offline before, so nobody was told yet, also if it began while the bot was down
    announceUntil: new Date((lastCheckedAt ? now : startedAt).getTime() + TEN_MINUTES_MS),
  }
}

module.exports = { advance }
