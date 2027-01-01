/**
 * @fileoverview Menus that let members pick their own roles. The menu in MongoDB is the only state:
 * posts are drawn from it, and every click reads it again. The web panel edits the same menus.
 */

const { MessageFlags, PermissionFlagsBits, RESTJSONErrorCodes } = require('discord.js')
const { isObjectIdOrHexString } = require('mongoose')
const logger = require('../logger')
const RoleMenu = require('../models/RoleMenu')
const { fetchMember, getRoleProblem } = require('./autorole')
const { getConnectionStatus } = require('./database')
const { runInOrder } = require('./runInOrder')
const { cancelJobs, findJobs, registerJobHandler, scheduleJob } = require('./scheduler')

const JOB_TYPE = 'rolemenu-cleanup'
const CLEANUP_DELAY_MS = 30 * 24 * 60 * 60 * 1000

const UNAVAILABLE = 'Role menus are unavailable right now. Try again later.'
const CANT_GIVE = "I can't give out that role. Move my role above it, or pick another."
const CUSTOM_EMOJI = /^<(a?):(\w{2,32}):(\d{17,20})>$/
const STANDARD_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v')

const mention = (roleId) => `<@&${roleId}>`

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

/**
 * Draw the Discord message of a menu. The web panel's api/_lib/roleMenu.js must draw the same message:
 * test/fixtures/roleMenuMessages.json is identical in both repos
 * @param {Object} menu
 * @returns {{embeds: Object[], components: Object[]}} The message, as Discord's API expects it
 */
function renderMenu({ id, title, description, style, mode, roles }) {
  const embeds = [{ title, ...(description && { description }), color: 0x5865f2 }]
  if (roles.length === 0) return { embeds, components: [] }

  const withEmoji = ({ emoji }) => emoji && { emoji: toDiscordEmoji(emoji) }
  if (style === 'dropdown') {
    const dropdown = {
      type: 3,
      custom_id: `rolemenu:${id}`,
      placeholder: `Pick ${mode === 'one' ? 'a role' : 'roles'} to add or remove`,
      min_values: 1,
      max_values: mode === 'one' ? 1 : roles.length,
      options: roles.map((role) => ({ label: role.label, value: role.roleId, ...withEmoji(role) })),
    }
    return { embeds, components: [{ type: 1, components: [dropdown] }] }
  }

  const buttons = roles.map((role) => ({
    type: 2,
    style: 2,
    label: role.label,
    custom_id: `rolemenu:${id}:${role.roleId}`,
    ...withEmoji(role),
  }))
  const rows = []
  while (buttons.length > 0) rows.push({ type: 1, components: buttons.splice(0, 5) })
  return { embeds, components: rows }
}

/**
 * Work out which roles a click changes
 * @param {{mode: string, menuRoleIds: string[], pickedIds: string[], heldIds: string[]}} click
 * @returns {{remove: string[], add: string[]}}
 */
function planRoleChange({ mode, menuRoleIds, pickedIds, heldIds }) {
  const isHeld = (id) => heldIds.includes(id)
  if (mode === 'several') {
    return { remove: pickedIds.filter(isHeld), add: pickedIds.filter((id) => !isHeld(id)) }
  }
  // Clearing every role of the menu also fixes members who had several before the menu was limited to one
  const [picked] = pickedIds
  return { remove: menuRoleIds.filter(isHeld), add: isHeld(picked) ? [] : [picked] }
}

/**
 * Find a menu by its ID
 * @param {string} guildId
 * @param {string} menuId
 * @returns {Promise<Object|null>}
 */
async function findMenu(guildId, menuId) {
  return isObjectIdOrHexString(menuId) ? RoleMenu.findOne({ _id: menuId, guildId }) : null
}

/**
 * Change the member's roles
 * @returns {Promise<{content: string, redraw?: boolean}>} The answer, and whether the post is outdated
 */
async function applyClick(interaction, menuId, pickedIds) {
  const { guild, user } = interaction
  // During a Discord outage the role list is empty, and every role would look deleted
  if (!getConnectionStatus() || !guild.available) return { content: UNAVAILABLE }

  let menu
  try {
    menu = await findMenu(guild.id, menuId)
  } catch (error) {
    logger.error({ guildId: guild.id, menuId, error: error.message }, 'Could not load a role menu')
    return { content: UNAVAILABLE }
  }
  if (!menu) return { content: 'This menu is no longer active.' }

  const member = await fetchMember(guild, user.id)
  const { requiredRoleId } = menu
  if (requiredRoleId && !member.roles.cache.has(requiredRoleId)) {
    return { content: `You need the ${mention(requiredRoleId)} role to use this menu.` }
  }

  const menuRoleIds = menu.roles.map(({ roleId }) => roleId)
  if (pickedIds.some((id) => !menuRoleIds.includes(id))) {
    return { content: 'That role is no longer in this menu.', redraw: true }
  }
  if (pickedIds.some((id) => !guild.roles.cache.has(id))) {
    await saveWithoutDeletedRoles(guild, menu)
    return { content: 'That role no longer exists.', redraw: true }
  }

  const { remove, add } = planRoleChange({
    mode: menu.mode,
    menuRoleIds,
    pickedIds,
    heldIds: [...member.roles.cache.keys()],
  })
  // Before the first change, so a role the bot can't take away never leaves the member with two
  if ([...remove, ...add].some((id) => getRoleProblem(guild, id))) return { content: CANT_GIVE }

  try {
    // One role per request, because a full role list can undo a change made at the same moment
    for (const id of remove) await member.roles.remove(id, 'Role menu')
    for (const id of add) await member.roles.add(id, 'Role menu')
  } catch (error) {
    if (error.code !== RESTJSONErrorCodes.MissingPermissions) throw error
    return { content: CANT_GIVE }
  }

  const list = (ids) => ids.map(mention).join(', ')
  const changes = [
    add.length > 0 && `Added ${list(add)}.`,
    remove.length > 0 && `Removed ${list(remove)}.`,
  ]
  return { content: changes.filter(Boolean).join(' ') }
}

/**
 * Take roles that no longer exist out of a menu, without saving it
 * @param {import('discord.js').Guild} guild
 * @param {Object} menu
 */
function dropDeletedRoles(guild, menu) {
  menu.roles = menu.roles.filter(({ roleId }) => guild.roles.cache.has(roleId))
}

async function saveWithoutDeletedRoles(guild, menu) {
  dropDeletedRoles(guild, menu)
  try {
    await menu.save()
  } catch (error) {
    // An admin changed the menu at this moment. The next click tries again
    if (error.name !== 'VersionError') throw error
  }
}

async function redrawPost(interaction, menuId) {
  const guildId = interaction.guild.id
  try {
    // An admin may have changed the menu since the click read it
    const menu = await findMenu(guildId, menuId)
    if (menu) await interaction.editReply(renderMenu(menu))
  } catch (error) {
    logger.warn({ guildId, menuId, error: error.message }, 'Could not redraw a role menu')
  }
}

/**
 * Handle a click on a button or a choice in a dropdown
 * @param {import('discord.js').MessageComponentInteraction} interaction
 * @param {string[]} args - The menu ID, and the role ID for buttons
 */
async function handleClick(interaction, [menuId, roleId]) {
  const { guild, user } = interaction
  await interaction.deferUpdate()
  const pickedIds = interaction.isStringSelectMenu() ? interaction.values : [roleId]

  // Discord keeps a member's last choice selected until the dropdown is drawn again
  let redraw = interaction.isStringSelectMenu()
  try {
    const answer = await runInOrder(`role menu click ${guild.id} ${user.id}`, () =>
      applyClick(interaction, menuId, pickedIds)
    )
    redraw ||= answer.redraw
    await interaction.followUp({
      content: answer.content,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    })
  } finally {
    if (redraw && getConnectionStatus()) await redrawPost(interaction, menuId)
  }
}

/**
 * Check that the bot can post menus in a channel
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').GuildTextBasedChannel} [channel]
 * @returns {boolean}
 */
function canPostIn(guild, channel) {
  const needed = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ]
  return Boolean(channel?.permissionsFor(guild.members.me)?.has(needed))
}

const wasDeleted = ({ code }) =>
  [RESTJSONErrorCodes.UnknownMessage, RESTJSONErrorCodes.UnknownChannel].includes(code)

/**
 * Delete the post of a menu. A post that stays behind does no harm, so problems are only logged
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
      'Could not delete the post of a role menu'
    )
  }
}

/**
 * Post a menu, or move it if it is already posted
 * @param {Object} menu
 * @param {import('discord.js').GuildTextBasedChannel} channel
 */
async function publish(menu, channel) {
  const oldPost = { channelId: menu.channelId, messageId: menu.messageId }
  const { id: messageId } = await channel.send(renderMenu(menu))
  const newPost = { channelId: channel.id, messageId }
  try {
    await menu.set(newPost).save()
  } catch (error) {
    await deletePost(channel.guild, newPost)
    throw error
  }
  await deletePost(channel.guild, oldPost)
}

/**
 * Update the post of a menu after a change
 * @param {import('discord.js').Guild} guild
 * @param {Object} menu
 * @returns {Promise<'not posted'|'updated'|'deleted'>} 'deleted' if someone deleted the post by hand
 */
async function syncPost(guild, menu) {
  if (!menu.messageId) return 'not posted'
  const channel = guild.channels.cache.get(menu.channelId)
  try {
    if (channel) {
      await channel.messages.edit(menu.messageId, renderMenu(menu))
      return 'updated'
    }
  } catch (error) {
    if (!wasDeleted(error)) throw error
  }
  await menu.set({ channelId: null, messageId: null }).save()
  return 'deleted'
}

/**
 * Plan to delete a server's menus 30 days after the bot left
 * @param {string} guildId
 */
async function handleGuildRemoved(guildId) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: JOB_TYPE, guildId })
  if (!(await RoleMenu.exists({ guildId }))) return
  await scheduleJob({
    type: JOB_TYPE,
    guildId,
    runAt: new Date(Date.now() + CLEANUP_DELAY_MS),
  })
}

/**
 * Keep the menus of a server that the bot returned to
 * @param {string} guildId
 */
async function handleGuildJoined(guildId) {
  if (getConnectionStatus()) await cancelJobs({ type: JOB_TYPE, guildId })
}

/**
 * Catch up on servers the bot joined or left while it was offline
 * @param {import('discord.js').Client} client
 */
async function catchUp(client) {
  if (!getConnectionStatus()) return
  await cancelJobs({ type: JOB_TYPE, guildId: { $in: [...client.guilds.cache.keys()] } })
  for (const guildId of await RoleMenu.distinct('guildId')) {
    if (client.guilds.cache.has(guildId)) continue
    const planned = await findJobs({ type: JOB_TYPE, guildId, status: { $ne: 'failed' } })
    if (planned.length === 0) await handleGuildRemoved(guildId)
  }
}

registerJobHandler(JOB_TYPE, async ({ guildId }, client) => {
  if (!client.guilds.cache.has(guildId)) await RoleMenu.deleteMany({ guildId })
})

module.exports = {
  UNAVAILABLE,
  CANT_GIVE,
  isUsableEmoji,
  renderMenu,
  planRoleChange,
  findMenu,
  dropDeletedRoles,
  handleClick,
  canPostIn,
  wasDeleted,
  deletePost,
  publish,
  syncPost,
  handleGuildRemoved,
  handleGuildJoined,
  catchUp,
}
