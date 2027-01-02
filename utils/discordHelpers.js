/**
 * @fileoverview Questions about members, roles, channels and emoji that several features ask Discord.
 * A reason that a function returns is the end of a sentence, such as "the channel was deleted".
 */

const { PermissionFlagsBits, RESTJSONErrorCodes } = require('discord.js')
const logger = require('../logger')
const { wasDeleted } = require('./discordErrors')

const MEMBERS_PER_REQUEST = 100 // Discord's limit
const CANT_GIVE = "I can't give out that role. Move my role above it, or pick another."
const CUSTOM_EMOJI = /^<(a?):(\w{2,32}):(\d{17,20})>$/
const STANDARD_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v')

/**
 * Get a member from Discord, not from the cache
 * @returns {Promise<import('discord.js').GuildMember|null>} Null if they left
 */
async function fetchMember(guild, userId) {
  try {
    return await guild.members.fetch({ user: userId, force: true })
  } catch (error) {
    const gone = [RESTJSONErrorCodes.UnknownMember, RESTJSONErrorCodes.UnknownUser]
    if (gone.includes(error.code)) return null
    throw error
  }
}

/**
 * Get members from Discord, not from the cache
 * @param {import('discord.js').Guild} guild
 * @param {string[]} userIds
 * @returns {Promise<Map<string, import('discord.js').GuildMember>>} Without the ones who left
 */
async function fetchMembers(guild, userIds) {
  const members = new Map()
  for (let i = 0; i < userIds.length; i += MEMBERS_PER_REQUEST) {
    const user = userIds.slice(i, i + MEMBERS_PER_REQUEST)
    for (const [id, member] of await guild.members.fetch({ user })) members.set(id, member)
  }
  return members
}

/**
 * Explain why the bot can't give out a role
 * @param {import('discord.js').Guild} guild
 * @param {string} roleId
 * @returns {string|null} The reason, or null if the role is fine
 */
function getRoleProblem(guild, roleId) {
  const role = guild.roles.cache.get(roleId)
  if (!role) return 'was deleted'
  if (role.id === guild.id) return 'is @everyone'
  if (role.managed) return 'is managed by an integration'
  if (guild.members.me.roles.highest.comparePositionTo(role) <= 0) return 'is not below my role'
  return null
}

/**
 * Explain why the bot can't post in a channel
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').GuildChannel|undefined} channel
 * @returns {string|null} The reason, or null if the channel is fine
 */
function getChannelProblem(guild, channel) {
  if (!channel) return 'was deleted'
  const canPost = channel
    .permissionsFor(guild.members.me)
    ?.has([
      PermissionFlagsBits.ViewChannel,
      channel.isThread()
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages,
    ])
  return canPost ? null : "doesn't let me post"
}

/**
 * Explain why the bot can't post embeds in a channel
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').GuildChannel} [channel]
 * @returns {string|null} The reason, or null if the channel is fine
 */
function getEmbedProblem(guild, channel) {
  const problem = getChannelProblem(guild, channel)
  if (problem) return problem
  const canEmbed = channel.permissionsFor(guild.members.me).has(PermissionFlagsBits.EmbedLinks)
  return canEmbed ? null : "doesn't let me post embeds"
}

/**
 * Delete an old post. A post that stays behind does no harm, so problems are only logged
 * @param {import('discord.js').Guild} guild
 * @param {{channelId: string|null, messageId: string|null}} post
 */
async function deletePost(guild, { channelId, messageId }) {
  if (!messageId) return
  try {
    await guild.channels.cache.get(channelId)?.messages.delete(messageId)
  } catch (error) {
    if (wasDeleted(error)) return
    logger.warn(
      { guildId: guild.id, channelId, messageId, error: error.message },
      'Could not delete an old post'
    )
  }
}

function toDiscordEmoji(emoji) {
  const [, animated, name, id] = emoji.match(CUSTOM_EMOJI) ?? []
  return id ? { id, name, animated: animated === 'a' } : { name: emoji }
}

/**
 * Check that Discord accepts an emoji on a button or in a dropdown
 * @param {import('discord.js').Guild} guild
 * @param {string} emoji
 * @returns {Promise<boolean>}
 */
async function isUsableEmoji(guild, emoji) {
  const { id } = toDiscordEmoji(emoji)
  if (id) {
    try {
      // The cache misses emoji that changed since the bot started, because the bot doesn't get those events
      await guild.emojis.fetch(id, { force: true })
      return true
    } catch (error) {
      if (error.code === RESTJSONErrorCodes.UnknownEmoji) return false
      throw error
    }
  }
  // Some keyboards leave out the last character, which asks for the coloured version
  return [emoji, `${emoji}\uFE0F`].some((text) => STANDARD_EMOJI.test(text))
}

const fillPlaceholdersOnce = (template, values) =>
  template.replace(/\{(\w+)\}/g, (placeholder, key) =>
    Object.hasOwn(values, key) ? values[key] : placeholder
  )

module.exports = {
  CANT_GIVE,
  fetchMember,
  fetchMembers,
  getRoleProblem,
  getChannelProblem,
  getEmbedProblem,
  deletePost,
  toDiscordEmoji,
  isUsableEmoji,
  fillPlaceholdersOnce,
}
