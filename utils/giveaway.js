/**
 * @fileoverview Giveaways. The giveaway in MongoDB is the only state: posts are drawn from it and
 * never read back. Every change of its status is one update that checks the old status, so two
 * changes at the same moment can't both happen. The web panel stores a request on the giveaway, and
 * the update that carries it out also clears it.
 */

const { randomInt } = require('node:crypto')
const { ButtonStyle, ChannelType, PermissionFlagsBits, MessageFlags } = require('discord.js')
const { Types, isObjectIdOrHexString } = require('mongoose')
const logger = require('../logger')
const Giveaway = require('../models/Giveaway')
const GiveawayEntry = require('../models/GiveawayEntry')
const { getConnectionStatus } = require('./database')
const { isRefusal, wasDeleted } = require('./discordErrors')
const { getGiveawayAsync } = require('./guildSettings')
const { fetchMembers } = require('./leveling')
const { runInOrder } = require('./runInOrder')
const { MAX_RUNS, cancelJobs, registerJobHandler, scheduleJob } = require('./scheduler')

const END_JOB_TYPE = 'giveaway-end'
const REQUEST_JOB_TYPE = 'giveaway-request'
const RETRY_MS = 60 * 1000
const MAX_BATCH = 100 // Discord's limit for members in one request
const DAY_MS = 24 * 60 * 60 * 1000
const KEEP_MS = 30 * DAY_MS
const COUNT_DELAY_MS = 10 * 1000
const MAX_OPEN = 10
const DUPLICATE_KEY = 11000 // MongoDB's error for a second document with the same unique key
const OPEN = ['starting', 'active']
const POST_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement]
const POST_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.ReadMessageHistory,
]

const UNAVAILABLE = 'Giveaways are unavailable right now. Try again later.'
const STILL_STARTING =
  "Discord didn't answer. I keep trying to post this giveaway, so don't start it again."
const NOT_A_HOST = "You don't have permission to run giveaways."
const ENDED = 'This giveaway has ended.'
const NO_WINNER = 'No valid entries, so there is no winner.'

// Giveaways whose post waits for a new entry count
const waitingForCount = new Set()

// IDs of giveaways whose winners are being drawn. Nobody can enter these any more
const drawing = new Set()

const listMembers = (userIds) => userIds.map((id) => `<@${id}>`).join(', ')
const cantPostIn = (channelId) => `I can't post in <#${channelId}>. Check my permissions there.`
const timestamp = (date, style) => `<t:${Math.floor(date.getTime() / 1000)}:${style}>`
const formatDays = (count) => (count === 1 ? '1 day' : `${count} days`)
const getPostUrl = ({ guildId, channelId, messageId }) =>
  `https://discord.com/channels/${guildId}/${channelId}/${messageId}`

const finishedNow = () => ({ endedAt: new Date(), deleteAt: new Date(Date.now() + KEEP_MS) })

/** Put items in a random order (Fisher-Yates) */
function shuffle(items) {
  const shuffled = [...items]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled
}

/**
 * Find a giveaway by its ID
 * @param {string} guildId
 * @param {string} giveawayId
 * @returns {Promise<Object|null>}
 */
async function findGiveaway(guildId, giveawayId) {
  return isObjectIdOrHexString(giveawayId) ? Giveaway.findOne({ _id: giveawayId, guildId }) : null
}

/**
 * Check if a member can run giveaways
 * @param {import('discord.js').GuildMember} member
 * @returns {Promise<boolean>}
 */
async function mayHost(member) {
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true
  const { hostRoleIds } = await getGiveawayAsync(member.guild.id)
  return member.roles.cache.hasAny(...hostRoleIds)
}

const canPostIn = (channel) => POST_CHANNEL_TYPES.includes(channel.type)

function getPostProblem(guild, channelId) {
  const channel = guild.channels.cache.get(channelId)
  if (channel && canPostIn(channel)) {
    if (channel.permissionsFor(guild.members.me)?.has(POST_PERMISSIONS)) return null
  }
  return cantPostIn(channelId)
}

function describeWinners({ status, winnerCount, winnerIds }) {
  if (OPEN.includes(status)) return String(winnerCount)
  if (status === 'cancelled') return 'This giveaway was cancelled.'
  return listMembers(winnerIds) || NO_WINNER
}

/**
 * Draw the Discord message of a giveaway
 * @param {Object} giveaway
 * @param {number} entryCount
 * @returns {{embeds: Object[], components: Object[], allowedMentions: Object}}
 */
function renderPost(giveaway, entryCount) {
  const { status, description, requiredRoleId, minAccountDays, minServerDays } = giveaway
  const isOpen = OPEN.includes(status)
  const rules = [
    requiredRoleId && `Members with the <@&${requiredRoleId}> role`,
    minAccountDays > 0 && `Accounts that are at least ${formatDays(minAccountDays)} old`,
    minServerDays > 0 && `Members who have been in this server for ${formatDays(minServerDays)}`,
  ].filter(Boolean)
  const fields = [
    isOpen
      ? {
          name: 'Ends',
          value: `${timestamp(giveaway.endsAt, 'F')} (${timestamp(giveaway.endsAt, 'R')})`,
        }
      : { name: 'Ended', value: timestamp(giveaway.endedAt, 'F') },
    { name: 'Host', value: `<@${giveaway.hostId}>`, inline: true },
    { name: 'Entries', value: String(entryCount), inline: true },
    { name: 'Winners', value: describeWinners(giveaway), inline: isOpen },
  ]
  if (isOpen && rules.length > 0) fields.push({ name: 'Who can enter', value: rules.join('\n') })

  const button = {
    type: 2,
    style: ButtonStyle.Primary,
    label: 'Enter',
    custom_id: `giveaway:enter:${giveaway.id}`,
    disabled: !isOpen,
  }
  return {
    embeds: [
      { title: giveaway.prize, ...(description && { description }), color: 0x5865f2, fields },
    ],
    components: [{ type: 1, components: [button] }],
    allowedMentions: { parse: [] },
  }
}

/**
 * Apply a change if the giveaway still matches the filter. Any request from the web panel is done
 * or out of date after that
 * @returns {Promise<Object|null>} The changed giveaway, or null if something else changed it first
 */
function change(filter, changes) {
  return Giveaway.findOneAndUpdate(
    filter,
    { $set: { ...changes, request: null, problem: null } },
    { returnDocument: 'after' }
  )
}

/**
 * Give up on a start or on a request from the web panel
 * @param {import('discord.js').Guild} guild
 * @param {Object} giveaway - As it was before the attempt
 * @param {string} problem
 */
async function refuse(guild, { _id, channelId, request, status }, problem) {
  // Nobody would read the problem, because the host got it as the answer to the command
  if (!request) return Giveaway.deleteOne({ _id, status: 'starting' })
  // The web panel can't show a channel mention
  const name = guild.channels.cache.get(channelId)?.name
  await Giveaway.updateOne(
    { _id, status, 'request.id': request.id },
    {
      $set: {
        problem: problem.replace(`<#${channelId}>`, name ? `#${name}` : 'that channel'),
        request: null,
        ...(status === 'starting' && { status: 'failed', ...finishedNow() }),
      },
    }
  )
}

/** Plan the job that ends a giveaway. If it ended before, the job only updates its post */
function planEnd({ id, guildId }, runAt) {
  return scheduleJob({ type: END_JOB_TYPE, guildId, runAt, data: { giveawayId: id } })
}

async function getStartProblem(guild, { channelId, endsAt }) {
  // The bot was offline for longer than the giveaway
  if (endsAt <= new Date()) {
    return 'The end time passed before I could post this giveaway. Start it again.'
  }
  const open = await Giveaway.countDocuments({ guildId: guild.id, status: { $in: OPEN } })
  // The giveaway itself is already stored, so it counts too
  if (open > MAX_OPEN) return 'This server already has 10 active giveaways. End one first.'
  return getPostProblem(guild, channelId)
}

/**
 * Post a stored giveaway. One at a time per server, so that two can't pass the limit together
 * @param {import('discord.js').Guild} guild
 * @param {string} giveawayId
 * @returns {Promise<{giveaway?: Object, problem?: string}>}
 */
function start(guild, giveawayId) {
  return runInOrder(`giveaway start ${guild.id}`, async () => {
    const giveaway = await findGiveaway(guild.id, giveawayId)
    if (giveaway?.status !== 'starting') return { problem: ENDED }
    const problem = await getStartProblem(guild, giveaway)
    if (problem) {
      await refuse(guild, giveaway, problem)
      return { problem }
    }

    await planEnd(giveaway, giveaway.endsAt)
    const channel = guild.channels.cache.get(giveaway.channelId)
    let message
    try {
      message = await channel.send({
        ...renderPost(giveaway, 0),
        // If Discord got the post but its answer was lost, a retry doesn't post it again
        nonce: giveaway.id,
        enforceNonce: true,
      })
    } catch (error) {
      // Discord may have the post, so the giveaway stays and the start is tried again
      if (!isRefusal(error)) throw error
      const problem = cantPostIn(giveaway.channelId)
      await refuse(guild, giveaway, problem)
      logger.warn({ guildId: guild.id, giveawayId, error: error.message }, 'Giveaway not posted')
      return { problem }
    }
    const filter = { _id: giveaway._id, status: 'starting' }
    const started = await change(filter, { status: 'active', messageId: message.id })
    return started ? { giveaway: started } : { problem: ENDED }
  })
}

/**
 * Store a giveaway and post it
 * @param {import('discord.js').Guild} guild
 * @param {Object} fields - The fields of models/Giveaway.js that the host picked
 * @returns {Promise<{giveaway?: Object, problem?: string}>}
 */
async function create(guild, fields) {
  const deleteAt = new Date(fields.endsAt.getTime() + KEEP_MS)
  const giveaway = await Giveaway.create({ ...fields, guildId: guild.id, deleteAt })
  let result = { problem: STILL_STARTING }
  await runOrRetry(giveaway, async () => {
    result = await start(guild, giveaway.id)
  })
  return result
}

async function drawPost(guild, giveaway) {
  const channel = guild.channels.cache.get(giveaway.channelId)
  const entryCount = await GiveawayEntry.countDocuments({ giveawayId: giveaway._id })
  try {
    await channel?.messages.edit(giveaway.messageId, renderPost(giveaway, entryCount))
  } catch (error) {
    if (!isRefusal(error)) throw error
    if (wasDeleted(error)) return
    logger.warn(
      { guildId: guild.id, giveawayId: giveaway.id, error: error.message },
      'Could not update the post of a giveaway'
    )
  }
}

async function announceWinners(guild, { id, announcement, channelId, prize }) {
  const { isReroll, nonce, userIds } = announcement
  const warn = (error) =>
    logger.warn(
      { guildId: guild.id, giveawayId: id, error },
      'Could not announce the winners of a giveaway'
    )
  const channel = guild.channels.cache.get(channelId)
  if (!channel) return warn('The channel was deleted')
  try {
    await channel.send({
      content: `${isReroll ? 'There was a reroll. ' : ''}Congratulations ${listMembers(userIds)}! You won **${prize}**.`,
      allowedMentions: { users: [...userIds] },
      // If Discord got it but its answer was lost, a retry doesn't ping again
      nonce,
      enforceNonce: true,
    })
  } catch (error) {
    if (!isRefusal(error)) throw error
    warn(error.message)
  }
}

async function sendDms(guild, giveaway, userIds) {
  const { dmWinners } = await getGiveawayAsync(guild.id)
  if (!dmWinners) return
  for (const userId of userIds) {
    try {
      await guild.client.users.send(userId, {
        content: `You won **${giveaway.prize}** in ${guild.name}! ${getPostUrl(giveaway)}`,
        allowedMentions: { parse: [] },
      })
    } catch (error) {
      // Most often the member allows no DMs. The ping in the channel is the main notice
      logger.info({ guildId: guild.id, giveawayId: giveaway.id, error: error.message }, 'DM failed')
    }
  }
}

/**
 * Draw the post of a giveaway again, and tell winners who were not told yet. Safe to repeat
 * @param {import('discord.js').Guild} guild
 * @param {string} giveawayId
 */
function updatePost(guild, giveawayId) {
  // In order and read inside, so an old entry count never replaces a newer state
  return runInOrder(`giveaway post ${giveawayId}`, async () => {
    const giveaway = await findGiveaway(guild.id, giveawayId)
    if (!giveaway?.messageId) return
    await drawPost(guild, giveaway)
    if (!giveaway.announcement) return

    const { nonce, userIds } = giveaway.announcement
    await announceWinners(guild, giveaway)
    await Giveaway.updateOne(
      { _id: giveaway._id, 'announcement.nonce': nonce },
      { $set: { announcement: null } }
    )
    await sendDms(guild, giveaway, userIds)
  })
}

/** Run a task for a stored giveaway. If it fails, the end job finishes the work later */
async function runOrRetry(giveaway, task) {
  try {
    await task()
  } catch (error) {
    logger.warn(
      { guildId: giveaway.guildId, giveawayId: giveaway.id, error: error.message },
      'Could not finish a giveaway, trying again in a minute'
    )
    await planEnd(giveaway, new Date(Date.now() + RETRY_MS))
  }
}

async function hasPost(guild, { channelId, messageId }) {
  const channel = guild.channels.cache.get(channelId)
  if (!channel) return false
  try {
    await channel.messages.fetch({ message: messageId, force: true })
    return true
  } catch (error) {
    if (!isRefusal(error)) throw error
    return !wasDeleted(error)
  }
}

/**
 * Pick random members who entered in time, are still in the server and still have the required role
 * @returns {Promise<string[]>} Fewer than `count` if there are not enough
 */
async function pickWinners(guild, giveaway, count, excludedIds = []) {
  const { _id: giveawayId, endedAt, endsAt, requiredRoleId } = giveaway
  const entries = await GiveawayEntry.find(
    {
      giveawayId,
      userId: { $nin: excludedIds },
      enteredAt: { $lte: new Date(Math.min(endsAt, endedAt ?? Date.now())) },
    },
    'userId'
  ).lean()
  const left = shuffle(entries.map(({ userId }) => userId))
  const winnerIds = []
  while (winnerIds.length < count && left.length > 0) {
    const batch = left.splice(0, MAX_BATCH)
    // Asked from Discord, because members can leave or lose the role while the bot is offline
    const members = await fetchMembers(guild, batch)
    const isValid = (member) =>
      member && !member.user.bot && (!requiredRoleId || member.roles.cache.has(requiredRoleId))
    winnerIds.push(...batch.filter((id) => isValid(members.get(id))))
  }
  return winnerIds.slice(0, count)
}

const createAnnouncement = (userIds, isReroll) => ({
  nonce: String(new Types.ObjectId()),
  isReroll,
  userIds,
})

/** Do what follows from the end of a giveaway. Safe to repeat */
async function showEnd(guild, { _id, id, deleteAt }) {
  await GiveawayEntry.updateMany({ giveawayId: _id }, { $set: { deleteAt } })
  await updatePost(guild, id)
}

/** Save the end of an active giveaway, and show it */
async function finish(guild, giveaway, changes) {
  const filter = { _id: giveaway._id, status: 'active' }
  const finished = await change(filter, { ...changes, ...finishedNow() })
  if (!finished) return { problem: ENDED }
  await runOrRetry(finished, () => showEnd(guild, finished))
  return { giveaway: finished }
}

/**
 * End a giveaway and pick its winners
 * @param {import('discord.js').Guild} guild
 * @param {Object} giveaway
 * @returns {Promise<{giveaway?: Object, problem?: string, wasPostDeleted?: boolean}>}
 */
async function end(guild, giveaway) {
  if (giveaway.status !== 'active') return { problem: ENDED }
  drawing.add(giveaway.id)
  try {
    return await drawAndFinish(guild, giveaway)
  } finally {
    drawing.delete(giveaway.id)
  }
}

async function drawAndFinish(guild, giveaway) {
  const wasPostDeleted = !(await hasPost(guild, giveaway))
  const winnerIds = wasPostDeleted ? [] : await pickWinners(guild, giveaway, giveaway.winnerCount)
  const result = await finish(guild, giveaway, {
    status: 'ended',
    winnerIds,
    announcement: winnerIds.length > 0 ? createAnnouncement(winnerIds, false) : null,
  })
  if (result.giveaway && wasPostDeleted) {
    logger.warn(
      { guildId: guild.id, giveawayId: giveaway.id },
      'A giveaway ended without winners, because its post was deleted'
    )
  }
  return { ...result, wasPostDeleted }
}

/**
 * End a giveaway without winners
 * @param {import('discord.js').Guild} guild
 * @param {Object} giveaway
 * @returns {Promise<{giveaway?: Object, problem?: string}>}
 */
const cancel = (guild, giveaway) => finish(guild, giveaway, { status: 'cancelled' })

/**
 * Replace one winner, or all of them
 * @param {import('discord.js').Guild} guild
 * @param {Object} giveaway
 * @param {string|null} [userId] - The winner to replace, or nothing for all of them
 * @returns {Promise<{giveaway?: Object, problem?: string}>}
 */
async function reroll(guild, giveaway, userId) {
  const { status, pastWinnerIds, winnerCount } = giveaway
  if (OPEN.includes(status)) return { problem: 'This giveaway is still running. End it first.' }
  if (status !== 'ended') return { problem: 'This giveaway has no winners to replace.' }
  const winnerIds = [...giveaway.winnerIds]
  if (userId && !winnerIds.includes(userId)) {
    return { problem: "That member isn't a current winner of this giveaway." }
  }
  const problem = getPostProblem(guild, giveaway.channelId)
  if (problem) return { problem }

  // The new announcement would replace one that was not sent yet
  if (giveaway.announcement) await updatePost(guild, giveaway.id)
  const count = userId ? 1 : winnerCount
  const newIds = await pickWinners(guild, giveaway, count, [...winnerIds, ...pastWinnerIds])
  if (newIds.length === 0) return { problem: 'There are no other valid entries to pick from.' }

  const replacedIds = userId ? [userId] : winnerIds
  const changed = await change(
    { _id: giveaway._id, status, winnerIds, announcement: null },
    {
      winnerIds: userId ? winnerIds.map((id) => (id === userId ? newIds[0] : id)) : newIds,
      pastWinnerIds: [...pastWinnerIds, ...replacedIds],
      announcement: createAnnouncement(newIds, true),
    }
  )
  if (!changed) return { problem: 'Someone else just changed this giveaway. Try again.' }
  await runOrRetry(changed, () => updatePost(guild, changed.id))
  return { giveaway: changed, newIds }
}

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
  OPEN.includes(giveaway?.status) && giveaway.endsAt > new Date() && !drawing.has(giveaway.id)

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

async function runEndJob({ guildId, data: { giveawayId } }, client) {
  const guild = client.guilds.cache.get(guildId)
  const giveaway = guild && (await findGiveaway(guildId, giveawayId))
  if (!giveaway) return
  await runOrRetry(giveaway, async () => {
    if (giveaway.status === 'starting') await start(guild, giveawayId)
    else if (giveaway.status !== 'active') await showEnd(guild, giveaway)
    else if (giveaway.endsAt <= new Date()) await end(guild, giveaway)
    else await updatePost(guild, giveawayId)
  })
}

const requests = {
  start: (guild, { id }) => start(guild, id),
  end,
  cancel,
  reroll: (guild, giveaway) => reroll(guild, giveaway, giveaway.request.userId),
}

/** Do what the web panel asked for. Without a request it was done before, or is out of date */
async function runRequest({ guildId, attempts, data: { giveawayId } }, client) {
  const guild = client.guilds.cache.get(guildId)
  const giveaway = guild && (await findGiveaway(guildId, giveawayId))
  if (!giveaway?.request) return
  let problem
  try {
    ;({ problem } = await requests[giveaway.request.action](guild, giveaway))
  } catch (error) {
    if (attempts < MAX_RUNS) throw error
    logger.error(
      { guildId, giveawayId, action: giveaway.request.action, error: error.message },
      'A giveaway request from the web panel failed'
    )
    problem = UNAVAILABLE
  }
  if (problem) await refuse(guild, giveaway, problem)
}

/**
 * Cancel the giveaways of a server that the bot left
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: { $in: [END_JOB_TYPE, REQUEST_JOB_TYPE] }, guildId })
  const isOpen = { guildId, status: { $in: OPEN } }
  const giveawayIds = await Giveaway.distinct('_id', isOpen)
  const finished = finishedNow()
  await Giveaway.updateMany(isOpen, { $set: { status: 'cancelled', ...finished } })
  await Giveaway.updateMany({ guildId }, { $set: { request: null, announcement: null } })
  await GiveawayEntry.updateMany(
    { giveawayId: { $in: giveawayIds } },
    { $set: { deleteAt: finished.deleteAt } }
  )
}

/**
 * Plan the work that a crash or a removed bot left behind. The jobs wait for servers that are
 * unavailable
 * @param {import('discord.js').Client} client
 */
async function catchUp(client) {
  if (!getConnectionStatus()) return
  const unfinished = await Giveaway.find({
    $or: [
      { status: { $in: OPEN } },
      { request: { $ne: null } },
      { announcement: { $ne: null } },
      // The bot may have stopped before it updated the post
      { endedAt: { $gte: new Date(Date.now() - DAY_MS) } },
    ],
  })
  for (const giveaway of unfinished) {
    const { id, guildId, endsAt, request, status } = giveaway
    if (!client.guilds.cache.has(guildId)) {
      await handleGuildRemoved(guildId)
      continue
    }
    const data = { giveawayId: id }
    await cancelJobs({
      type: { $in: [END_JOB_TYPE, REQUEST_JOB_TYPE] },
      guildId,
      'data.giveawayId': id,
    })
    const now = new Date()
    if (request) await scheduleJob({ type: REQUEST_JOB_TYPE, guildId, runAt: now, data })
    await planEnd(giveaway, now)
    if (OPEN.includes(status) && endsAt > now) await planEnd(giveaway, endsAt)
  }
}

registerJobHandler(END_JOB_TYPE, runEndJob)
registerJobHandler(REQUEST_JOB_TYPE, runRequest)

module.exports = {
  UNAVAILABLE,
  NOT_A_HOST,
  ENDED,
  NO_WINNER,
  listMembers,
  timestamp,
  getPostUrl,
  shuffle,
  findGiveaway,
  mayHost,
  canPostIn,
  create,
  end,
  reroll,
  askToCancel,
  handleClick,
  handleGuildRemoved,
  catchUp,
}
