/**
 * @fileoverview Who may work on a ticket.
 */

const { PermissionFlagsBits } = require('discord.js')
const { getTicketsAsync } = require('../guildSettings')

const hasRoleFor = ({ staffRoleIds }, member) => member.roles.cache.hasAny(...staffRoleIds)

const isManager = (member) => member.permissions.has(PermissionFlagsBits.ManageGuild)

/**
 * Work out what a person is in a ticket. If its type was removed, only managers are staff
 * @param {{ticket: Object, type: Object|undefined, member: import('discord.js').GuildMember}} context
 * @returns {{isStaff: boolean, isOpener: boolean}}
 */
function getAccess({ ticket, type, member }) {
  return {
    isStaff: isManager(member) || Boolean(type && hasRoleFor(type, member)),
    isOpener: ticket.openerId === member.id,
  }
}

async function findType(guildId, typeId) {
  const { types } = await getTicketsAsync(guildId)
  return types.find(({ id }) => id === typeId)
}

/**
 * Find out which tickets a member is staff for
 * @returns {Promise<Object|null>} A filter for the tickets, or null if there are none
 */
async function getStaffFilter(member) {
  const guildId = member.guild.id
  if (isManager(member)) return { guildId }
  const { types } = await getTicketsAsync(guildId)
  const typeIds = types.filter((type) => hasRoleFor(type, member)).map(({ id }) => id)
  return typeIds.length > 0 ? { guildId, typeId: { $in: typeIds } } : null
}

module.exports = { getAccess, findType, getStaffFilter }
