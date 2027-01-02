/**
 * @fileoverview What an alert says, and whom it pings.
 */

const {
  ButtonStyle,
  ComponentType,
  PermissionFlagsBits,
  TimestampStyles,
  time,
} = require('discord.js')
const { fillPlaceholdersOnce } = require('../discordHelpers')
const { MINUTE_MS } = require('../duration')
const platforms = require('../livePlatforms')

const MAX_END_GAP_MS = 15 * MINUTE_MS
const MAX_MESSAGE_LENGTH = 2000
const MAX_TITLE_LENGTH = 256
const COLOR = 0x5865f2

/**
 * Check that the bot can ping a role
 * @param {import('discord.js').Guild} guild
 * @param {string} roleId
 * @returns {string|null} What is wrong with it, or null
 */
function getPingProblem(guild, roleId) {
  const role = guild.roles.cache.get(roleId)
  if (!role) return 'was deleted'
  const canPing =
    role.mentionable || guild.members.me.permissions.has(PermissionFlagsBits.MentionEveryone)
  return canPing ? null : "can't be pinged without the Mention Everyone permission"
}

/**
 * Write the alert of a live stream
 * @param {Object} channel - A LiveChannel
 * @param {{message: string, roleId: string|null}} settings
 * @returns {Object} The message for Discord
 */
function buildAlert(channel, { message, roleId }) {
  const { platform, name, title, game, imageUrl, startedAt } = channel
  const { label, getUrl } = platforms[platform]
  const url = getUrl(channel)
  const text = fillPlaceholdersOnce(message, { streamer: name, title, game, platform: label, url })
  return {
    content: `${roleId ? `<@&${roleId}> ` : ''}${text}`.slice(0, MAX_MESSAGE_LENGTH),
    embeds: [
      {
        author: { name: `${name} is live on ${label}` },
        title: (title.trim() || name).slice(0, MAX_TITLE_LENGTH),
        url,
        color: COLOR,
        fields: [
          ...(game ? [{ name: 'Category', value: game, inline: true }] : []),
          {
            name: 'Started',
            value: time(startedAt, TimestampStyles.RelativeTime),
            inline: true,
          },
        ],
        ...(imageUrl && { image: { url: imageUrl } }),
      },
    ],
    components: [
      {
        type: ComponentType.ActionRow,
        components: [{ type: ComponentType.Button, style: ButtonStyle.Link, label: 'Watch', url }],
      },
    ],
    // The title comes from the streamer, and must not ping anyone
    allowedMentions: roleId ? { roles: [roleId] } : { parse: [] },
  }
}

function formatLength(ms) {
  const minutes = Math.max(1, Math.round(ms / MINUTE_MS))
  const hours = Math.floor(minutes / 60)
  return [hours && `${hours}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(' ')
}

/**
 * Write what stays of an alert after the stream
 * @param {Object} post - A LivePost
 * @param {Object} channel - Its LiveChannel
 * @param {Object} [session] - The channel while its stream was the one in the post
 */
function buildEndedPost(post, channel, session) {
  const { label, getUrl } = platforms[channel.platform]
  const { startedAt, lastLiveAt, endedAt } = session ?? {}
  // After a longer gap, nobody knows when the stream ended
  const length =
    endedAt && endedAt - lastLiveAt <= MAX_END_GAP_MS ? formatLength(endedAt - startedAt) : null
  return {
    content:
      `${channel.name}'s stream on ${label} has ended.` +
      (length ? ` It was live for ${length}.` : ''),
    embeds: [
      {
        author: { name: `${channel.name} was live on ${label}` },
        title: (post.title.trim() || channel.name).slice(0, MAX_TITLE_LENGTH),
        url: getUrl(channel),
        color: COLOR,
        fields: [
          ...(post.game ? [{ name: 'Category', value: post.game, inline: true }] : []),
          ...(length ? [{ name: 'Length', value: length, inline: true }] : []),
        ],
      },
    ],
    components: [],
    allowedMentions: { parse: [] },
  }
}

const withDefaults = ({ message, roleId }, settings) => ({
  message: message ?? settings.message,
  roleId: roleId ?? settings.roleId,
})

module.exports = { getPingProblem, buildAlert, buildEndedPost, withDefaults }
