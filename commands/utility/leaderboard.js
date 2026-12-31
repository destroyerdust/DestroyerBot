/**
 * @fileoverview Shows the members with the most XP in the server.
 */

const { SlashCommandBuilder, InteractionContextType, EmbedBuilder } = require('discord.js')
const { getLeaderboard, getLevelProgress, runLevelingCommand } = require('../../utils/leveling')

module.exports = {
  data: new SlashCommandBuilder()
    .setName('leaderboard')
    .setDescription('Show the members with the most XP')
    .setContexts(InteractionContextType.Guild)
    .addIntegerOption((option) =>
      option.setName('page').setDescription('The page to show (default: 1)').setMinValue(1)
    ),

  /**
   * @param {import('discord.js').ChatInputCommandInteraction} interaction
   */
  execute(interaction) {
    return runLevelingCommand(interaction, async (settings, reply) => {
      const wantedPage = interaction.options.getInteger('page') ?? 1
      const { page, pages, members } = await getLeaderboard(interaction.guild.id, wantedPage)
      if (members.length === 0) return reply('Nobody has earned any XP yet.')

      const lines = members.map(({ userId, xp, position }) => {
        const { level } = getLevelProgress(xp)
        return `**${position}.** <@${userId}>: level ${level}, ${xp.toLocaleString('en-US')} XP`
      })
      const embed = new EmbedBuilder()
        .setTitle('Leaderboard')
        .setColor(0x5865f2)
        .setDescription(lines.join('\n'))
        .setFooter({ text: `Page ${page} of ${pages}` })
      return interaction.reply({ embeds: [embed] })
    })
  },
}
