const { MessageFlags } = require('discord.js')
const logger = require('../logger')

/**
 * Defer a command, run it, send its answer, and tell the user when it fails
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {(reply: (content: string) => Promise<void>) => Promise<string|Object|void>} run - Returns
 * the answer: a private text, or a message. With work to do after the answer, it calls `reply`
 * @param {{unavailable: string, isPublic?: boolean}} options - The answer to an error, and whether
 * messages are public
 */
async function runCommand(interaction, run, { unavailable, isPublic = false }) {
  await interaction.deferReply(isPublic ? {} : { flags: MessageFlags.Ephemeral })
  const reply = async (content) => {
    if (isPublic) {
      // Discord can't make a public answer private later
      await interaction.deleteReply()
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral })
    } else await interaction.editReply({ content })
  }
  try {
    const answer = await run(reply)
    if (typeof answer === 'string') await reply(answer)
    else if (answer) await interaction.editReply(answer)
  } catch (error) {
    logger.error(
      {
        guildId: interaction.guild.id,
        command: interaction.commandName,
        error: error.message,
        stack: error.stack,
      },
      'Error running a command'
    )
    if (!interaction.replied) await reply(unavailable)
  }
}

module.exports = { runCommand }
