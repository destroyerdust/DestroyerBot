/**
 * @fileoverview 3D Print Status command - monitors Prusa Mini+ 3D printer
 * Owner-only command that fetches and displays current printer status
 */

const {
  SlashCommandBuilder,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
} = require('discord.js')
const miniAPI = process.env.MINI_API
const ownerId = process.env.OWNER_ID
const logger = require('../../logger')
const API_TIMEOUT_MS = 5000

/**
 * 3D printer status command module
 * @type {import('discord.js').Command}
 */
module.exports = {
  data: new SlashCommandBuilder()
    .setName('3d-print-status')
    .setDescription('Show the 3D printer status')
    .setContexts([
      InteractionContextType.Guild,
      InteractionContextType.PrivateChannel,
      InteractionContextType.BotDM,
    ]),
  /**
   * Executes the 3d-print-status command
   * @async
   * @param {import('discord.js').CommandInteraction} interaction - The command interaction
   * @returns {Promise<void>}
   */
  async execute(interaction) {
    // Check if the user is authorized
    if (interaction.user.id !== ownerId) {
      return interaction.reply({
        content: 'This command is private and only available to the bot owner.',
        flags: MessageFlags.Ephemeral,
      })
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral })

    // const data = await testGet();
    // console.log(data);
    // console.log(data.material);

    // if (typeof data.progress !== 'undefined') {
    // 	console.log('No Progress');
    // }

    const { temp_nozzle, temp_bed, material, progress, print_dur, project_name, time_est } =
      await fetch(miniAPI, { signal: AbortSignal.timeout(API_TIMEOUT_MS) }).then((res) =>
        res.json()
      )

    logger.info(secondsToDhms(time_est))

    let statusEmbed
    if (typeof progress !== 'undefined') {
      // Log Info
      logger.info('Nozzle Temp: ' + temp_nozzle)
      logger.info('Bed Temp: ' + temp_bed)
      logger.info('Material: ' + material)
      logger.info('Progress: ' + progress)
      logger.info('Print Duration: ' + print_dur)
      logger.info('Project Name: ' + project_name)
      logger.info('Time Estimate: ' + time_est)

      statusEmbed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('Mini+ status')
        .setDescription('' + project_name)
        .setThumbnail('https://cdn.prusa3d.com/content/images/product/original/2280.jpg')
        .addFields(
          { name: 'Progress', value: '' + progress + '%', inline: true },
          { name: 'Print duration', value: '' + print_dur, inline: true },
          { name: 'Time left', value: '' + secondsToDhms(time_est), inline: true },
          { name: 'Nozzle temp', value: '' + temp_nozzle },
          { name: 'Bed temp', value: '' + temp_bed },
          { name: 'Material', value: '' + material }
        )
    } else {
      statusEmbed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('Mini+ status')
        .setDescription('Not printing')
        .setThumbnail('https://cdn.prusa3d.com/content/images/product/original/2280.jpg')
    }
    await interaction.editReply({ embeds: [statusEmbed] }).then(() => logger.info('Reply sent.'))
  },
}

function secondsToDhms(seconds) {
  seconds = Number(seconds)
  const d = Math.floor(seconds / (3600 * 24))
  const h = Math.floor((seconds % (3600 * 24)) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)

  const dDisplay = d > 0 ? d + (d == 1 ? ' day ' : ' days ') : ''
  const hDisplay = h > 0 ? h + (h == 1 ? ' hour ' : ' hours ') : ''
  const mDisplay = m > 0 ? m + (m == 1 ? ' minute ' : ' minutes ') : ''
  const sDisplay = s > 0 ? s + (s == 1 ? ' second' : ' seconds') : ''
  return dDisplay + hDisplay + mDisplay + sDisplay
}

// async function testGet() {
// 	const response = await fetch(miniAPI);
// 	const body = response.json();
// 	return body;
// }
