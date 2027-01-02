const {
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  escapeMarkdown,
} = require('discord.js')
const logger = require('../../logger')
const { getConnectionStatus } = require('../../utils/database')
const {
  MAX_STREAMERS,
  addStreamerAsync,
  getLiveAsync,
  removeStreamerAsync,
  updateLiveAsync,
  updateStreamerAsync,
} = require('../../utils/guildSettings')
const {
  UNAVAILABLE,
  buildAlert,
  describeStreamer,
  findChannels,
  getChannelId,
  getPingProblem,
  getPlatformProblems,
  getPostProblem,
  lookUpStreamer,
  withDefaults,
} = require('../../utils/live')
const platforms = require('../../utils/livePlatforms')
const { PlatformError } = require('../../utils/livePlatforms/request')
const { runCommand } = require('../../utils/runCommand')
const { parseStreamer } = require('../../utils/streamerNames')

const COLOR = 0x5865f2
const MAX_MESSAGE_LENGTH = 1000
const MAX_DESCRIPTION_LENGTH = 4096
// Discord allows 6,000 characters for everything in /live status
const MAX_PROBLEMS_LENGTH = 1700
const MAX_STREAMERS_LENGTH = 2600
const MAX_SHOWN_NAME_LENGTH = 40

const EMPTY_MESSAGE = "The message can't be empty."
const IS_EVERYONE = "The role can't be @everyone."
const NOT_FOLLOWED = "You don't follow that streamer. Pick one from the list."
const ON_END = { edit: 'Edit the post', delete: 'Delete the post' }

const toValue = ({ platform, name }) => `${platform}:${name}`

/** Find a followed streamer from the value of a suggestion, or from a name that someone typed */
function findStreamer({ streamers }, typed) {
  const picked = streamers.find((streamer) => toValue(streamer) === typed)
  if (picked) return picked
  const matches = streamers.filter(({ platform, name }) => parseStreamer(platform, typed) === name)
  return matches.length === 1 ? matches[0] : null
}

async function getShownName(streamer) {
  const [channel] = await findChannels([streamer])
  return channel?.name ?? streamer.name
}

/**
 * Read the settings of one streamer that were entered
 * @returns {{changes: Object, problem?: string}}
 */
function readOwnSettings({ guild, options }) {
  const channel = options.getChannel('channel')
  const role = options.getRole('role')
  const message = options.getString('message')?.trim()
  if (message === '') return { problem: EMPTY_MESSAGE }
  if (role?.id === guild.id) return { problem: IS_EVERYONE }
  const changes = {
    ...(channel && { channelId: channel.id }),
    ...(message && { message }),
    ...(role && { roleId: role.id }),
  }
  return { changes }
}

/** Show as many lines as fit, and count the rest */
function fitLines(lines, maxLength) {
  const write = (shown) => {
    const left = lines.length - shown
    return [...lines.slice(0, shown), ...(left > 0 ? [`and ${left} more`] : [])].join('\n')
  }
  let shown = lines.length
  while (write(shown).length > maxLength) shown--
  return write(shown)
}

const shorten = (name) => escapeMarkdown(name.slice(0, MAX_SHOWN_NAME_LENGTH))

/** Get every followed streamer with their name and what the bot knows about them */
async function describeStreamers({ streamers }) {
  const channels = await findChannels(streamers)
  return streamers.map((streamer, index) => {
    const channel = channels[index]
    const { label, getUrl } = platforms[streamer.platform]
    return {
      ...streamer,
      ...describeStreamer(streamer, channel),
      label,
      shownName: shorten(channel?.name ?? streamer.name),
      url: channel && getUrl(channel),
    }
  })
}

function getProblems(guild, streamers) {
  const keys = [...new Set(streamers.map(({ platform }) => platform))]
  return [
    ...getPlatformProblems(keys),
    ...streamers.flatMap(({ shownName, problem, channelId, roleId }) => {
      const channel = guild.channels.cache.get(channelId)
      const postProblem = channelId && getPostProblem(guild, channel)
      const pingProblem = roleId && getPingProblem(guild, roleId)
      return [
        problem && `${shownName} is ${problem}.`,
        postProblem && `${shownName} posts in <#${channelId}>, which ${postProblem}.`,
        pingProblem && `${shownName} pings <@&${roleId}>, which ${pingProblem}.`,
      ].filter(Boolean)
    }),
  ]
}

async function buildStatus(guild, settings) {
  const { channelId, roleId, enabled, onEnd, message } = settings
  const flag = (problem) => (problem ? ` (${problem})` : '')
  const streamers = await describeStreamers(settings)
  const problems = getProblems(guild, streamers)
  const channelProblem = getPostProblem(guild, guild.channels.cache.get(channelId))
  const description = [
    ...(problems.length > 0 ? [`**Problems**\n${fitLines(problems, MAX_PROBLEMS_LENGTH)}`] : []),
    `**Message**\n${message}`,
  ]
  const embeds = [
    new EmbedBuilder()
      .setTitle('Live alert settings')
      .setColor(COLOR)
      .setDescription(description.join('\n\n'))
      .addFields(
        { name: 'Status', value: enabled ? 'On' : 'Off', inline: true },
        {
          name: 'Channel',
          value: channelId ? `<#${channelId}>${flag(channelProblem)}` : 'None',
          inline: true,
        },
        {
          name: 'Role',
          value: roleId ? `<@&${roleId}>${flag(getPingProblem(guild, roleId))}` : 'None',
          inline: true,
        },
        { name: 'When a stream ends', value: ON_END[onEnd], inline: true },
        { name: 'Streamers', value: `${streamers.length} of ${MAX_STREAMERS}`, inline: true }
      ),
  ]
  const own = streamers.map((streamer) => {
    const parts = [
      streamer.channelId && `<#${streamer.channelId}>`,
      streamer.roleId && `<@&${streamer.roleId}>`,
      streamer.message && 'own message',
    ].filter(Boolean)
    return `**${streamer.shownName}** (${streamer.label}): ${parts.join(', ') || 'default settings'}`
  })
  if (own.length > 0) {
    embeds.push(
      new EmbedBuilder()
        .setTitle('Streamers')
        .setColor(COLOR)
        .setDescription(fitLines(own, MAX_STREAMERS_LENGTH))
    )
  }
  return embeds
}

const STATE_TEXT = { live: 'live now', offline: 'offline', checking: 'checking' }

const subcommands = {
  async add(interaction, settings) {
    const { client, guild, options } = interaction
    const platform = options.getString('platform')
    const typed = options.getString('name').trim()
    const { label, isSetUp } = platforms[platform]
    const notFound = `I couldn't find ${typed} on ${label}. Check the spelling or paste the link.`
    const full = `This server already follows ${MAX_STREAMERS} streamers. Remove one first.`
    if (!isSetUp()) return `${label} alerts aren't set up on this bot.`

    const { changes, problem } = readOwnSettings(interaction)
    if (problem) return problem
    const name = parseStreamer(platform, typed)
    if (!name) return notFound
    const streamer = { platform, name, channelId: null, message: null, roleId: null, ...changes }
    if (settings.streamers.some((followed) => toValue(followed) === toValue(streamer))) {
      return `You already follow ${await getShownName(streamer)} on ${label}.`
    }
    if (settings.streamers.length >= MAX_STREAMERS) return full

    let [channel] = await findChannels([streamer])
    let isReached = true
    if (!channel || channel.problem) {
      try {
        channel = await lookUpStreamer(client, platform, name)
      } catch (error) {
        if (!(error instanceof PlatformError)) throw error
        isReached = false
      }
    }
    if (isReached && channel.problem === 'limit') {
      return `I can't follow more ${label} channels right now.`
    }
    if (isReached && channel.problem) return notFound

    const names = [name, ...(channel?.names ?? [])]
    if (!(await addStreamerAsync(guild.id, streamer, names))) {
      const { streamers } = await getLiveAsync(guild.id)
      const isFollowed = streamers.some(
        (followed) => followed.platform === platform && names.includes(followed.name)
      )
      return isFollowed ? `You already follow ${channel?.name ?? name} on ${label}.` : full
    }
    if (!isReached) {
      return `I can't reach ${label} right now. I'll look for ${name} there as soon as I can. Check \`/live status\` later.`
    }
    const hint = settings.enabled ? '' : ' Alerts are off. Turn them on with `/live toggle`.'
    return `Following ${channel.name} on ${label}.${hint}`
  },

  async edit(interaction, settings) {
    const { guild, options } = interaction
    const streamer = findStreamer(settings, options.getString('streamer'))
    if (!streamer) return NOT_FOLLOWED
    const { changes, problem } = readOwnSettings(interaction)
    if (problem) return problem
    const update = {
      ...(options.getBoolean('use-defaults') && { channelId: null, message: null, roleId: null }),
      ...changes,
    }
    if (Object.keys(update).length === 0) return 'Pick something to change.'
    if (!(await updateStreamerAsync(guild.id, streamer, update))) return NOT_FOLLOWED
    return `Settings of ${await getShownName(streamer)} saved.`
  },

  async remove({ guild, options }, settings) {
    const streamer = findStreamer(settings, options.getString('streamer'))
    if (!streamer) return NOT_FOLLOWED
    await removeStreamerAsync(guild.id, streamer)
    const { label } = platforms[streamer.platform]
    return `You no longer follow ${await getShownName(streamer)} on ${label}.`
  },

  async list(interaction, settings) {
    if (settings.streamers.length === 0) {
      return "This server doesn't follow anyone yet. Add a streamer with `/live add`."
    }
    const lines = (await describeStreamers(settings)).map(
      ({ shownName, label, state, problem, url }) => {
        const name = state === 'live' ? `[${shownName}](${url})` : shownName
        return `**${name}** (${label}): ${problem ?? STATE_TEXT[state]}`
      }
    )
    const embed = new EmbedBuilder()
      .setTitle('Followed streamers')
      .setColor(COLOR)
      .setDescription(fitLines(lines, MAX_DESCRIPTION_LENGTH))
    return { embeds: [embed] }
  },

  async toggle({ guild, options }, settings) {
    const enabled = options.getBoolean('enabled')
    if (enabled && !guild.channels.cache.has(settings.channelId)) {
      return 'Pick a channel before turning this on.'
    }
    await updateLiveAsync(guild.id, { enabled })
    return `Live alerts are ${enabled ? 'on' : 'off'}.`
  },

  async channel({ guild, options }) {
    const channel = options.getChannel('channel')
    await updateLiveAsync(guild.id, { channelId: channel.id })
    return `Live alerts go to ${channel}.`
  },

  async message({ guild, options }) {
    const message = options.getString('content').trim()
    if (!message) return EMPTY_MESSAGE
    await updateLiveAsync(guild.id, { message })
    return 'Live alert message saved.'
  },

  async role({ guild, options }) {
    const role = options.getRole('role')
    if (role?.id === guild.id) return IS_EVERYONE
    await updateLiveAsync(guild.id, { roleId: role?.id ?? null })
    return role ? `Live alerts ping ${role}.` : 'Live alerts ping nobody.'
  },

  async 'on-end'({ guild, options }) {
    const onEnd = options.getString('action')
    await updateLiveAsync(guild.id, { onEnd })
    return onEnd === 'edit'
      ? 'Posts are edited to say that the stream ended.'
      : 'Posts are deleted when the stream ends.'
  },

  async status({ guild }, settings) {
    return { embeds: await buildStatus(guild, settings) }
  },

  async test({ guild, options }, settings) {
    const typed = options.getString('streamer')
    const streamer = typed ? findStreamer(settings, typed) : {}
    if (!streamer) return NOT_FOLLOWED
    const channelId = getChannelId(streamer, settings)
    if (!channelId) return 'Pick a channel first with `/live channel`.'
    const channel = guild.channels.cache.get(channelId)
    const problem = getPostProblem(guild, channel)
    if (problem) return `I can't post in <#${channelId}>: it ${problem}.`

    const [found] = typed
      ? await findChannels([streamer])
      : [{ platform: 'twitch', name: 'Streamer' }]
    if (!found || found.problem) {
      const { label } = platforms[streamer.platform]
      return `I haven't found ${streamer.name} on ${label} yet. Check \`/live status\`.`
    }
    const sample = {
      platform: found.platform,
      platformId: found.platformId,
      name: found.name,
      title: 'Sample stream',
      game: 'Just Chatting',
      startedAt: new Date(),
    }
    await channel.send({
      ...buildAlert(sample, withDefaults(streamer, settings)),
      allowedMentions: { parse: [] },
    })
    return `I sent a sample alert to ${channel}.`
  },
}

const addStreamerOption = (subcommand, isRequired = true) =>
  subcommand.addStringOption((option) =>
    option
      .setName('streamer')
      .setDescription('A streamer this server follows')
      .setRequired(isRequired)
      .setAutocomplete(true)
  )
const addOwnSettings = (subcommand) =>
  subcommand
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('Where to post this streamer')
        .addChannelTypes(ChannelType.GuildText)
    )
    .addStringOption((option) =>
      option
        .setName('message')
        .setDescription('Can contain {streamer}, {title}, {game}, {platform} and {url}')
        .setMaxLength(MAX_MESSAGE_LENGTH)
    )
    .addRoleOption((option) =>
      option.setName('role').setDescription('The role to ping for this streamer')
    )

module.exports = {
  data: new SlashCommandBuilder()
    .setName('live')
    .setDescription('Tell the server when streamers go live')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      addOwnSettings(
        subcommand
          .setName('add')
          .setDescription('Follow a streamer')
          .addStringOption((option) =>
            option
              .setName('platform')
              .setDescription('Where they stream')
              .setRequired(true)
              .addChoices(
                Object.entries(platforms).map(([value, { label }]) => ({ name: label, value }))
              )
          )
          .addStringOption((option) =>
            option
              .setName('name')
              .setDescription('Their name or the link to their channel')
              .setRequired(true)
              .setMaxLength(200)
          )
      )
    )
    .addSubcommand((subcommand) =>
      addOwnSettings(
        addStreamerOption(
          subcommand
            .setName('edit')
            .setDescription("Change one streamer's channel, message or role")
        )
      ).addBooleanOption((option) =>
        option.setName('use-defaults').setDescription("Go back to the server's settings first")
      )
    )
    .addSubcommand((subcommand) =>
      addStreamerOption(subcommand.setName('remove').setDescription('Stop following a streamer'))
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('list').setDescription('List the streamers and who is live now')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('toggle')
        .setDescription('Turn live alerts on or off')
        .addBooleanOption((option) =>
          option.setName('enabled').setDescription('Post live alerts').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('channel')
        .setDescription('Choose where live alerts go')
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
        .setDescription('Set the text of live alerts')
        .addStringOption((option) =>
          option
            .setName('content')
            .setDescription('Can contain {streamer}, {title}, {game}, {platform} and {url}')
            .setRequired(true)
            .setMaxLength(MAX_MESSAGE_LENGTH)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('role')
        .setDescription('Choose a role to ping')
        .addRoleOption((option) =>
          option.setName('role').setDescription('The role. Leave it empty to ping nobody')
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('on-end')
        .setDescription('Choose what happens to a post when the stream ends')
        .addStringOption((option) =>
          option
            .setName('action')
            .setDescription('What to do with the post')
            .setRequired(true)
            .addChoices({ name: 'edit', value: 'edit' }, { name: 'delete', value: 'delete' })
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('status').setDescription('Show every live alert setting and any problems')
    )
    .addSubcommand((subcommand) =>
      addStreamerOption(
        subcommand.setName('test').setDescription('Send a sample alert that pings nobody'),
        false
      )
    ),

  async autocomplete(interaction) {
    if (!getConnectionStatus()) {
      await interaction.respond([])
      return
    }
    const typed = interaction.options.getFocused().toLowerCase()
    const { streamers } = await getLiveAsync(interaction.guildId)
    const channels = await findChannels(streamers)
    const choices = streamers.map((streamer, index) => {
      const shownName = (channels[index]?.name ?? streamer.name).slice(0, 80)
      const { label } = platforms[streamer.platform]
      return { name: `${shownName} (${label})`, value: toValue(streamer) }
    })
    await interaction.respond(
      choices.filter(({ name, value }) => `${name} ${value}`.toLowerCase().includes(typed))
    )
  },

  async execute(interaction) {
    const { guild, options, user } = interaction
    const subcommand = options.getSubcommand()
    logger.info({ guildId: guild.id, subcommand, userId: user.id }, 'Live command used')
    await runCommand(
      interaction,
      async (reply) => {
        const settings = await getLiveAsync(guild.id)
        const answer = await subcommands[subcommand](interaction, settings)
        if (answer.embeds) await interaction.editReply(answer)
        else await reply(answer)
      },
      { unavailable: UNAVAILABLE }
    )
  },
}
