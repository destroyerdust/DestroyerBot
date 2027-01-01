/**
 * @fileoverview Answers clicks on the buttons, the dropdown and the forms of tickets.
 */

const { MessageFlags, TextInputStyle } = require('discord.js')
const logger = require('../../logger')
const { getConnectionStatus } = require('../database')
const { act, lockClosedThread } = require('./actions')
const { UNAVAILABLE, MAX_REASON_LENGTH, createTextInput } = require('./common')
const { askForDetails, openTicket } = require('./opening')

const askForReason = (interaction, [ticketId]) =>
  interaction.showModal({
    customId: `ticket:close-form:${ticketId}`,
    title: 'Close this ticket',
    components: [
      createTextInput('reason', 'Reason (optional)', {
        style: TextInputStyle.Paragraph,
        maxLength: MAX_REASON_LENGTH,
        required: false,
      }),
    ],
  })

/** Forms and buttons that answer after a short wait */
const clicks = {
  form: async (interaction, [typeId]) => ({ answer: await openTicket(interaction, typeId) }),

  claim: ({ guild, member }, [ticketId]) =>
    act(guild, ticketId, 'claim', { member, via: 'discord' }),

  'close-form': ({ fields, guild, member }, [ticketId]) =>
    act(guild, ticketId, 'close', {
      member,
      via: 'discord',
      reason: fields.getTextInputValue('reason').trim(),
    }),
}

async function answerClick(interaction, action, args) {
  const { guild, user } = interaction
  if (!getConnectionStatus() || !guild.available) return { problem: UNAVAILABLE }
  try {
    return await clicks[action](interaction, args)
  } catch (error) {
    logger.error(
      { guildId: guild.id, userId: user.id, action, error: error.message },
      'Error answering a ticket button or form'
    )
    return { problem: UNAVAILABLE }
  }
}

/**
 * Handle a click on a button, a pick from the dropdown or a form
 * @param {import('discord.js').MessageComponentInteraction|import('discord.js').ModalSubmitInteraction} interaction
 * @param {string[]} args - The action, and the ID of a type or ticket
 */
async function handleComponent(interaction, [action, ...args]) {
  if (action === 'open') return askForDetails(interaction, args)
  if (action === 'close') return askForReason(interaction, args)
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  const { answer, problem, isClosed } = await answerClick(interaction, action, args)
  await interaction.editReply({ content: problem ?? answer })
  if (isClosed) await lockClosedThread(interaction.guild, args[0])
}

module.exports = { handleComponent }
