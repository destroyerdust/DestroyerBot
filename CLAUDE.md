# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

DestroyerBot is a personal Discord bot built with Discord.js v14. Features include utility commands, gaming stats integration (WoW/Raider.IO, Pokemon TCG), server moderation tools, a role-based permission system, and message logging capabilities.

**Key Tech Stack:**

- Discord.js v14 (slash commands, embeds, autocomplete)
- MongoDB + Mongoose (persistent storage with optimized indexes)
- PM2 (process management, development watch mode)
- Pino (structured logging)
- Node.js 20.19+ (`engines` in `package.json`)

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
# The scheduler, leveling, role menu, birthday, giveaway, live alert and ticket tests are skipped unless TEST_MONGO_URI points to a throwaway MongoDB. CI provides one
bun run test

# Check the bot's JavaScript files for syntax errors (creates no build output)
bun run build
```

### Running Individual Commands

- **Direct execution:** `node .` (no PM2, good for immediate testing)
- **Windows dev with pretty logs:** `bun run dev-win` (pipes to pino-pretty)
- **Unix dev with pretty logs:** `bun run dev-unix`

### Command Deployment

Discord shows a changed `SlashCommandBuilder` (name, description, options, contexts) only after `node deploy-commands.js` runs, so run it after any such change.

## High-Level Architecture

### Bot Initialization Flow (index.js)

1. Load environment variables from `.env`
2. Create Discord Client with required Gateway Intents (Guilds, GuildMembers, GuildMessages, GuildPresences, GuildVoiceStates, GuildInvites, MessageContent)
3. **Recursive Command Discovery:** Scan `commands/` directory recursively, load all `.js` files, store in `client.commands` Collection keyed by `command.data.name`
4. **Event Handler Registration:** Load all event modules from `events/`, register as `client.on()` or `client.once()` based on `event.once` property
5. On `clientReady` event (`events/clientReady.js`):
   - Connect to MongoDB via `utils/database.js`
   - Run automatic migration from JSON to MongoDB (`utils/migrateToMongoDB.js`)
   - Enable database performance monitoring in non-production environments
6. **Runtime Command Execution (`events/interactionCreate.js`):**
   - Listen for `interactionCreate` events
   - Handle autocomplete requests via `command.autocomplete(interaction)`
   - **Permission Validation:** Check role-based permissions via `hasCommandPermissionAsync(guildId, commandName, member)` from `utils/guildSettings.js`
   - Execute command via `command.execute(interaction)`
   - **Buttons, dropdowns and forms:** Call `command.handleComponent(interaction, args)` of the command named at the start of the `customId`. See "Buttons, Dropdowns and Forms"

### Data Persistence: Dual-Layer Architecture

**MongoDB Primary + JSON Backup Strategy:**

- All guild settings stored in MongoDB (`models/GuildSettings.js`) as primary data source
- JSON file (`data/guildSettings.json`) maintained as backup/fallback
- All write operations update both MongoDB and JSON
- Read operations prefer MongoDB, fall back to JSON on connection failure
- Automatic migration on startup converts legacy JSON-only data to MongoDB

**GuildSettings Model Structure:**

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

**Indexes:** Defined by name in `models/GuildSettings.js` (`guild_disabled_commands`, `guild_log_channel`, `guild_welcome_settings` and others).

### Permission System

**Role-Based Access Control (RBAC):**

- Permissions stored per-guild in `commandPermissions` Map
- **Default-Restricted Commands:** `['kick', 'clean', 'setnick']` (defined in `utils/guildSettings.js:13`)
- Server owner always bypasses all permission checks
- If a command has no configured roles AND is not default-restricted → everyone can use it
- If a command has no configured roles AND is default-restricted → only owner can use it
- If a command has configured roles → only users with those roles (or owner) can use it
- A disabled command (`/togglecommand`) is blocked for everyone except the owner, whatever its roles

**Permission Check Flow (`events/interactionCreate.js`):**

1. Command received → Check if in guild (skip permission check for DMs)
2. Call `hasCommandPermissionAsync(guildId, commandName, member)`
3. If permission denied → reply with ephemeral error, log warning
4. If permission granted → execute command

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

**Command Organization:**

- Commands organized in `commands/<category>/<name>.js`
- Categories: `admin`, `games`, `hardware`, `moderation`, `pokemon`, `utility`, `weather`
- Further subdivision: `admin/log/`, `admin/welcome/`, `utility/info/`, `utility/status/`
- Loader in `index.js` recursively discovers all `.js` files via `getAllJsFiles()` function
- Multi-subcommand commands (4+ related operations) are consolidated into single files (e.g., `/permission`, `/log`, `/welcome`)

### Event Handler Contract

**Required Exports:**

```javascript
module.exports = {
  name: 'eventName', // Discord.js event name (e.g., 'messageCreate')
  once: false, // true for one-time listeners
  execute(...args) {
    // Event handling logic
    // Process event
  },
}
```

Events in `events/` directory: `channelDelete.js`, `clientReady.js`, `guildAvailable.js`, `guildCreate.js`, `guildDelete.js`, `guildMemberAdd.js`, `guildMemberAddAutorole.js`, `guildMemberRemove.js`, `guildMemberUpdate.js`, `interactionCreate.js`, `inviteCreate.js`, `inviteDelete.js`, `messageCreate.js`, `messageCreateLeveling.js`, `messageCreateTicket.js`, `messageDelete.js`, `messageUpdate.js`, `presenceUpdate.js`, `threadDelete.js`, `voiceStateUpdate.js`

### Database Query Patterns

**Prefer Async MongoDB Functions:**

- Use `*Async()` variants from `utils/guildSettings.js` (e.g., `hasCommandPermissionAsync`, `getGuildSettingsAsync`)
- These handle MongoDB-first with automatic JSON fallback
- For batch operations, use `getMultipleGuildSettings()` or `checkMultiplePermissions()` to reduce query count

**Common Utility Functions:**

- `utils/guildSettings.js` - All guild settings operations (permissions, logging, welcome messages)
- `utils/database.js` - MongoDB connection management, performance monitoring, index analysis
- `utils/discordErrors.js` - Tells errors that Discord will repeat from outages, and deleted messages. Use it instead of comparing codes
- `utils/guildCleanup.js` - Deletes what a feature stored about a server 30 days after the bot left. Leveling, role menus and live alerts use it
- `utils/runSteps.js` - Runs the steps of an event or the catch-up. To react to a server that the bot leaves, add a line to `STEPS` in `events/guildDelete.js`
- `models/GuildSettings.js` - Mongoose schema with `findOrCreate()` static method

## Important Conventions

### Command Development

1. **Command Naming:** `command.data.name` must be unique across all commands (loader uses this as Collection key)
2. **Guild vs Global Commands:** Commands whose contexts include `InteractionContextType.BotDM` (`1`) are also deployed globally; all commands are deployed to guilds specified in `GUILD_IDS` env var
3. **Ephemeral Replies:** Use `{ flags: MessageFlags.Ephemeral }` for private user responses (permissions errors, sensitive info)
4. **Embeds for Rich Output:** Use EmbedBuilder for formatted responses (see `commands/utility/help.js`)

### Permission System Updates

When adding default-restricted commands:

1. Update `DEFAULT_RESTRICTED_COMMANDS` Set in `utils/guildSettings.js:13`
2. `commands/admin/permission.js` imports the Set, so `/permission list` picks up the change
3. Document the restriction in README.md

### Permission Management Command

The `/permission` command consolidates all permission management functionality into a single command with 4 subcommands:

- `/permission list` - Display all configured command permissions and disabled commands
- `/permission reset` - Clear all role restrictions (reset to default access)
- `/permission set <command> <role>` - Add a role restriction to a command
- `/permission remove <command> <role>` - Remove a role restriction from a command

**File location:** `commands/admin/permission.js`

### Logging

- Use the centralized `logger` from `logger.js` (Pino-based)
- Include structured context: `logger.info({ guildId, userId, commandName }, 'Message')`
- Respect `LOG_LEVEL` environment variable (trace, debug, info, warn, error, fatal)
- Development: Pretty-printed logs via pino-pretty
- Production: JSON logs for aggregation

### Error Handling

- **Command-level:** Wrap `command.execute()` in try/catch, reply with ephemeral error message
- **Permission errors:** Logged at WARN level (security-relevant), shown as ephemeral to user
- **Database errors:** Logged at ERROR level, fallback to JSON, bot continues running
- **API errors:** Timeout handling (3-5s), user-friendly error messages, detailed logging

## Integration Points

### External APIs

- **Raider.IO:** WoW character/guild stats (`/rio` command) - Optional API key in `RAIDER_IO_API_KEY`
- **Blizzard API:** WoW realm status, token prices (`/wow` command) - Requires `BLIZZARD_CLIENT_ID` and `BLIZZARD_CLIENT_SECRET`
- **TCGdex:** Card, set and series lookup (`/pokemon` command) through `@tcgdex/sdk` - No API key
- **Pirate Weather API:** Weather data (`/weather` command) - Requires `PIRATE_WEATHER_API_KEY` from pirateweather.net. Geocoding uses Nominatim and requires `NOMINATIM_CONTACT`, a valid contact email
- **Twitch, Kick and YouTube:** Live alerts (`/live` command). Each one is optional and needs `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, `KICK_CLIENT_ID` and `KICK_CLIENT_SECRET`, or `YOUTUBE_API_KEY`
- **3D Printer API:** Custom hardware monitoring (`/3d-print-status` command, owner-only) - Requires `MINI_API` endpoint URL

### Environment Variables

Required in `.env` file:

- `CLIENT_ID` - Discord application client ID
- `GUILD_IDS` - Comma-separated guild IDs for command deployment
- `TOKEN` - Discord bot token
- `OWNER_ID` - Discord user ID for owner-only commands
- `MONGO_CONNECTION_STRING` - MongoDB connection string
- `MONGO_DATABASE_NAME` - MongoDB database name
- `LOG_LEVEL` - Logging verbosity (default: info)

Optional (feature-specific):

- `MINI_API`, `PIRATE_WEATHER_API_KEY`, `NOMINATIM_CONTACT`, `RAIDER_IO_API_KEY`, `BLIZZARD_CLIENT_ID`, `BLIZZARD_CLIENT_SECRET`, `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`, `YOUTUBE_API_KEY`, `YOUTUBE_MAX_CHANNELS`

## Critical Implementation Details

### Command Loader Keying

- `client.commands.set(command.data.name, command)` in `index.js`
- Changing `data.name` breaks references - update all code that looks up the command

### Deploy Script Logic (deploy-commands.js)

- Discovers commands via `getCommandFiles()` recursive scan
- **Global detection:** Checks if `command.data.contexts?.includes(1)` (`InteractionContextType.BotDM`; `Guild` is `0`)
- Deploys to all guilds in `GUILD_IDS` + deploys global commands application-wide
- Validates `data` and `execute` properties exist before deployment

### Database Migration

- Automatic migration from JSON to MongoDB on bot startup (`events/clientReady.js`)
- Migration script: `utils/migrateToMongoDB.js`
- Checks for existing data in MongoDB before migrating
- Preserves JSON file as backup even after migration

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
- Unlike the other settings, reads and writes throw while MongoDB is down, so commands can say so. Commands use `getLevelingAsync`, and messages use `getCachedLevelingAsync`, which is up to 30 seconds old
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

### Message Logging System

- Events: `messageCreate.js`, `messageDelete.js`, `messageUpdate.js`, `inviteCreate.js`, `inviteDelete.js`
- Configuration via `/log` command (channel/events/test)
- Requires `Message Content Intent` enabled in Discord Developer Portal (privileged intent)
- Audit log integration for deletion tracking (requires `View Audit Logs` permission)

## Testing and Debugging

### Quick Debug Workflow

1. Make code changes
2. If command structure changed: `node deploy-commands.js`
3. Run `node .` for immediate testing (no PM2, direct console output)
4. Check logs for errors with structured context
5. Test in Discord with slash command

### Performance Monitoring

- Development mode enables slow query logging (> 100ms)
- Periodic performance checks every 30 minutes (`events/clientReady.js`)
- Database metrics available via `utils/database.js` functions:
  - `analyzeIndexUsage()` - Index usage statistics
  - `getDatabaseMetrics()` - Database size, collections, indexes
  - `getSlowQueries(limit)` - Recent slow queries from system.profile

### Common Pitfalls

1. **Forgot to deploy:** Command changes not reflected in Discord → Run `node deploy-commands.js`
2. **Permission system not checked:** New restricted command accessible to everyone → Add to `DEFAULT_RESTRICTED_COMMANDS` or configure roles
3. **MongoDB connection failure:** Bot continues with JSON fallback, but slower performance
4. **Missing Message Content Intent:** Message logging shows empty content → Enable in Discord Developer Portal
5. **Command name collision:** Loader overwrites previous command → Ensure unique `data.name` values

## Code Style and Formatting

- **ESLint:** Configuration in `eslint.config.js`
- **Prettier:** Configuration in `.prettierrc.json`
- Run `bun run format` before committing
- Check formatting with `bun run format:check`

## Additional Documentation

Project background in `memory-bank/`. It is not updated with every change, so trust the code where they differ:

- `projectbrief.md` - Project overview, requirements, success criteria
- `productContext.md` - Product vision, user experience goals
- `systemPatterns.md` - Detailed architecture, design patterns, data flows
- `techContext.md` - Technology stack, development setup
- `activeContext.md` - Current work focus, recent changes
- `progress.md` - Feature status, roadmap
