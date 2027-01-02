/**
 * @fileoverview The buttons of a giveaway: entering, leaving and cancelling.
 */

const { ButtonStyle, MessageFlags } = require('discord.js')
const logger = require('../../logger')
const Giveaway = require('../../models/Giveaway')
const GiveawayEntry = require('../../models/GiveawayEntry')
const { DUPLICATE_KEY, getConnectionStatus } = require('../database')
const { DAY_MS, formatDays } = require('../duration')
const { OPEN, UNAVAILABLE, NOT_A_HOST, ENDED, findGiveaway, mayHost } = require('./common')
const { updatePost } = require('./post')
const { isDrawing, cancel } = require('./actions')

const COUNT_DELAY_MS = 10 * 1000
// Giveaways whose post waits for a new entry count
const waitingForCount = new Set()

/** Show a new entry count, at most once every 10 seconds because of Discord's rate limits */
function updateCountSoon(guild, giveawayId) {
  if (waitingForCount.has(giveawayId)) return
  waitingForCount.add(giveawayId)
  setTimeout(async () => {
    waitingForCount.delete(giveawayId)
    try {
      await updatePost(guild, giveawayId)
    } catch (error) {
      logger.warn(
        { guildId: guild.id, giveawayId, error: error.message },
        'Could not update the entry count of a giveaway'
      )
    }
  }, COUNT_DELAY_MS)
}

/** Explain why a member can't enter, or return undefined */
function getEntryProblem({ member, user }, { requiredRoleId, minAccountDays, minServerDays }) {
  const isYoungerThan = (time, days) => Date.now() - time < days * DAY_MS
  if (requiredRoleId && !member.roles.cache.has(requiredRoleId)) {
    return `You need the <@&${requiredRoleId}> role to enter.`
  }
  if (isYoungerThan(user.createdTimestamp, minAccountDays)) {
    return `Your account must be at least ${formatDays(minAccountDays)} old to enter.`
  }
  if (isYoungerThan(member.joinedTimestamp ?? Date.now(), minServerDays)) {
    return `You must have been in this server for ${formatDays(minServerDays)} to enter.`
  }
}

const withButton = (content, action, label, { id }) => ({
  content,
  components: [
    {
      type: 1,
      components: [
        { type: 2, style: ButtonStyle.Danger, label, custom_id: `giveaway:${action}:${id}` },
      ],
    },
  ],
})

const askToLeave = (giveaway) =>
  withButton(
    "You're already in this giveaway. Do you want to leave it?",
    'leave',
    'Leave giveaway',
    giveaway
  )

const askToCancel = (giveaway) =>
  withButton(
    `This ends **${giveaway.prize}** without a winner. It can't be undone.`,
    'cancel',
    'Cancel giveaway',
    giveaway
  )

/** Whether people can still enter or leave. The bot may not have ended it yet */
const acceptsClicks = (giveaway) =>
  OPEN.includes(giveaway?.status) && giveaway.endsAt > new Date() && !isDrawing(giveaway)

/** What each button does. They return the answer */
const clicks = {
  async enter(interaction, giveaway) {
    const ids = { giveawayId: giveaway._id, userId: interaction.user.id }
    if (await GiveawayEntry.exists(ids)) return askToLeave(giveaway)
    const problem = getEntryProblem(interaction, giveaway)
    if (problem) return { content: problem }
    try {
      await GiveawayEntry.create({ ...ids, deleteAt: giveaway.deleteAt })
    } catch (error) {
      if (error.code === DUPLICATE_KEY) return askToLeave(giveaway)
      throw error
    }
    // It may have ended since it was read, and then nothing would update or count this entry
    if (!acceptsClicks(await Giveaway.findById(giveaway._id))) {
      await GiveawayEntry.deleteOne(ids)
      return { content: ENDED }
    }
    updateCountSoon(interaction.guild, giveaway.id)
    return { content: "You're in this giveaway. Good luck!" }
  },
  async leave({ guild, user }, giveaway) {
    const ids = { giveawayId: giveaway._id, userId: user.id }
    const { deletedCount } = await GiveawayEntry.deleteOne(ids)
    if (deletedCount === 0) return { content: "You're not in this giveaway." }
    updateCountSoon(guild, giveaway.id)
    return { content: 'You left this giveaway.' }
  },
  async cancel({ guild, member }, giveaway) {
    if (!(await mayHost(member))) return { content: NOT_A_HOST }
    const { problem } = await cancel(guild, giveaway)
    return { content: problem ?? `Cancelled **${giveaway.prize}**.` }
  },
}

async function answerClick(interaction, action, giveawayId) {
  const { guild } = interaction
  if (!getConnectionStatus() || !guild.available) return { content: UNAVAILABLE }
  try {
    const giveaway = await findGiveaway(guild.id, giveawayId)
    return acceptsClicks(giveaway)
      ? await clicks[action](interaction, giveaway)
      : { content: ENDED }
  } catch (error) {
    logger.error(
      { guildId: guild.id, giveawayId, action, error: error.message },
      'Error answering a giveaway button'
    )
    return { content: UNAVAILABLE }
  }
}

/**
 * Handle a click on a button
 * @param {import('discord.js').ButtonInteraction} interaction
 * @param {string[]} args - The action and the giveaway ID
 */
async function handleClick(interaction, [action, giveawayId]) {
  // The other buttons are on a private answer, which the new answer replaces
  if (action === 'enter') await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  else await interaction.deferUpdate()
  const answer = await answerClick(interaction, action, giveawayId)
  await interaction.editReply({ components: [], ...answer })
}

module.exports = { askToCancel, handleClick }
