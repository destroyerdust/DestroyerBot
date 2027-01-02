# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

DestroyerBot is a Discord bot for server management (welcome messages, roles, leveling, birthdays, giveaways, live alerts, tickets, message logs, command permissions) and for game and weather lookups. `README.md` describes every feature from the user's side.

- Discord.js v14, CommonJS, Node.js 20.19+ (`engines` in `package.json`)
- MongoDB with Mongoose
- Bun installs packages and runs scripts. PM2 runs the bot
- Pino writes the logs

## Essential Commands

### Development Workflow

```bash
# Install dependencies
bun install

# Deploy slash commands to Discord (required after any command changes)
bun deploy-commands.js

# Run bot in development (PM2 watch mode)
bun run dev

# Run bot without PM2 (useful for debugging)
node .

# Start bot in production (PM2)
bun start

# Stop bot
bun stop

# Format code
bun run format

# Lint (ESLint)
bun run lint

# Run the tests in test/ (Node's test runner; plain `bun test` starts Bun's own runner instead)
# Tests that need MongoDB are skipped unless TEST_MONGO_URI points to a throwaway one. CI provides one
bun run test

# Check the bot's JavaScript files for syntax errors (creates no build output)
bun run build
```

`bun run dev-win` and `bun run dev-unix` start the bot without PM2 and with readable logs.

Discord shows a changed `SlashCommandBuilder` (name, description, options, contexts) only after `bun deploy-commands.js` runs.

## High-Level Architecture

### Startup and interactions

1. `index.js` loads every `.js` file under `commands/` into `client.commands`, keyed by `data.name`, and registers every file in `events/`. Then it logs in
2. `events/clientReady.js` connects to MongoDB, copies the JSON backup into an empty database (`utils/migrateToMongoDB.js`), and starts the scheduler, the birthday planner, the live checks, the ticket sweep and the catch-up
3. `events/interactionCreate.js` handles every interaction:
   - Autocomplete goes to `command.autocomplete(interaction)`
   - Buttons, dropdowns and forms go to `command.handleComponent(interaction, args)`. See "Buttons, Dropdowns and Forms"
   - Slash commands in a server need `hasCommandPermissionAsync` to agree. Then `command.execute(interaction)` runs

### Guild settings

`models/GuildSettings.js` holds the settings of every feature, one document per server. Commands and events read and write them through `utils/guildSettings.js`. Some features in `utils/` also query the model directly, for searches across servers and for updates that must be atomic.

- The bot saves to MongoDB and to a backup, `data/guildSettings.json`. The dashboard only saves to MongoDB. The bot copies its changes to the backup the next time it reads the settings
- Command permissions, logs, welcome messages and autorole read and write only the backup while MongoDB is down
- Leveling, birthdays, giveaways, live alerts and tickets never read the backup. Their functions throw while MongoDB is down
- Each feature has one `get...Async` function for all its settings and one `update...Async` function for the ones that change. To add a feature, add its defaults to `SECTION_DEFAULTS`
- Reads and changes of one server run one at a time, so an old read can't undo a change in the backup. Reads that wait share one query

```javascript
{
  guildId: String (unique, indexed),
  commandPermissions: Map<commandName, [roleIds]>,
  disabledCommands: [commandNames],
  logs: {
    channelId: String,
    messageCreate: Boolean,
    messageDelete: Boolean,
    messageUpdate: Boolean,
    inviteCreate: Boolean,
    inviteDelete: Boolean
  },
  welcome: {
    enabled: Boolean,
    channelId: String,
    message: String
  },
  autorole: {
    enabled: Boolean,
    roleIds: [roleIds],
    botRoleIds: [roleIds],
    delayMinutes: Number,
    restoreEnabled: Boolean
  },
  leveling: {
    enabled: Boolean,
    xpMin: Number,
    xpMax: Number,
    cooldownSeconds: Number,
    announceMode: 'current' | 'fixed' | 'off',
    announceChannelId: String,
    message: String,
    excludedChannelIds: [channelIds],
    excludedRoleIds: [roleIds],
    rewards: [{ level: Number, roleId: String }],
    rewardMode: 'keepAll' | 'highestOnly',
    maxLevel: Number
  },
  birthday: {
    enabled: Boolean,
    channelId: String,
    message: String,
    hour: Number,
    timezone: String,
    roleId: String,
    showAge: Boolean
  },
  lastBirthdayPost: 'YYYY-MM-DD',
  giveaway: {
    hostRoleIds: [roleIds],
    dmWinners: Boolean
  },
  live: {
    enabled: Boolean,
    channelId: String,
    message: String,
    roleId: String,
    onEnd: 'edit' | 'delete',
    streamers: [{ platform, name, channelId, message, roleId }]
  },
  tickets: {
    types: [{ id, name, description, emoji, staffRoleIds: [roleIds] }],
    panelChannelId: String,
    panelTitle: String,
    panelDescription: String,
    transcriptChannelId: String,
    maxOpenPerMember: Number,
    autoCloseDays: Number,
    nextNumber: Number,
    panelMessageId: String,
    panelPostedChannelId: String,
    panelProblem: String
  },
  timestamps: { createdAt, updatedAt }
}
```

### Permission System

- The server owner can use every command
- A command that `/togglecommand` turned off is blocked for everyone else, whatever its roles
- A command with roles (`/permission set`) needs one of them
- A command without roles is open to everyone, except the ones in `DEFAULT_RESTRICTED_COMMANDS` (`kick`, `clean`, `setnick`), which are for the owner

A denied command gets a private reply and a log entry at WARN level. Commands in direct messages are not checked. To restrict a command by default, add it to `DEFAULT_RESTRICTED_COMMANDS` in `utils/guildSettings.js`, and to `README.md` and `PERMISSIONS_GUIDE.md`.

### Command Module Contract

**Required Exports:**

```javascript
module.exports = {
  data: new SlashCommandBuilder()
    .setName('commandname')
    .setDescription('Description')
    .setContexts([...])
    .setDefaultMemberPermissions(...),

  async execute(interaction) {
    // Command logic here
  },

  // Optional: for dynamic option suggestions
  async autocomplete(interaction) {
    // Return autocomplete choices
  },

  // Optional: for buttons, dropdowns and forms. See "Buttons, Dropdowns and Forms"
  async handleComponent(interaction, args) {
    // Acknowledge within 3 seconds, then handle the click
  }
}
```

Put a command in `commands/<category>/<name>.js`. The categories are `admin`, `games`, `hardware`, `moderation`, `pokemon`, `utility` and `weather`. Related actions are subcommands of one command, in one file.

### Event Handler Contract

```javascript
module.exports = {
  name: Events.MessageCreate,
  once: false,
  execute(message) {},
}
```

One event can have several files. `messageCreate.js`, `messageCreateLeveling.js` and `messageCreateTicket.js` all listen to new messages, and `guildMemberAdd.js` and `guildMemberAddAutorole.js` to new members.

### Shared helpers

- `utils/guildSettings.js` - Guild settings. See "Guild settings"
- `utils/database.js` - MongoDB connection and index statistics
- `utils/runCommand.js` - Defers a command, runs it, and tells the user when it fails. The birthday, giveaway, live and ticket commands use it
- `utils/runInOrder.js` - Queues work that must not overlap
- `utils/scheduler.js` - Jobs that survive a restart. See "Scheduled Jobs"
- `utils/discordErrors.js` - Tells errors that Discord will repeat from outages, and deleted messages. Use it instead of comparing codes
- `utils/guildCleanup.js` - Deletes what a feature stored about a server 30 days after the bot left. Leveling, role menus and live alerts use it
- `utils/runSteps.js` - Runs the steps of an event or the catch-up. To react to a server that the bot leaves, add a line to `STEPS` in `events/guildDelete.js`

## Important Conventions

- `data.name` must be unique, because a second command with the same name replaces the first
- `deploy-commands.js` sends every command to the servers in `GUILD_IDS`. Commands whose contexts include `InteractionContextType.BotDM` (`1`) are also sent globally, so other servers only get those
- Private answers and errors use `{ flags: MessageFlags.Ephemeral }`
- Log with `logger` from `logger.js` and an object first: `logger.info({ guildId, userId, commandName }, 'Message')`
- Every call to an outside API has a timeout, 5 to 10 seconds in the current code. Tell the user when it fails
- When a command changes, update `README.md`, `COMMAND_GROUPS` in `commands/utility/help.js`, and the website's `src/data/documentation.js`

## Integration Points

### External APIs

- **Raider.IO:** WoW character/guild stats (`/rio` command) - Optional API key in `RAIDER_IO_API_KEY`
- **Blizzard API:** WoW realm status, token prices (`/wow` command) - Requires `BLIZZARD_CLIENT_ID` and `BLIZZARD_CLIENT_SECRET`
- **TCGdex:** Card, set and series lookup (`/pokemon` command) through `@tcgdex/sdk` - No API key
- **Pirate Weather API:** Weather data (`/weather` command) - Requires `PIRATE_WEATHER_API_KEY` from pirateweather.net. Geocoding uses Nominatim and requires `NOMINATIM_CONTACT`, a valid contact email
- **Twitch, Kick and YouTube:** Live alerts (`/live` command). Each one is optional and needs `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, `KICK_CLIENT_ID` and `KICK_CLIENT_SECRET`, or `YOUTUBE_API_KEY`
- **Archidekt:** Magic decks (`/archidekt` command) - No API key. Linked decks are in `models/ArchidektUserDeck.js`, with a JSON backup of their own
- **3D Printer API:** Custom hardware monitoring (`/3d-print-status` command, owner-only) - Requires `MINI_API` endpoint URL

### Environment Variables

`README.md` explains each variable, and `.env.example` lists them. The bot needs `TOKEN`, `CLIENT_ID`, `GUILD_IDS`, `MONGO_CONNECTION_STRING` and `MONGO_DATABASE_NAME`. The others belong to one feature each, except `NODE_ENV` and `LOG_LEVEL`. Without `LOG_LEVEL`, the level is `info` if `NODE_ENV` is `production` and `debug` otherwise.

## Critical Implementation Details

### Scheduled Jobs

- `utils/scheduler.js` runs work that must survive a restart. Jobs are stored in MongoDB (`models/ScheduledJob.js`)
- A feature calls `registerJobHandler(type, handler)` once and `scheduleJob({ type, guildId, runAt, data })` for each job. `cancelJobs(filter)` deletes jobs
- Due jobs are checked at startup and every 5 seconds. One atomic update claims a job, so two checks never run it at the same time
- A failing job is retried 3 times, 30 seconds apart, then marked `failed` and logged
- A job cut off by a crash runs again after 5 minutes, so handlers must be safe to repeat
- Nothing runs while MongoDB is down. Due jobs run once it is back
- Jobs of a server that Discord marks as unavailable wait until it is back, without using up retries

### Buttons, Dropdowns and Forms

- `events/interactionCreate.js` splits the `customId` at `:`. The first part is the command name and the rest are the arguments, so `rolemenu:<menuId>:<roleId>` calls `handleComponent(interaction, [menuId, roleId])` in `commands/admin/rolemenu.js`
- Keep all state in the database, so clicks still work after a restart
- The router does not check command permissions, because anyone who sees a message can click it. Check access in the handler
- An unknown prefix or an error in the handler is logged and gets a private reply
- A `customId` without `:` is skipped. Use one only with `awaitMessageComponent`, as `/xp reset` does

### Role Menus

- Logic in `utils/roleMenu.js`, command in `commands/admin/rolemenu.js`. Menus are only in MongoDB (`models/RoleMenu.js`), without a JSON backup
- The web panel (`DestroyerBot-web`) edits the same menus and posts them itself. Keep the model, `renderMenu` and `test/fixtures/roleMenuMessages.json` the same in both repos
- A menu that changed since it was loaded can't be saved (`optimisticConcurrency`). Use `save()`, because `updateOne` skips this check
- The post is drawn from the menu and never read back. Every click reads the menu from MongoDB and the member from Discord
- Clicks of one member run one at a time, so fast clicks can't leave two roles in "one" mode
- The job that deletes a server's menus is scheduled after autorole's `handleGuildRemoved`, which cancels every job of that server

### Autorole

- Logic in `utils/autorole.js`, command in `commands/admin/autorole.js`
- `utils/catchUp.js` runs autorole, leveling, role menus, birthdays, giveaways, live alerts and then tickets at startup and each time MongoDB comes back. Add new catch-up work there
- The web panel (`DestroyerBot-web`) changes the same settings directly in MongoDB and deletes from the `savedmemberroles` collection when restoring is turned off
- Give roles one ID at a time, never as an array. An array sends the full role list, which can undo a role that leveling or a role menu just gave
- Discord does not send a leaving member's roles, so the bot loads the full member list of servers that restore old roles
- The `GuildMember` partial is on, so member events can carry a member without roles or join date. Check `member.partial` before reading those

### Leveling

- Logic in `utils/leveling.js`, level formula and limits in `utils/levelCurve.js`, commands in `commands/admin/leveling.js`, `commands/admin/xp.js`, `commands/utility/rank.js` and `commands/utility/leaderboard.js`
- Member XP is only in MongoDB (`models/MemberLevel.js`), without a JSON backup. The level is calculated from the XP, not stored
- Commands use `getLevelingAsync`, and messages use `getCachedLevelingAsync`, which is up to 30 seconds old
- Every XP change is one `findOneAndUpdate` with an aggregation pipeline. Don't read XP and write it back, because messages arrive at the same time. `changeLevel` sends the new XP for every possible level, and the update uses the one for the member's current level
- `maxLevel` limits only level changes by managers. Members can pass it by chatting or through an XP change
- The web panel (`DestroyerBot-web`) changes XP directly in MongoDB, then stores a `leveling-rewards` job with `guildId`, `runAt`, `status: 'pending'` and `data: { userId, wasLowered }`. The bot updates the reward roles. Keep these names the same in both repos
- Give and remove reward roles one ID at a time, after autorole in the same listener. discord.js sends the full role list for arrays, which can undo a role that was just given
- `updateRewardRoles` runs one update at a time per member, with the roles read from Discord and the XP from MongoDB. The discord.js cache misses role changes that Discord has not reported back yet
- `runInOrder` (`utils/runInOrder.js`) queues work that must not overlap: saves of one member, their reward roles, and the settings and `/leveling` commands of one server
- `inGuild` is false for members who left or have not accepted the server rules. Set it only from `isInGuild`, at the moment of saving
- `joinedAt` shows that a member left and returned while the bot was offline. Only `handleJoin` replaces it
- The check for missed joins and leaves runs at startup, when MongoDB comes back, and when a server becomes available again
- The job that deletes a server's XP is scheduled after autorole's `handleGuildRemoved`, which cancels every job of that server

### Birthdays

- Logic in `utils/birthday.js`, date rules in `utils/birthdayDates.js`, commands in `commands/utility/birthday.js` and `commands/admin/birthday-admin.js`
- Birthdays are only in MongoDB (`models/Birthday.js`), without a JSON backup. Never write them to the logs, not even which member got the birthday role
- Saving a setting never touches a job. `syncPosts` compares the settings of every server with its planned `birthday-post` job once a minute, and replaces the job if the date, hour or timezone differ. This also covers changes in the web panel
- The post job checks the settings again, because they can change after it was planned
- `lastBirthdayPost` is claimed in one atomic update before the post is sent, and only for a later day. A failed send gives the day back for a retry. Only the post job may change this field
- Give the role after the post, and store its removal job first. The job keeps the role's ID, because the setting can change within the 24 hours. A failed removal is tried again every hour
- `leftAt` is set when a member or the bot leaves, and a MongoDB expiry index deletes the birthday 30 days later. Set it only through `savePresence` or `handleGuildRemoved`
- The web panel (`DestroyerBot-web`) changes the same settings directly in MongoDB, with the same limits. It has no access to members' birthdays

### Giveaways

- Logic in `utils/giveaway.js`, durations in `utils/duration.js`, commands in `commands/admin/giveaway.js` and `commands/admin/giveaway-settings.js`
- Giveaways and entries are only in MongoDB (`models/Giveaway.js`, `models/GiveawayEntry.js`), without a JSON backup. A MongoDB expiry index deletes both at `deleteAt`
- Status: `starting` becomes `active` or `failed`, and `active` becomes `ended` or `cancelled`. Each change is one `findOneAndUpdate` that checks the old status. If it finds nothing, something else was faster, so tell nobody twice
- The post is drawn from the giveaway and never read back. Change it only through `updatePost`, which runs in order per giveaway and reads the giveaway inside. Otherwise an old entry count could make an ended giveaway look open
- `announcement` holds winners who were not told yet. It is saved in the same update that picks them, and cleared after the message is sent. `updatePost` sends it, so running it again finishes the work after a crash
- The web panel (`DestroyerBot-web`) never posts or picks winners. It saves `request` on the giveaway and a `giveaway-request` job with `data: { giveawayId }`. The bot clears `request` in the update that carries it out, or writes the reason to `problem`. Keep the model the same in both repos
- The `giveaway-end` job ends a giveaway that is due. For one that ended before, it only updates the post, so nobody has to cancel it
- Discord and the web panel share the limits and messages. Change them in both repos
- `/giveaway` has no default permission, because Discord must show it to host roles. `mayHost` checks the member, also for the cancel button
- Host roles are changed with `$addToSet` and `$pull`, because the web panel can change the list at the same moment
- The cleanup of a removed server runs after autorole's `handleGuildRemoved`, which cancels every job of that server

### Live Alerts

- Logic in `utils/live.js`, the start and end of a stream in `utils/liveSession.js`, one file per platform in `utils/livePlatforms/`, command in `commands/admin/live.js`
- To add a platform, add its file to `utils/livePlatforms/index.js`, its rules to `utils/streamerNames.js` and its environment variables to the docs. The command and the checks read the list. Nothing outside the folder may branch on a platform's name
- Settings hold only what admins chose. `LiveChannel` holds what the bot found out about a channel, once for all servers, and only the bot writes it. `LivePost` is one post. Both are only in MongoDB, without a JSON backup
- The settings store the name from `parseStreamer`, and `LiveChannel.names` links to it, also after a rename. Keep `utils/streamerNames.js`, `test/fixtures/streamerNames.json` and the model the same in `DestroyerBot-web`
- No `LiveChannel` for a name means that it was not looked up yet. The next check does that, so the web panel only saves the settings
- Change one streamer with `addStreamerAsync`, `updateStreamerAsync` or `removeStreamerAsync`. Saving the whole list could undo a change made at the same moment
- The state is saved before anything is posted, and the `LivePost` before its message. Its unique index and the nonce stop a second post after a crash
- `deleteAt` on a `LivePost` means finished. Never touch that post again, also if an admin deleted it
- The 10 minutes before a stream counts as ended come from `endedAt`, not from a job. Checks go on, so a stream that returns needs no cleanup
- After an error, `ask` leaves a platform alone for longer each time, up to 30 minutes, or as long as the platform says. An error never counts as the end of a stream
- Never log a request's URL, its answer or the original error. YouTube's key is part of the URL. `request` makes errors that are safe to log
- YouTube allows 10,000 requests a day, so count them before you add one. `YOUTUBE_MAX_CHANNELS` limits the channels of all servers together
- The cleanup of a removed server runs after autorole's `handleGuildRemoved`, which cancels every job of that server

### Tickets

- The tests are split like the code: `test/ticket*.test.js`. They share a bot with a faked Discord in `test-helpers/ticketBot.js`, which is not in `test/` because Node runs every file there as a test
- Logic in `utils/ticket/`, one file per part (`index.js` lists what other code may use), the HTML file in `utils/transcript.js`, commands in `commands/utility/ticket.js` and `commands/admin/ticket-settings.js`
- Tickets are only in MongoDB (`models/Ticket.js`), without a JSON backup. Messages and the details from the form are never stored or logged. `isTicketThread` keeps them out of the log channel
- Every action from a command, a button or the web panel goes through `act`. It checks the person with `getAccess`, and runs one action at a time per ticket on the ticket as it is now
- Staff have Manage Server or a role of the ticket's type. The opener can only close
- To close: post the transcript, save, write the note, answer, and then call `lockClosedThread`. A message in an archived thread opens it again, so nothing may be sent after that
- `withTicket` treats an unknown channel as a deleted thread and closes the ticket. Catch errors about other channels before they get there
- The sweep runs every 5 minutes and compares `lastActivityAt` and `warnedAt` with the settings. No job is planned, so a message or a changed setting has nothing to cancel. Before a warning, it reads the last messages from Discord, in case the bot missed some
- `waitingOn` is `staff` if the opener or someone who isn't staff wrote last. Staff who open a ticket count as its member
- Change one type with `updateTicketTypeAsync`, because the web panel can change another one at the same moment
- The web panel (`DestroyerBot-web`) changes the settings, then stores a `ticket-panel` job without data. `syncPanel` posts, moves, changes or deletes the panel, and writes a problem to `panelProblem`
- For claim, unclaim, close, reopen, add and remove, the web panel saves `request` on the ticket, clears `problem`, and stores a `ticket-request` job with `data: { ticketId }`. The bot checks the person again with their current roles. It clears `request` in the update that carries it out, or writes the reason to `problem`. Keep the model the same in both repos
- Only the bot changes `nextNumber`, `panelMessageId`, `panelPostedChannelId`, `panelProblem` and `openerLeft`
- Discord reports a deleted channel without its threads, and a deleted thread only if it is in the cache. So every action, the sweep and the catch-up also notice a missing thread
- The cleanup of a removed server runs after autorole's `handleGuildRemoved`, which cancels every job of that server

### Message Logging

- Events: `messageCreate.js`, `messageDelete.js`, `messageUpdate.js`, `inviteCreate.js`, `inviteDelete.js`. The settings command is `commands/admin/log/log.js`
- The `Message` partial is off, so Discord.js skips edits and deletions of messages that are not in its cache
- The audit log tells who deleted a message, if the bot has View Audit Log

## Debugging

Unless `NODE_ENV` is `production`, the bot turns on MongoDB profiling and logs slow queries (`events/clientReady.js`).

## Code Style

Prettier (`.prettierrc.json`) and ESLint (`eslint.config.js`) set the style. A Git hook formats the code before each commit.

## Additional Documentation

- `PERMISSIONS_GUIDE.md` - Command permissions for server managers
- `memory-bank/` - Background and status of the project. `activeContext.md` has the current work and `progress.md` the status of each feature. Where they differ from the code, trust the code
