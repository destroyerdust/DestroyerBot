/**
 * @fileoverview Opens a ticket: the form, the limit per member and the private thread.
 */

const {
  ButtonStyle,
  ChannelType,
  ComponentType,
  MessageFlags,
  TextInputStyle,
  ThreadAutoArchiveDuration,
} = require('discord.js')
const logger = require('../../logger')
const GuildSettings = require('../../models/GuildSettings')
const Ticket = require('../../models/Ticket')
const { getConnectionStatus } = require('../database')
const { isRefusal } = require('../discordErrors')
const { getTicketsAsync } = require('../guildSettings')
const { runInOrder } = require('../runInOrder')
const { GONE, findThread, withTicket } = require('./actions')
const { UNAVAILABLE, CANT_OPEN, formatNumber, createTextInput } = require('./common')
const { getPanelChannelProblem, renderPanel } = require('./panel')

const getLiveRoleIds = (guild, { staffRoleIds }) =>
  staffRoleIds.filter((roleId) => guild.roles.cache.has(roleId))

/** Check the thread of each ticket, because a deleted one must not keep a member at the limit */
async function findOpenTickets(guild, openerId) {
  const open = []
  for (const ticket of await Ticket.find({ guildId: guild.id, openerId, status: 'open' })) {
    const { problem } = await withTicket(guild, ticket.id, async (current) => {
      await findThread(guild, current)
    })
    if (problem !== GONE) open.push(ticket)
  }
  return open
}

/** Explain why a member can't open a ticket, or return null */
async function getOpenProblem({ channel, guild, user }, { types, maxOpenPerMember }, typeId) {
  const type = types.find(({ id }) => id === typeId)
  if (!type) return 'This kind of ticket is no longer available. Pick another one.'
  if (getLiveRoleIds(guild, type).length === 0) {
    return 'Nobody can answer this kind of ticket right now. Ask an admin to check its staff roles.'
  }
  const isOpen = { guildId: guild.id, openerId: user.id, status: 'open' }
  if ((await Ticket.countDocuments(isOpen)) >= maxOpenPerMember) {
    const open = await findOpenTickets(guild, user.id)
    if (open.length >= maxOpenPerMember) {
      const links = open.map(({ threadId }) => `<#${threadId}>`).join(', ')
      return `You already have ${open.length} open: ${links}.`
    }
  }
  return getPanelChannelProblem(guild, channel.id) && CANT_OPEN
}

/** Show the form, or explain why there is none. Discord allows a form only as the first answer */
async function askForDetails(interaction, [buttonTypeId]) {
  const { guild } = interaction
  const typeId = buttonTypeId ?? interaction.values[0]
  const refuse = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral })
  if (!getConnectionStatus() || !guild.available) return refuse(UNAVAILABLE)
  const settings = await getTicketsAsync(guild.id)
  const problem = await getOpenProblem(interaction, settings, typeId)
  if (problem) await refuse(problem)
  else {
    await interaction.showModal({
      customId: `ticket:form:${typeId}`,
      title: 'Open a ticket',
      components: [
        createTextInput('subject', 'Subject', { style: TextInputStyle.Short, maxLength: 100 }),
        createTextInput('details', 'Details', { style: TextInputStyle.Paragraph, maxLength: 1000 }),
      ],
    })
  }
  if (!buttonTypeId) await clearDropdown(interaction, settings)
}

/** Discord keeps a member's pick until the dropdown is drawn again, and ignores the same pick */
async function clearDropdown({ guild, message }, settings) {
  try {
    await message.edit(renderPanel(settings))
  } catch (error) {
    logger.warn({ guildId: guild.id, error: error.message }, 'Could not redraw the ticket panel')
  }
}

/** Take the next number in one update, so that two tickets never get the same */
async function takeNumber(guildId) {
  const next = { $add: [{ $ifNull: ['$tickets.nextNumber', 1] }, 1] }
  const { tickets } = await GuildSettings.findOneAndUpdate(
    { guildId },
    [{ $set: { 'tickets.nextNumber': next } }],
    { returnDocument: 'after', updatePipeline: true }
  )
  return tickets.nextNumber - 1
}

/** Write the first message. Its mention of the staff roles brings their members into the thread */
function renderFirstMessage({ id, openerId, subject, typeName }, details, roleIds) {
  const createButton = (action, label, style) => ({
    type: ComponentType.Button,
    style,
    label,
    custom_id: `ticket:${action}:${id}`,
  })
  return {
    content: `<@${openerId}>, your ticket is open. ${roleIds.map((roleId) => `<@&${roleId}>`).join(' ')} will answer here.`,
    embeds: [
      {
        title: subject,
        description: details,
        color: 0x5865f2,
        fields: [
          { name: 'Type', value: typeName, inline: true },
          { name: 'Opened by', value: `<@${openerId}>`, inline: true },
        ],
      },
    ],
    components: [
      {
        type: ComponentType.ActionRow,
        components: [
          createButton('close', 'Close', ButtonStyle.Danger),
          createButton('claim', 'Claim', ButtonStyle.Primary),
        ],
      },
    ],
    allowedMentions: { users: [openerId], roles: roleIds },
  }
}

async function createThread(channel, number, user) {
  return channel.threads.create({
    name: `ticket-${formatNumber(number)}-${user.username}`,
    type: ChannelType.PrivateThread,
    invitable: false,
    autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
  })
}

/** Store the ticket, and bring in the member and the staff. If a step fails, undo them all */
async function fillThread({ guild, member, user }, type, { details, number, subject, thread }) {
  const by = { id: user.id, name: member.displayName }
  const now = new Date()
  try {
    const ticket = await Ticket.create({
      guildId: guild.id,
      number,
      typeId: type.id,
      typeName: type.name,
      threadId: thread.id,
      openerId: user.id,
      openerName: by.name,
      subject,
      lastActivityAt: now,
      events: [{ action: 'opened', by, via: 'discord', at: now }],
    })
    await thread.members.add(user.id)
    await thread.send(renderFirstMessage(ticket, details, getLiveRoleIds(guild, type)))
  } catch (error) {
    const undone = await Promise.allSettled([
      Ticket.deleteOne({ threadId: thread.id }),
      thread.delete(),
    ])
    for (const { reason } of undone.filter(({ status }) => status === 'rejected')) {
      logger.warn({ guildId: guild.id, error: reason.message }, 'Could not undo a ticket')
    }
    throw error
  }
}

/**
 * Open a ticket with the answers from the form. One at a time per member, so that two forms can't
 * pass the limit together
 * @returns {Promise<string>} The answer
 */
function openTicket(interaction, typeId) {
  const { channel, fields, guild, user } = interaction
  const subject = fields.getTextInputValue('subject').trim()
  const details = fields.getTextInputValue('details').trim()
  if (!subject || !details) return 'Write a subject and some details.'
  return runInOrder(`ticket opening ${guild.id} ${user.id}`, async () => {
    const settings = await getTicketsAsync(guild.id)
    const problem = await getOpenProblem(interaction, settings, typeId)
    if (problem) return problem
    const type = settings.types.find(({ id }) => id === typeId)
    const number = await takeNumber(guild.id)
    try {
      const thread = await createThread(channel, number, user)
      await fillThread(interaction, type, { details, number, subject, thread })
      return `Your ticket is open: <#${thread.id}>.`
    } catch (error) {
      if (!isRefusal(error)) throw error
      logger.warn({ guildId: guild.id, error: error.message }, 'Could not open a ticket')
      return CANT_OPEN
    }
  })
}

module.exports = { askForDetails, openTicket }
