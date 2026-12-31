const {
  ChannelType,
  SlashCommandBuilder,
  PermissionFlagsBits,
  InteractionContextType,
  MessageFlags,
  EmbedBuilder,
} = require('discord.js')
const { getLevelingAsync, updateLevelingAsync } = require('../../utils/guildSettings')
const { getRoleProblem } = require('../../utils/autorole')
const { MAX_LEVEL } = require('../../utils/levelCurve')
const { runInOrder } = require('../../utils/runInOrder')
const { UNAVAILABLE, getChannelProblem } = require('../../utils/leveling')
const logger = require('../../logger')

const MAX_LIST_LENGTH = 25

const actionOption = (option) =>
  option
    .setName('action')
    .setDescription('Add it to the list, or remove it')
    .setRequired(true)
    .addChoices({ name: 'add', value: 'add' }, { name: 'remove', value: 'remove' })

const levelOption = (option) =>
  option
    .setName('level')
    .setDescription('The level')
    .setRequired(true)
    .setMinValue(1)
    .setMaxValue(500)

const subcommands = {
  async toggle({ guild, options }) {
    const enabled = options.getBoolean('enabled')
    await updateLevelingAsync(guild.id, { enabled })
    return `Leveling ${enabled ? 'enabled' : 'disabled'}.`
  },

  async xp({ guild, options }, settings) {
    const min = options.getInteger('min')
    const max = options.getInteger('max')
    const cooldown = options.getInteger('cooldown')
    if (min === null && max === null && cooldown === null) {
      return 'Give at least one of min, max or cooldown.'
    }

    const xpMin = min ?? settings.xpMin
    const xpMax = max ?? settings.xpMax
    const cooldownSeconds = cooldown ?? settings.cooldownSeconds
    if (xpMin > xpMax) return "Minimum XP can't be higher than maximum XP."

    await updateLevelingAsync(guild.id, { xpMin, xpMax, cooldownSeconds })
    const range = xpMin === xpMax ? xpMin : `${xpMin} to ${xpMax}`
    return `Members earn ${range} XP per message, ${cooldownSeconds ? `with a ${cooldownSeconds} second` : 'without a'} cooldown.`
  },

  async announce({ guild, options }) {
    const announceMode = options.getString('mode')
    if (announceMode !== 'fixed') {
      await updateLevelingAsync(guild.id, { announceMode })
      return announceMode === 'off'
        ? 'Level-up messages are off.'
        : 'Level-up messages go to the channel the member is chatting in.'
    }
    const channel = options.getChannel('channel')
    if (!channel) return 'Pick a channel for level-up messages.'
    await updateLevelingAsync(guild.id, { announceMode, announceChannelId: channel.id })
    return `Level-up messages go to ${channel}.`
  },

  async message({ guild, options }) {
    const message = options.getString('content').trim()
    if (!message) return "The message can't be empty."
    await updateLevelingAsync(guild.id, { message })
    return 'Level-up message saved.'
  },

  'exclude-channel': ({ guild, options }, settings) =>
    changeExclusions(guild, options, settings, {
      field: 'excludedChannelIds',
      target: options.getChannel('channel'),
      existing: guild.channels.cache,
      plural: 'channels',
    }),

  'exclude-role': ({ guild, options }, settings) =>
    changeExclusions(guild, options, settings, {
      field: 'excludedRoleIds',
      target: options.getRole('role'),
      existing: guild.roles.cache,
      plural: 'roles',
    }),

  async 'reward-set'({ guild, member, options }, settings) {
    const level = options.getInteger('level')
    const role = options.getRole('role')
    if (getRoleProblem(guild, role.id)) {
      return "I can't give out that role. Move my role above it, or pick another."
    }
    if (guild.ownerId !== member.id && member.roles.highest.comparePositionTo(role) <= 0) {
      return 'You can only pick roles below your own highest role.'
    }

    const others = settings.rewards.filter((reward) => reward.level !== level)
    if (others.length >= MAX_LIST_LENGTH) {
      return 'You can have up to 25 rewards. Remove one first.'
    }
    const rewards = [...others, { level, roleId: role.id }].sort((a, b) => a.level - b.level)
    await updateLevelingAsync(guild.id, { rewards })
    return `Members get ${role} at level ${level}.`
  },

  async 'reward-remove'({ guild, options }, settings) {
    const level = options.getInteger('level')
    const rewards = settings.rewards.filter((reward) => reward.level !== level)
    if (rewards.length === settings.rewards.length) return `Level ${level} has no reward.`
    await updateLevelingAsync(guild.id, { rewards })
    return `Level ${level} no longer has a reward.`
  },

  async 'reward-mode'({ guild, options }) {
    const rewardMode = options.getString('mode')
    await updateLevelingAsync(guild.id, { rewardMode })
    return rewardMode === 'keepAll'
      ? 'Members keep all their reward roles.'
      : 'Members keep only their highest reward role.'
  },

  async 'max-level'({ guild, options }) {
    const maxLevel = options.getInteger('level')
    await updateLevelingAsync(guild.id, { maxLevel })
    return `The maximum level managers can give is ${maxLevel}.`
  },
}

async function changeExclusions(guild, options, settings, { field, target, existing, plural }) {
  const idsStillInServer = settings[field].filter((id) => existing.has(id))
  const isExcluded = idsStillInServer.includes(target.id)

  if (options.getString('action') === 'remove') {
    if (!isExcluded) return `${target} isn't excluded.`
    await updateLevelingAsync(guild.id, {
      [field]: idsStillInServer.filter((id) => id !== target.id),
    })
    return `${target} earns XP again.`
  }
  if (isExcluded) return `${target} is already excluded.`
  if (idsStillInServer.length >= MAX_LIST_LENGTH) {
    return `You can exclude up to 25 ${plural}. Remove one first.`
  }
  await updateLevelingAsync(guild.id, { [field]: [...idsStillInServer, target.id] })
  return `${target} no longer earns XP.`
}

function buildStatus(guild, settings) {
  const flag = (problem) => (problem ? ` (${problem})` : '')
  const listExclusions = (ids, prefix, existing) =>
    ids.map((id) => `<${prefix}${id}>${flag(!existing.has(id) && 'was deleted')}`).join('\n') ||
    'None'
  const rewards = settings.rewards.map(
    ({ level, roleId }) => `Level ${level}: <@&${roleId}>${flag(getRoleProblem(guild, roleId))}`
  )
  const { announceMode, announceChannelId } = settings
  const announceChannel = guild.channels.cache.get(announceChannelId)

  // Full lists with problems only fit in the description, which has room for 4096 characters
  const description = [
    `**Rewards**\n${rewards.join('\n') || 'None'}`,
    `**Level-up message**\n${settings.message}`,
  ]
  if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
    description.unshift("I can't give out any roles, because I don't have Manage Roles.")
  }

  return new EmbedBuilder()
    .setTitle('Leveling settings')
    .setColor(0x5865f2)
    .setDescription(description.join('\n\n'))
    .addFields(
      { name: 'Status', value: settings.enabled ? 'Enabled' : 'Disabled', inline: true },
      { name: 'XP per message', value: `${settings.xpMin} to ${settings.xpMax}`, inline: true },
      {
        name: 'Cooldown',
        value: settings.cooldownSeconds ? `${settings.cooldownSeconds} s` : 'None',
        inline: true,
      },
      {
        name: 'Level-up messages',
        value: {
          current: 'Current channel',
          fixed: `<#${announceChannelId}>${flag(getChannelProblem(guild, announceChannel))}`,
          off: 'Off',
        }[announceMode],
        inline: true,
      },
      {
        name: 'Reward mode',
        value: settings.rewardMode === 'keepAll' ? 'Keep all' : 'Highest only',
        inline: true,
      },
      { name: 'Maximum level', value: String(settings.maxLevel), inline: true },
      {
        name: 'Excluded channels',
        value: listExclusions(settings.excludedChannelIds, '#', guild.channels.cache),
      },
      {
        name: 'Excluded roles',
        value: listExclusions(settings.excludedRoleIds, '@&', guild.roles.cache),
      }
    )
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('leveling')
    .setDescription('Choose how members earn XP, levels and roles')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((subcommand) =>
      subcommand.setName('status').setDescription('Show every leveling setting')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('toggle')
        .setDescription('Turn leveling on or off')
        .addBooleanOption((option) =>
          option.setName('enabled').setDescription('Turn leveling on or off').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('xp')
        .setDescription('Set the XP per message and the cooldown')
        .addIntegerOption((option) =>
          option
            .setName('min')
            .setDescription('Least XP per message')
            .setMinValue(1)
            .setMaxValue(1000)
        )
        .addIntegerOption((option) =>
          option
            .setName('max')
            .setDescription('Most XP per message')
            .setMinValue(1)
            .setMaxValue(1000)
        )
        .addIntegerOption((option) =>
          option
            .setName('cooldown')
            .setDescription('Seconds before a member can earn XP again. 0 turns it off')
            .setMinValue(0)
            .setMaxValue(3600)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('announce')
        .setDescription('Choose where level-up messages go')
        .addStringOption((option) =>
          option
            .setName('mode')
            .setDescription('Where level-up messages go')
            .setRequired(true)
            .addChoices(
              { name: 'current channel', value: 'current' },
              { name: 'fixed channel', value: 'fixed' },
              { name: 'off', value: 'off' }
            )
        )
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('The channel, required for fixed channel')
            .addChannelTypes(ChannelType.GuildText)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('message')
        .setDescription('Set the level-up message')
        .addStringOption((option) =>
          option
            .setName('content')
            .setDescription('Can contain {user}, {username}, {guild} and {level}')
            .setRequired(true)
            .setMinLength(1)
            .setMaxLength(2000)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('exclude-channel')
        .setDescription('Choose channels that earn no XP')
        .addStringOption(actionOption)
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('The channel. Its threads follow')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('exclude-role')
        .setDescription('Choose roles that earn no XP')
        .addStringOption(actionOption)
        .addRoleOption((option) =>
          option.setName('role').setDescription('The role').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('reward-set')
        .setDescription('Give members a role at a level')
        .addIntegerOption(levelOption)
        .addRoleOption((option) =>
          option.setName('role').setDescription('The role').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('reward-remove')
        .setDescription('Stop giving a role at a level')
        .addIntegerOption(levelOption)
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('reward-mode')
        .setDescription('Keep or replace earlier reward roles')
        .addStringOption((option) =>
          option
            .setName('mode')
            .setDescription('Which reward roles members keep')
            .setRequired(true)
            .addChoices(
              { name: 'keep all', value: 'keepAll' },
              { name: 'highest only', value: 'highestOnly' }
            )
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('max-level')
        .setDescription('Set the maximum level managers can give')
        .addIntegerOption((option) =>
          option
            .setName('level')
            .setDescription('The level. Members can still pass it by chatting')
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(MAX_LEVEL)
        )
    ),

  async execute(interaction) {
    const { guild } = interaction
    const subcommand = interaction.options.getSubcommand()
    const context = { guildId: guild.id, subcommand, userId: interaction.user.id }
    logger.info(context, 'Leveling command used')
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })

    try {
      // In order, because lists are read, changed and saved whole
      const answer = await runInOrder(`leveling command ${guild.id}`, async () => {
        const settings = await getLevelingAsync(guild.id)
        if (subcommand === 'status') return { embeds: [buildStatus(guild, settings)] }
        return { content: await subcommands[subcommand](interaction, settings) }
      })
      await interaction.editReply(answer)
    } catch (error) {
      logger.error(
        { ...context, error: error.message, stack: error.stack },
        'Error reading or updating leveling settings'
      )
      if (!interaction.replied) await interaction.editReply({ content: UNAVAILABLE })
    }
  },
}
