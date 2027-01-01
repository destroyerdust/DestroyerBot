/**
 * @fileoverview Private tickets between members and staff. Messages stay in Discord, and the ticket
 * in MongoDB only says what state it is in. Commands, buttons and requests from the web panel all
 * go through `act`, which checks the person and runs one action at a time per ticket.
 */

const {
  ButtonStyle,
  DiscordAPIError,
  PermissionFlagsBits,
  PermissionsBitField,
  RESTJSONErrorCodes,
} = require('discord.js')
const logger = require('../logger')
const { getTicketsAsync, updateTicketsAsync } = require('./guildSettings')
const { deletePost, toDiscordEmoji, wasDeleted } = require('./roleMenu')
const { runInOrder } = require('./runInOrder')
const { MAX_RUNS, registerJobHandler } = require('./scheduler')

const PANEL_JOB_TYPE = 'ticket-panel'
const PANEL_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.CreatePrivateThreads,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.ManageThreads,
]
const TRANSCRIPT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.AttachFiles,
]

const UNAVAILABLE = 'Tickets are unavailable right now. Try again later.'

// Discord understood the request and said no, so trying again won't help. Lower codes are timeouts
const isRefusal = (error) => error instanceof DiscordAPIError && error.code >= 10_000

/** The web panel shows problems as plain text, which can't contain a channel mention */
function toPlainText(guild, text) {
  return text.replace(/<#(\d+)>/g, (mention, id) => {
    const channel = guild.channels.cache.get(id)
    return channel ? `#${channel.name}` : 'that channel'
  })
}

/**
 * Explain why the bot can't use a channel
 * @param {import('discord.js').Guild} guild
 * @param {string} channelId
 * @param {bigint[]} needed - Permissions
 * @returns {string|null}
 */
function getChannelProblem(guild, channelId, needed) {
  const channel = guild.channels.cache.get(channelId)
  if (!channel) return `I can't use <#${channelId}>, because it was deleted.`
  const missing = channel.permissionsFor(guild.members.me).missing(needed)
  if (missing.length === 0) return null
  const names = missing.map((name) => name.replace(/([a-z])([A-Z])/g, '$1 $2'))
  return `I can't use <#${channelId}>, because I need these permissions there: ${names.join(', ')}.`
}

const getPanelChannelProblem = (guild, channelId) =>
  getChannelProblem(guild, channelId, PANEL_PERMISSIONS)

const getTranscriptChannelProblem = (guild, channelId) =>
  getChannelProblem(guild, channelId, TRANSCRIPT_PERMISSIONS)

const withEmoji = ({ emoji }) => emoji && { emoji: toDiscordEmoji(emoji) }

/** Draw the message that members click to open a ticket */
function renderPanel({ types, panelTitle, panelDescription }) {
  const embeds = [
    {
      title: panelTitle,
      ...(panelDescription && { description: panelDescription }),
      color: 0x5865f2,
    },
  ]
  if (types.length === 0) return { embeds, components: [] }
  const [type] = types
  const component =
    types.length === 1
      ? {
          type: 2,
          style: ButtonStyle.Primary,
          label: type.name,
          custom_id: `ticket:open:${type.id}`,
          ...withEmoji(type),
        }
      : {
          type: 3,
          custom_id: 'ticket:open',
          placeholder: 'Pick what your ticket is about',
          options: types.map((option) => ({
            label: option.name,
            value: option.id,
            ...(option.description && { description: option.description }),
            ...withEmoji(option),
          })),
        }
  return { embeds, components: [{ type: 1, components: [component] }] }
}

/** Change the posted panel. Returns false if someone deleted it */
async function editPanel(guild, { channelId, messageId }, settings) {
  const channel = guild.channels.cache.get(channelId)
  if (!channel) return false
  try {
    await channel.messages.edit(messageId, renderPanel(settings))
    return true
  } catch (error) {
    if (wasDeleted(error)) return false
    throw error
  }
}

async function drawPanel(guild, settings) {
  const { types, panelChannelId, panelMessageId, panelPostedChannelId } = settings
  const oldPost = { channelId: panelPostedChannelId, messageId: panelMessageId }
  if (!panelChannelId) {
    await deletePost(guild, oldPost)
    await updateTicketsAsync(guild.id, { panelMessageId: null, panelPostedChannelId: null })
    return {}
  }
  const isHere = panelMessageId && panelPostedChannelId === panelChannelId
  if (isHere && (await editPanel(guild, oldPost, settings))) return { result: 'Updated' }

  if (types.length === 0) {
    return { problem: 'Add a ticket type first with `/ticket-settings type-add`.' }
  }
  const problem = getPanelChannelProblem(guild, panelChannelId)
  if (problem) return { problem }
  const channel = guild.channels.cache.get(panelChannelId)
  const { id: messageId } = await channel.send(renderPanel(settings))
  await updateTicketsAsync(guild.id, {
    panelMessageId: messageId,
    panelPostedChannelId: panelChannelId,
  })
  if (!panelMessageId || isHere) return { result: 'Posted' }
  await deletePost(guild, oldPost)
  return { result: 'Moved' }
}

function explainPanelRefusal(error, channelId) {
  // Everything else in the panel is checked before it is saved
  if (error.code === RESTJSONErrorCodes.InvalidFormBodyOrContentType) {
    return "Discord didn't accept it. Check the emoji of each ticket type."
  }
  return `I can't post the panel in <#${channelId}>. Check my permissions there.`
}

/**
 * Post, move or change the panel, so that it matches the settings. Safe to repeat
 * @param {import('discord.js').Guild} guild
 * @returns {Promise<{result?: 'Posted'|'Moved'|'Updated', problem?: string}>}
 */
function syncPanel(guild) {
  return runInOrder(`ticket panel ${guild.id}`, async () => {
    const settings = await getTicketsAsync(guild.id)
    let answer
    try {
      answer = await drawPanel(guild, settings)
    } catch (error) {
      if (!isRefusal(error)) throw error
      answer = { problem: explainPanelRefusal(error, settings.panelChannelId) }
      logger.warn({ guildId: guild.id, error: error.message }, 'Ticket panel not posted')
    }
    const panelProblem = answer.problem ? toPlainText(guild, answer.problem) : null
    if (panelProblem !== settings.panelProblem) await updateTicketsAsync(guild.id, { panelProblem })
    return answer
  })
}

async function runPanelJob({ guildId, attempts }, client) {
  const guild = client.guilds.cache.get(guildId)
  if (!guild) return
  try {
    await syncPanel(guild)
  } catch (error) {
    if (attempts < MAX_RUNS) throw error
    logger.error({ guildId, error: error.message }, 'The ticket panel could not be posted')
    await updateTicketsAsync(guildId, { panelProblem: UNAVAILABLE })
  }
}

registerJobHandler(PANEL_JOB_TYPE, runPanelJob)

module.exports = {
  UNAVAILABLE,
  getPanelChannelProblem,
  getTranscriptChannelProblem,
  syncPanel,
}
