/**
 * @fileoverview Shows a member's level, XP and position in the server.
 */

const { SlashCommandBuilder, InteractionContextType, EmbedBuilder } = require('discord.js')
const { getLevelProgress, getRank, runLevelingCommand } = require('../../utils/leveling')

const formatNumber = (number) => number.toLocaleString('en-US')

module.exports = {
  data: new SlashCommandBuilder()
    .setName('rank')
    .setDescription("Show your level and XP, or another member's")
    .setContexts(InteractionContextType.Guild)
    .addUserOption((option) =>
      option.setName('user').setDescription('The member to show (default: you)')
    ),

  /**
   * @param {import('discord.js').ChatInputCommandInteraction} interaction
   */
  execute(interaction) {
    return runLevelingCommand(interaction, async (settings, reply) => {
      const user = interaction.options.getUser('user') ?? interaction.user
      const rank = user.bot ? null : await getRank(interaction.guild.id, user.id)
      if (!rank) return reply(`${user.username} hasn't earned any XP yet.`)

      const { level, into, needed } = getLevelProgress(rank.xp)
      const embed = new EmbedBuilder()
        .setTitle(`Rank of ${user.username}`)
        .setColor(0x5865f2)
        .setThumbnail(user.displayAvatarURL())
        .addFields(
          { name: 'Level', value: `${level}`, inline: true },
          { name: 'XP', value: formatNumber(rank.xp), inline: true },
          { name: `XP to level ${level + 1}`, value: formatNumber(needed - into), inline: true },
          { name: 'Position', value: `#${formatNumber(rank.position)}`, inline: true }
        )
      return interaction.reply({ embeds: [embed] })
    })
  },
}
