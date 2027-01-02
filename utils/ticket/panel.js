/**
 * @fileoverview The message that members click to open a ticket. It is drawn from the settings.
 */

const { ButtonStyle, PermissionFlagsBits, RESTJSONErrorCodes } = require('discord.js')
const logger = require('../../logger')
const { isRefusal, wasDeleted } = require('../discordErrors')
const { deletePost, toDiscordEmoji } = require('../discordHelpers')
const { getTicketsAsync, updateTicketsAsync } = require('../guildSettings')
const { runInOrder } = require('../runInOrder')
const { MAX_RUNS, registerJobHandler } = require('../scheduler')
const { UNAVAILABLE, toPlainText, getPermissionProblem } = require('./common')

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

const getPanelChannelProblem = (guild, channelId) =>
  getPermissionProblem(guild, channelId, PANEL_PERMISSIONS)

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

module.exports = { getPanelChannelProblem, renderPanel, syncPanel }
