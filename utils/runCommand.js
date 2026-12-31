const { MessageFlags } = require('discord.js')
const logger = require('../logger')

/**
 * Defer a command, run it, and tell the user when it fails
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {(reply: (content: string) => Promise) => Promise} run - `reply` is always private
 * @param {{unavailable: string, isPublic?: boolean}} options - The answer to an error, and whether
 * `interaction.editReply` is public
 */
async function runCommand(interaction, run, { unavailable, isPublic = false }) {
  await interaction.deferReply(isPublic ? {} : { flags: MessageFlags.Ephemeral })
  const reply = async (content) => {
    if (!isPublic) return interaction.editReply({ content })
    // Discord can't make a public answer private later
    await interaction.deleteReply()
    return interaction.followUp({ content, flags: MessageFlags.Ephemeral })
  }
  try {
    await run(reply)
  } catch (error) {
    logger.error(
      { guildId: interaction.guild.id, command: interaction.commandName, error: error.message },
      'Error running a command'
    )
    if (!interaction.replied) await reply(unavailable)
  }
}

module.exports = { runCommand }
