const {
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js')
const logger = require('../../logger')
const { getRoleProblem } = require('../../utils/autorole')
const {
  UNAVAILABLE,
  addDateOptions,
  buildPost,
  removeBirthday,
  setBirthday,
} = require('../../utils/birthday')
const { getToday, isKnownTimezone } = require('../../utils/birthdayDates')
const { getBirthdayAsync, updateBirthdayAsync } = require('../../utils/guildSettings')
const { getChannelProblem } = require('../../utils/leveling')
const { CANT_GIVE } = require('../../utils/roleMenu')
const { runCommand } = require('../../utils/runCommand')

const MAX_SUGGESTIONS = 25
const TIMEZONES = [...Intl.supportedValuesOf('timeZone').filter((name) => name !== 'UTC'), 'UTC']

const formatTime = ({ hour, timezone }) => `${String(hour).padStart(2, '0')}:00, ${timezone}`

const subcommands = {
  async toggle({ guild, options }, settings) {
    const enabled = options.getBoolean('enabled')
    if (enabled && !guild.channels.cache.has(settings.channelId)) {
      return 'Pick a channel before turning this on.'
    }
    await updateBirthdayAsync(guild.id, { enabled })
    return `Birthday posts are ${enabled ? 'on' : 'off'}.`
  },

  async channel({ guild, options }) {
    const channel = options.getChannel('channel')
    await updateBirthdayAsync(guild.id, { channelId: channel.id })
    return `Birthday posts go to ${channel}.`
  },

  async message({ guild, options }) {
    const message = options.getString('content').trim()
    if (!message) return "The message can't be empty."
    await updateBirthdayAsync(guild.id, { message })
    return 'Birthday message saved.'
  },

  async time({ guild, options }, settings) {
    const hour = options.getInteger('hour')
    const timezone = options.getString('timezone') ?? settings.timezone
    if (!isKnownTimezone(timezone)) return "I don't know that timezone. Pick one from the list."
    await updateBirthdayAsync(guild.id, { hour, timezone })
    return `Birthday posts go out at ${formatTime({ hour, timezone })}.`
  },

  async role({ guild, member, options }) {
    const role = options.getRole('role')
    if (!role) {
      await updateBirthdayAsync(guild.id, { roleId: null })
      return 'Members get no birthday role.'
    }
    if (getRoleProblem(guild, role.id)) return CANT_GIVE
    if (guild.ownerId !== member.id && member.roles.highest.comparePositionTo(role) <= 0) {
      return 'You can only pick roles below your own highest role.'
    }
    await updateBirthdayAsync(guild.id, { roleId: role.id })
    return `Members get ${role} for 24 hours.`
  },

  async 'show-age'({ guild, options }) {
    const showAge = options.getBoolean('enabled')
    await updateBirthdayAsync(guild.id, { showAge })
    return showAge ? 'Ages are shown for members who allow it.' : 'Ages are hidden in this server.'
  },

  async set({ guild, options }) {
    const user = options.getUser('user')
    if (!options.getMember('user')) return "That user isn't in this server."
    const { problem, date } = await setBirthday({ guildId: guild.id, userId: user.id }, options)
    return problem ?? `${user}'s birthday is saved as ${date}.`
  },

  async remove({ guild, options }) {
    const user = options.getUser('user')
    const removed = await removeBirthday({ guildId: guild.id, userId: user.id })
    return removed ? `${user}'s birthday was deleted.` : `${user} has no birthday saved.`
  },

  async test({ guild, user }, settings) {
    if (!settings.channelId) return 'Pick a channel first with `/birthday-admin channel`.'
    const channel = guild.channels.cache.get(settings.channelId)
    const problem = getChannelProblem(guild, channel)
    if (problem) return `I can't post in <#${settings.channelId}>: it ${problem}.`

    const today = getToday(settings.timezone)
    const [year, month, day] = today.split('-').map(Number)
    const sample = { userId: user.id, month, day, year: year - 25, showAge: true }
    const { content } = buildPost(guild, settings, [sample], today)
    await channel.send({ content, allowedMentions: { parse: [] } })
    return `I sent a sample post to ${channel}.`
  },
}

function buildStatus(guild, settings) {
  const flag = (problem) => (problem ? ` (${problem})` : '')
  const { channelId, roleId } = settings
  const channelProblem = getChannelProblem(guild, guild.channels.cache.get(channelId))
  const description = [`**Message**\n${settings.message}`]
  if (roleId && !guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    description.unshift("I can't give out any roles, because I don't have Manage Roles.")
  }
  return new EmbedBuilder()
    .setTitle('Birthday settings')
    .setColor(0x5865f2)
    .setDescription(description.join('\n\n'))
    .addFields(
      { name: 'Status', value: settings.enabled ? 'On' : 'Off', inline: true },
      {
        name: 'Channel',
        value: channelId ? `<#${channelId}>${flag(channelProblem)}` : 'None',
        inline: true,
      },
      { name: 'Time', value: formatTime(settings), inline: true },
      {
        name: 'Role',
        value: roleId ? `<@&${roleId}>${flag(getRoleProblem(guild, roleId))}` : 'None',
        inline: true,
      },
      {
        name: 'Ages',
        value: settings.showAge ? 'Shown for members who allow it' : 'Hidden',
        inline: true,
      }
    )
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('birthday-admin')
    .setDescription('Choose how birthdays are celebrated')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      subcommand.setName('status').setDescription('Show every birthday setting and any problems')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('toggle')
        .setDescription('Turn birthday posts on or off')
        .addBooleanOption((option) =>
          option.setName('enabled').setDescription('Post birthdays').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('channel')
        .setDescription('Choose where birthday posts go')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('The channel')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('message')
        .setDescription('Set the birthday message')
        .addStringOption((option) =>
          option
            .setName('content')
            .setDescription('Can contain {users} and {guild}')
            .setRequired(true)
            .setMaxLength(1000)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('time')
        .setDescription('Choose when birthday posts go out')
        .addIntegerOption((option) =>
          option
            .setName('hour')
            .setDescription('The hour, from 0 to 23')
            .setRequired(true)
            .setMinValue(0)
            .setMaxValue(23)
        )
        .addStringOption((option) =>
          option
            .setName('timezone')
            .setDescription('The timezone, such as America/New_York (default: no change)')
            .setAutocomplete(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('role')
        .setDescription('Give members a role for 24 hours on their birthday')
        .addRoleOption((option) =>
          option.setName('role').setDescription('The role. Leave it empty to turn this off')
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('show-age')
        .setDescription('Allow or block ages in this server')
        .addBooleanOption((option) =>
          option
            .setName('enabled')
            .setDescription('Show the age of members who allow it')
            .setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      addDateOptions(
        subcommand
          .setName('set')
          .setDescription("Set a member's birthday")
          .addUserOption((option) =>
            option.setName('user').setDescription('The member').setRequired(true)
          )
      )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('remove')
        .setDescription("Delete a member's birthday")
        .addUserOption((option) =>
          option.setName('user').setDescription('The member').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('test').setDescription('Send a sample post that pings nobody')
    ),

  async autocomplete(interaction) {
    const typed = interaction.options.getFocused()
    const search = typed.trim().replaceAll(' ', '_').toLowerCase()
    const matches = TIMEZONES.filter((name) => name.toLowerCase().includes(search))
    // Node lists one name per timezone, but knows others, such as Asia/Kolkata
    if (matches.length === 0 && isKnownTimezone(typed)) matches.push(typed)
    await interaction.respond(
      matches.slice(0, MAX_SUGGESTIONS).map((name) => ({ name, value: name }))
    )
  },

  async execute(interaction) {
    const { guild, options, user } = interaction
    const subcommand = options.getSubcommand()
    logger.info({ guildId: guild.id, subcommand, userId: user.id }, 'Birthday admin command used')
    await runCommand(
      interaction,
      async (reply) => {
        const settings = await getBirthdayAsync(guild.id)
        if (subcommand === 'status') {
          await interaction.editReply({ embeds: [buildStatus(guild, settings)] })
        } else await reply(await subcommands[subcommand](interaction, settings))
      },
      { unavailable: UNAVAILABLE }
    )
  },
}
