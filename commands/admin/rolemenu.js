const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  SlashCommandBuilder,
} = require('discord.js')
const logger = require('../../logger')
const RoleMenu = require('../../models/RoleMenu')
const { getConnectionStatus } = require('../../utils/database')
const {
  getRoleProblem,
  CANT_GIVE,
  getEmbedProblem,
  deletePost,
  isUsableEmoji,
} = require('../../utils/discordHelpers')
const {
  UNAVAILABLE,
  dropDeletedRoles,
  findMenu,
  handleClick,
  publish,
  syncPost,
} = require('../../utils/roleMenu')

const MAX_MENUS = 25
const MAX_ROLES = 25
const MENUS_PER_EMBED = 13
const CONFIRM_MS = 60 * 1000

const LIMIT_REACHED = "You've reached the limit of 25."
const NO_SUCH_MENU = "That menu doesn't exist. Pick one from the list."
const BAD_EMOJI = "I can't use that emoji. Pick a standard one or one from this server."
const MENU_TOO_HIGH =
  "This menu has a role that isn't below your own highest role, so you can't change who can use it."
const cantPostIn = (channelId) => `I can't post in <#${channelId}>. Check my permissions there.`

/** Explain why Discord refused a post, or return undefined for other errors */
function explainRefusal(error, channelId) {
  const { MissingAccess, MissingPermissions, UnknownChannel } = RESTJSONErrorCodes
  if ([MissingAccess, MissingPermissions, UnknownChannel].includes(error.code)) {
    return cantPostIn(channelId)
  }
  // Everything else in a post is checked before it is saved
  if (error.code === RESTJSONErrorCodes.InvalidFormBodyOrContentType) return BAD_EMOJI
}

async function saveAndSync(guild, menu, answer) {
  await menu.save()
  const { channelId } = menu
  try {
    const result = await syncPost(guild, menu)
    return result === 'deleted' ? `${answer} Its post was deleted, so post the menu again.` : answer
  } catch (error) {
    let reason = explainRefusal(error, channelId)
    if (!reason) {
      logger.error(
        { guildId: guild.id, menuId: menu.id, error: error.message, stack: error.stack },
        'Error updating the post of a role menu'
      )
      reason = 'Something went wrong. Edit the menu again later.'
    }
    return `${answer} The post didn't change: ${reason}`
  }
}

/** Read the options that `create` and `edit` share. Options that were not given are left out */
function readSettings(options) {
  const settings = {
    title: options.getString('title')?.trim(),
    description: options.getString('description')?.trim(),
    style: options.getString('style'),
    mode: options.getString('mode'),
    requiredRoleId: options.getRole('required-role')?.id,
  }
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value != null))
}

function getSettingsProblem(guild, { title, requiredRoleId }) {
  if (title === '') return "The title can't be empty."
  if (requiredRoleId === guild.id) return "The required role can't be @everyone."
}

/** Check that every role is below the admin's own highest role. The server owner can pick any role */
const outranks = ({ guild, member }, roleIds) =>
  guild.ownerId === member.id ||
  roleIds.every((id) => member.roles.highest.comparePositionTo(guild.roles.cache.get(id)) > 0)

// Otherwise an admin could open a menu that a higher admin made, and click it to get a higher role
const canOpen = (interaction, menu) =>
  outranks(
    interaction,
    menu.roles.map(({ roleId }) => roleId)
  )

/** Subcommands that change one menu. They get the menu from the `menu` option */
const menuSubcommands = {
  async 'add-role'(interaction, menu) {
    const { guild, options } = interaction
    const role = options.getRole('role')
    const label = options.getString('label')?.trim()
    const emoji = options.getString('emoji')?.trim()
    if (getRoleProblem(guild, role.id)) return CANT_GIVE
    if (!outranks(interaction, [role.id])) {
      return 'You can only pick roles below your own highest role.'
    }
    if (emoji && !(await isUsableEmoji(guild, emoji))) return BAD_EMOJI

    const existing = menu.roles.find(({ roleId }) => roleId === role.id)
    if (existing) {
      if (!label && !emoji) return `${role} is already in this menu.`
      if (label) existing.label = label
      if (emoji) existing.emoji = emoji
      return saveAndSync(guild, menu, `Updated ${role} in ${menu.title}.`)
    }
    if (menu.roles.length >= MAX_ROLES) return LIMIT_REACHED
    menu.roles.push({ roleId: role.id, label: label || role.name.slice(0, 80), emoji })
    return saveAndSync(guild, menu, `Added ${role} to ${menu.title}.`)
  },

  async 'remove-role'({ guild, options }, menu) {
    const role = options.getRole('role')
    const others = menu.roles.filter(({ roleId }) => roleId !== role.id)
    if (others.length === menu.roles.length) return `${role} isn't in this menu.`
    menu.roles = others
    return saveAndSync(guild, menu, `Removed ${role} from ${menu.title}.`)
  },

  async edit(interaction, menu) {
    const { guild, options } = interaction
    const settings = readSettings(options)
    if (options.getBoolean('clear-required-role')) {
      if (settings.requiredRoleId) return 'Pick a required role or clear it, not both.'
      settings.requiredRoleId = null
    }
    if (Object.keys(settings).length === 0) return 'Give at least one option to change.'
    const problem = getSettingsProblem(guild, settings)
    if (problem) return problem
    menu.set(settings)
    if (menu.isModified('requiredRoleId') && !canOpen(interaction, menu)) return MENU_TOO_HIGH
    return saveAndSync(guild, menu, `Saved ${menu.title}.`)
  },

  async post(interaction, menu) {
    const { guild, options } = interaction
    const { id } = options.getChannel('channel')
    const channel = guild.channels.cache.get(id)
    if (menu.roles.length === 0) return 'Add at least one role before posting this menu.'
    if (!canOpen(interaction, menu)) return MENU_TOO_HIGH
    if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return "I can't give out any roles, because I don't have Manage Roles."
    }
    if (getEmbedProblem(guild, channel)) return cantPostIn(id)
    const wasPosted = Boolean(menu.messageId)
    try {
      await publish(menu, channel)
    } catch (error) {
      const reason = explainRefusal(error, id)
      if (!reason) throw error
      return reason
    }
    return `${wasPosted ? 'Moved' : 'Posted'} ${menu.title} ${wasPosted ? 'to' : 'in'} ${channel}.`
  },
}

async function create({ guild, user, options }) {
  const settings = readSettings(options)
  const problem = getSettingsProblem(guild, settings)
  if (problem) return problem
  // shortcut: two menus created at the same moment can pass the limit by one. Count and create in
  // a transaction if that ever matters
  if ((await RoleMenu.countDocuments({ guildId: guild.id })) >= MAX_MENUS) return LIMIT_REACHED
  const menu = await RoleMenu.create({ ...settings, guildId: guild.id, createdBy: user.id })
  return `Created ${menu.title}. Add roles with \`/rolemenu add-role\`.`
}

const countRoles = ({ roles }) => (roles.length === 1 ? '1 role' : `${roles.length} roles`)

async function list({ guild }) {
  const menus = await RoleMenu.find({ guildId: guild.id }).sort({ title: 1 })
  if (menus.length === 0) return 'This server has no role menus.'

  const lines = menus.map((menu) => {
    const { title, channelId, messageId } = menu
    const post = messageId
      ? `[open post](https://discord.com/channels/${guild.id}/${channelId}/${messageId})`
      : 'not posted'
    return `**${title}** (${countRoles(menu)}): ${post}`
  })
  // 25 menus with long titles don't fit in one description, which has room for 4096 characters
  const embeds = [lines.splice(0, MENUS_PER_EMBED), lines].filter(({ length }) => length > 0)
  return {
    embeds: embeds.map((part, index) =>
      new EmbedBuilder()
        .setTitle(index === 0 ? 'Role menus' : 'Role menus (continued)')
        .setColor(0x5865f2)
        .setDescription(part.join('\n'))
    ),
  }
}

async function confirmDelete(interaction, menu) {
  const { guild } = interaction
  // Two menus can have the same title
  const details = `${countRoles(menu)}, ${menu.messageId ? `posted in <#${menu.channelId}>` : 'not posted'}`
  const question = await interaction.editReply({
    content: `This deletes ${menu.title} (${details}) and its post. Members keep their roles. It can't be undone.`,
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('rolemenu-delete-confirm')
          .setLabel('Delete menu')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId('rolemenu-delete-cancel')
          .setLabel('Cancel')
          .setStyle(ButtonStyle.Secondary)
      ),
    ],
  })
  const click = await question
    .awaitMessageComponent({
      filter: ({ user }) => user.id === interaction.user.id,
      time: CONFIRM_MS,
    })
    .catch(() => null)
  if (!click) return 'This took too long. The menu was not deleted.'
  await click.deferUpdate()
  if (click.customId !== 'rolemenu-delete-confirm') return 'Cancelled. The menu was not deleted.'

  // The menu may have moved while the question was open
  const deleted = await RoleMenu.findOneAndDelete({ _id: menu.id, guildId: guild.id })
  if (deleted) await deletePost(guild, deleted)
  return `Deleted ${menu.title}.`
}

async function run(interaction) {
  const { guild, options } = interaction
  const subcommand = options.getSubcommand()
  if (subcommand === 'create') return create(interaction)
  if (subcommand === 'list') return list(interaction)

  const value = options.getString('menu')
  // The title works too, for admins who type it without picking a suggestion
  const menu =
    (await findMenu(guild.id, value)) ??
    (await RoleMenu.findOne({ guildId: guild.id, title: value.trim() }))
  if (!menu) return NO_SUCH_MENU
  if (subcommand === 'delete') return confirmDelete(interaction, menu)
  // Discord's role picker doesn't show deleted roles, so nobody could remove them
  dropDeletedRoles(guild, menu)
  return menuSubcommands[subcommand](interaction, menu)
}

const menuOption = (option) =>
  option.setName('menu').setDescription('The menu').setRequired(true).setAutocomplete(true)

const addSettingsOptions = (subcommand, titleRequired) =>
  subcommand
    .addStringOption((option) =>
      option
        .setName('title')
        .setDescription('The title of the post')
        .setRequired(titleRequired)
        .setMaxLength(100)
    )
    .addStringOption((option) =>
      option.setName('description').setDescription('The text under the title').setMaxLength(2000)
    )
    .addStringOption((option) =>
      option
        .setName('style')
        .setDescription('How members pick roles')
        .addChoices({ name: 'buttons', value: 'buttons' }, { name: 'dropdown', value: 'dropdown' })
    )
    .addStringOption((option) =>
      option
        .setName('mode')
        .setDescription('How many of the roles a member can have')
        .addChoices({ name: 'several', value: 'several' }, { name: 'one', value: 'one' })
    )
    .addRoleOption((option) =>
      option.setName('required-role').setDescription('Only members with this role can use the menu')
    )

module.exports = {
  data: new SlashCommandBuilder()
    .setName('rolemenu')
    .setDescription('Post menus that let members pick their own roles')
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
    .addSubcommand((subcommand) =>
      addSettingsOptions(
        subcommand.setName('create').setDescription('Create a menu. Post it once it has roles'),
        true
      )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('add-role')
        .setDescription('Add a role to a menu, or change its label or emoji')
        .addStringOption(menuOption)
        .addRoleOption((option) =>
          option.setName('role').setDescription('The role').setRequired(true)
        )
        .addStringOption((option) =>
          option
            .setName('label')
            .setDescription('The text members see. The role name if left out')
            .setMaxLength(80)
        )
        .addStringOption((option) =>
          option.setName('emoji').setDescription('A standard emoji, or one from this server')
        )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('remove-role')
        .setDescription('Remove a role from a menu. Members keep the role')
        .addStringOption(menuOption)
        .addRoleOption((option) =>
          option.setName('role').setDescription('The role').setRequired(true)
        )
    )
    .addSubcommand((subcommand) =>
      addSettingsOptions(
        subcommand
          .setName('edit')
          .setDescription('Change a menu. Its post is updated at once')
          .addStringOption(menuOption),
        false
      ).addBooleanOption((option) =>
        option.setName('clear-required-role').setDescription('Let everyone use the menu')
      )
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('post')
        .setDescription('Post a menu, or move it to another channel')
        .addStringOption(menuOption)
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('The channel')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText)
        )
    )
    .addSubcommand((subcommand) =>
      subcommand.setName('list').setDescription('List every menu, with a link to its post')
    )
    .addSubcommand((subcommand) =>
      subcommand
        .setName('delete')
        .setDescription('Delete a menu and its post')
        .addStringOption(menuOption)
    ),

  async execute(interaction) {
    const { guild, user } = interaction
    const context = {
      guildId: guild.id,
      subcommand: interaction.options.getSubcommand(),
      userId: user.id,
    }
    logger.info(context, 'Role menu command used')
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })

    let answer = UNAVAILABLE
    try {
      // During a Discord outage the role list is empty, and every role would look deleted
      if (getConnectionStatus() && guild.available) answer = await run(interaction)
    } catch (error) {
      if (error.name === 'VersionError') {
        answer = 'Someone else just changed this menu. Try again.'
      } else {
        logger.error(
          { ...context, error: error.message, stack: error.stack },
          'Error reading or updating role menus'
        )
      }
    }
    await interaction.editReply({
      components: [],
      ...(typeof answer === 'string' ? { content: answer } : answer),
    })
  },

  async autocomplete(interaction) {
    if (!getConnectionStatus()) return interaction.respond([])
    const typed = interaction.options.getFocused().toLowerCase()
    const menus = await RoleMenu.find({ guildId: interaction.guildId }).sort({ title: 1 })
    await interaction.respond(
      menus
        .filter(({ title }) => title.toLowerCase().includes(typed))
        .slice(0, 25)
        .map(({ id, title }) => ({ name: title, value: id }))
    )
  },

  handleComponent: handleClick,
}
