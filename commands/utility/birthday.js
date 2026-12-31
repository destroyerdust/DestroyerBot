const { EmbedBuilder, InteractionContextType, SlashCommandBuilder } = require('discord.js')
const {
  UNAVAILABLE,
  addDateOptions,
  findBirthday,
  formatDate,
  getShownAge,
  getUpcoming,
  removeBirthday,
  setBirthday,
  setPrivacy,
} = require('../../utils/birthday')
const { getToday } = require('../../utils/birthdayDates')
const { getConnectionStatus } = require('../../utils/database')
const { getBirthdayAsync } = require('../../utils/guildSettings')
const { runCommand } = require('../../utils/runCommand')

const PUBLIC_SUBCOMMANDS = ['show', 'upcoming']

const subcommands = {
  async set({ guild, options, user }, reply) {
    const { problem, date } = await setBirthday({ guildId: guild.id, userId: user.id }, options)
    if (problem) return reply(problem)
    const aboutAge = ' Your age is only shown if you turn that on with `/birthday privacy`.'
    return reply(`Your birthday is saved as ${date}.${options.getInteger('year') ? aboutAge : ''}`)
  },

  async remove({ guild, user }, reply) {
    const removed = await removeBirthday({ guildId: guild.id, userId: user.id })
    return reply(removed ? 'Your birthday was deleted.' : "You haven't saved a birthday.")
  },

  async show(interaction, reply) {
    const { guild, options } = interaction
    const user = options.getUser('user') ?? interaction.user
    const birthday = await findBirthday({ guildId: guild.id, userId: user.id })
    if (!birthday || (birthday.hidden && user.id !== interaction.user.id)) {
      return reply(`${user.username} has no birthday to show.`)
    }
    const settings = await getBirthdayAsync(guild.id)
    const age = getShownAge(birthday, settings, getToday(settings.timezone))
    const content = `${user.username}'s birthday is ${formatDate(birthday)}.${age === null ? '' : ` Age: ${age}.`}`
    return birthday.hidden ? reply(content) : interaction.editReply({ content })
  },

  async upcoming(interaction, reply) {
    const { guild } = interaction
    const { timezone } = await getBirthdayAsync(guild.id)
    const birthdays = await getUpcoming(guild.id, getToday(timezone))
    if (birthdays.length === 0) {
      return reply('No birthdays saved yet. Add yours with `/birthday set`.')
    }
    const lines = birthdays.map((birthday) => `**${formatDate(birthday)}:** <@${birthday.userId}>`)
    const embed = new EmbedBuilder()
      .setTitle('Upcoming birthdays')
      .setColor(0x5865f2)
      .setDescription(lines.join('\n'))
    return interaction.editReply({ embeds: [embed] })
  },

  async privacy({ guild, options, user }, reply) {
    const showAge = options.getBoolean('show-age')
    const hidden = options.getBoolean('hidden')
    if (showAge === null && hidden === null) {
      return reply('Choose at least one of show-age or hidden.')
    }
    const changes = { ...(showAge !== null && { showAge }), ...(hidden !== null && { hidden }) }
    if (!(await setPrivacy({ guildId: guild.id, userId: user.id }, changes))) {
      return reply('Save your birthday first with `/birthday set`.')
    }
    const answers = []
    if (showAge !== null) {
      answers.push(showAge ? 'Your age is shown, if this server allows it.' : 'Your age is hidden.')
    }
    if (hidden !== null) {
      answers.push(
        hidden
          ? "You don't appear in `/birthday show` and `/birthday upcoming`. You still get the birthday post and role."
          : 'You appear in `/birthday show` and `/birthday upcoming`.'
      )
    }
    return reply(answers.join(' '))
  },
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('birthday')
    .setDescription('Save your birthday, and see when others have theirs')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((subcommand) =>
      addDateOptions(subcommand.setName('set').setDescription('Save your birthday in this server'))
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('remove').setDescription('Delete your birthday from this server')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('show')
        .setDescription("Show your birthday, or another member's")
        .addUserOption((option) =>
          option.setName('user').setDescription('The member to show (default: you)')
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('upcoming').setDescription('Show the next 10 birthdays')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('privacy')
        .setDescription('Choose what others can see')
        .addBooleanOption((option) =>
          option.setName('show-age').setDescription('Show your age next to your name')
        )
        .addBooleanOption((option) =>
          option.setName('hidden').setDescription('Leave you out of /birthday show and upcoming')
        )
    ),

  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand()
    await runCommand(
      interaction,
      async (reply) => {
        // Otherwise a query would wait 10 seconds for the connection
        if (!getConnectionStatus()) await reply(UNAVAILABLE)
        else await subcommands[subcommand](interaction, reply)
      },
      { unavailable: UNAVAILABLE, isPublic: PUBLIC_SUBCOMMANDS.includes(subcommand) }
    )
  },
}
