# DestroyerBot

[![Known Vulnerabilities](https://snyk.io/test/github/destroyerdust/DestroyerBot/badge.svg)](https://snyk.io/test/github/destroyerdust/DestroyerBot)

A personal Discord bot built with Discord.js v14, featuring utility commands, gaming stats integration, and server moderation tools.

## Installation

1. Clone the repository:

   ```bash
   git clone https://github.com/destroyerdust/DestroyerBot.git
   cd DestroyerBot
   ```

2. Install dependencies:

   ```bash
   bun install
   ```

3. Copy `.env.example` to `.env` and fill in your Discord bot details and API keys:

   ```bash
   cp .env.example .env
   ```

   Edit `.env` with your actual values. See the [Environment Variables](#environment-variables) section below for all required parameters.

## Usage

1. Deploy slash commands:

   ```bash
   bun run deploy-commands.js
   ```

   The deployment script now supports multiple guilds as configured in `.env`.

2. Start the bot:

   ```bash
   bun run dev  # For development with PM2 watch
   bun start    # For production with PM2
   bun stop     # To stop the bot
   ```

3. Invite the bot to your server with the required permissions.

## Features

### Welcome System

Let new members know they're in the right place using the `/welcome` command suite.

**Features:**

- Configure welcome channel with `/welcome channel set` plus quick status checks
- Customize welcome copy with `/welcome message set|show`, including preview output
- Toggle, status overview, and test sends (`/welcome toggle|status|test`)
- Per-guild settings persisted to MongoDB with JSON fallback for resilience

### Autorole

Give new members and bots their roles automatically with the `/autorole` command suite. It works on its own, with or without welcome messages.

**Features:**

- Up to 5 roles for members and 5 for bots (`/autorole add|remove`)
- Members in Discord's rules screening get their roles after they accept the rules
- Optional delay of up to 7 days that survives restarts (`/autorole delay`)
- Optional restore of old roles for returning members, except admin and moderation roles (`/autorole restore`)
- `/autorole status` shows every setting and any role the bot can't give out

The bot needs the Manage Roles permission, and its own role must be above every role it gives out.

### Role menus

Members pick their own roles from a message with buttons or a dropdown. Picking a role again removes it.

**Features:**

- `/rolemenu create` makes a menu, `/rolemenu add-role` fills it and `/rolemenu post` posts it, or moves it to another channel
- Buttons or a dropdown, for several roles or only one of them (`/rolemenu edit`)
- An optional role that members need before they can use the menu
- Edits change the posted message at once, in Discord or in the web panel
- Up to 25 menus per server and 25 roles per menu
- Menus are deleted 30 days after the bot leaves a server

The bot needs View Channel, Send Messages, Embed Links and Manage Roles, and its own role must be above every role in a menu. `/rolemenu` is for members with Manage Roles, who can only add roles below their own highest role. If a menu has a role that is not below it, they can't post the menu or change its required role either.

### Leveling

Members earn XP by chatting, gain levels and roles, and see where they stand. It is off by default.

**Features:**

- `/rank` and `/leaderboard` show levels, XP and positions
- 15 to 25 XP per message, at most once every 60 seconds (`/leveling xp`)
- Channels and roles that earn no XP, up to 25 each (`/leveling exclude-channel|exclude-role`). Threads follow their channel, and bots never earn XP
- Up to 25 reward roles (`/leveling reward-set|reward-remove`). Members keep them all or only the highest (`/leveling reward-mode`)
- Level-up messages in the current channel, a fixed channel or not at all (`/leveling announce`), with your own text (`/leveling message`). They only ping the member who levelled up
- `/leveling status` shows every setting and any role or channel that doesn't work
- `/xp add|remove|set|reset` changes the XP of a member, or resets the whole server. With the `unit` option set to Levels, a member moves to the start of the new level
- A maximum level that managers can give, 500 by default (`/leveling max-level`). Members can still pass it by chatting or through an XP change
- Members who leave are hidden, and get their XP and reward roles back when they return
- XP is deleted 30 days after the bot leaves a server

A new reward or reward mode applies to each member at their next level-up, return, `/xp` change or XP change on the website. After a change on the website, the bot updates the member's roles within a few seconds.

The bot needs View Channel, Send Messages, Embed Links and Manage Roles, and its own role must be above every reward role. `/leveling` and `/xp` are for members with Manage Server.

### Birthdays

Members save their birthday, and the bot congratulates them on the day. It is off by default.

**Features:**

- `/birthday set` saves a birthday in this server. The year is optional and only used to show an age
- One post a day for everyone with a birthday, which pings only them. It never goes out twice for the same day, so a birthday saved after the post hour is first celebrated next year
- `/birthday upcoming` lists the next 10 birthdays, and `/birthday show` shows one
- Members decide if their age is shown, and can hide from both lists (`/birthday privacy`)
- Admins choose the channel, message, hour and timezone (`/birthday-admin channel|message|time`). The default is 9 AM in New York
- An optional role for 24 hours (`/birthday-admin role`)
- `/birthday-admin status` shows every setting and any role or channel that doesn't work, and `/birthday-admin test` sends a sample post
- February 29 is celebrated on February 28 in years without a leap day
- A birthday is deleted 30 days after the member or the bot leaves the server

A changed setting applies within about a minute. If the bot was offline at the chosen hour, it posts when it is back on the same day.

The bot needs View Channel and Send Messages, plus Manage Roles for the birthday role. Its own role must be above the birthday role. `/birthday-admin` is for members with Manage Server.

### Giveaways

A host posts a giveaway with an Enter button and an end time. The bot picks random winners when the time runs out.

**Features:**

- `/giveaway start` posts a giveaway for 1 to 20 winners that runs from 1 minute to 60 days. Write the duration like `2d 6h`
- Optional rules: a required role, a minimum account age and a minimum time in the server
- A click on Enter enters once. A second click offers to leave. The number of entries is public and updates within about 10 seconds
- Winners are pinged in the channel, and nobody else is. Members who left or lost the required role can't win
- `/giveaway end` ends one early, `/giveaway cancel` ends one without winners, and `/giveaway list` shows the active ones
- `/giveaway reroll` replaces one winner or all of them, up to 30 days after the end. It never picks an earlier winner of the same giveaway
- Up to 10 active giveaways per server
- A giveaway that ended while the bot was offline ends when it is back. Late entries don't count
- If the post was deleted, the giveaway ends without winners
- Giveaways and their entries are deleted 30 days after the end, or 30 days after the bot leaves the server

Hosts are members with Manage Server and members with a host role (`/giveaway-settings host-role`). A host can post in every channel where the bot can post. `/giveaway-settings dm-winners` also sends winners a DM, and `/giveaway-settings status` shows both settings.

The same can be done in the web panel by members with Manage Server.

The bot needs View Channel, Send Messages, Embed Links and Read Message History.

### Live alerts

The bot posts in a channel when a followed streamer goes live on Twitch, Kick or YouTube. It is off by default.

**Features:**

- `/live add` follows a streamer by name or link, up to 25 per server. Each one can have their own channel, message and role (`/live edit`)
- The post shows the title, game, preview picture and start time, with a Watch button. It follows a new title or game within about 5 minutes
- Twitch and Kick alerts arrive within about 2 minutes, YouTube alerts within about 6
- One post per stream. A stream that drops and is back within 10 minutes keeps its post
- After the stream, the post says that it ended and how long it was, or it is deleted (`/live on-end`)
- An optional role to ping (`/live role`) and your own text (`/live message`). Nobody else is pinged
- A streamer who was already live when you added them is only posted if the stream began in the last 10 minutes
- YouTube Premieres are ignored. A scheduled stream is posted once it starts
- `/live list` shows who is live now, `/live status` shows every setting and any problem, and `/live test` sends a sample
- The settings are deleted 30 days after the bot leaves a server

Each platform needs its own keys. See [Keys for live alerts](#keys-for-live-alerts). The bot runs without them, and `/live` says which platforms aren't set up.

The bot needs View Channel, Send Messages and Embed Links. To ping a role that not everyone can mention, it also needs Mention Everyone. `/live` is for members with Manage Server.

### Tickets

Members click a button to talk to staff in private. Each ticket is a private thread. It is off until an admin adds a ticket type and posts the panel.

**Setup:**

1. `/ticket-settings type-add` adds a type with a staff role. There can be up to 10 types, each with up to 10 staff roles (`/ticket-settings staff-role`)
2. `/ticket-settings transcripts` sets the channel for transcripts. Use a channel that only staff can see
3. `/ticket-settings panel` posts the message that members click

**Features:**

- The panel shows a button for one type, or a dropdown for several. A short form asks for a subject and details
- Only the member, the staff of that type and people who were added can see a ticket. Anyone with Manage Threads in the panel's channel can also see every ticket
- 1 open ticket per member, or up to 5 (`/ticket-settings limit`)
- The member or staff can close a ticket, with the button or `/ticket close`. Only staff can claim, reopen, and add or remove people
- Closing posts the transcript as an HTML file, then locks and archives the thread. If the transcript can't be posted, the ticket stays open and says why
- Attachment links in a transcript stop working after a while, because Discord's links expire. The files stay in the thread
- A ticket without messages for 7 days closes, with a warning 24 hours before. `/ticket-settings auto-close` changes this to 1 to 30 days, or turns it off. With 1 day, the warning comes 12 hours before
- `/ticket list` shows the tickets that you can answer, with those that wait on staff first
- `/ticket-settings status` shows every setting and any problem
- Messages in tickets are not copied to the log channel
- The record of a ticket is deleted 90 days after it closes, or 30 days after the bot leaves the server. The thread and the transcript stay in Discord until someone deletes them

Staff are members with Manage Server and members with a staff role of that type. If a type is removed, only members with Manage Server can work on its tickets.

The bot needs View Channel, Send Messages, Send Messages in Threads, Create Private Threads, Manage Threads, Embed Links, Attach Files and Read Message History. To bring in a staff role that not everyone can mention, it also needs Mention Everyone. `/ticket-settings` is for members with Manage Server.

### Permission System

DestroyerBot includes a comprehensive role-based permission system that allows server administrators to control which roles can use specific commands.

**Features:**

- Per-guild configuration with local JSON storage
- Role-based access control for any command
- 5 admin commands for managing permissions and logging (requires `Manage Server`)
- Autocomplete support for easy command selection
- Guild-only admin commands (cannot be used in DMs)

**Admin Commands:**

- `/permission` - Manage command role permissions (4 subcommands: `list`, `reset`, `set`, `remove`)
- `/log` - Configure logging channels and event toggles (including channel set/status and test)

📖 **[View Complete Permission System Documentation](PERMISSIONS_GUIDE.md)**

### Message Logging System

An automated moderation logging system that tracks message activities in Discord servers.

**Features:**

- Automatic logging of message creation, deletion, and invite create/delete events
- Detailed embeds showing author, channel, timestamp, and content (when available)
- Audit log integration to identify who deleted messages
- Per-guild configuration with enable/disable toggles
- Extensive debugging support for troubleshooting
- Human-readable embed format with clear information

**Requirements:**

- Bot needs `View Audit Logs` permission for deletion details
- Bot needs `Message Content Intent` enabled in Developer Portal (privileged intent)
- Guild members need appropriate permissions for admin commands

**What Gets Logged:**

- **Message Creations**: Who posted, where, when, and the message content (if bot has proper intents)
- **Message Deletions**: Who deleted, which message was removed, original author, and content (when cached)
- **Invite Creations**: Channel, code, inviter, max uses, and expiry
- **Invite Deletions**: Channel, code, inviter (if available), max uses, and expiry
- **Filtering**: Bot messages and DMs are automatically excluded

**Setup Steps:**

1. Set the log channel: `/log channel set #logs`
2. Enable features: `/log events enable message.create`, `/log events enable message.delete`, `/log events enable invite.create`, `/log events enable invite.delete`
3. Enable Message Content Intent in [Discord Developer Portal](https://discord.com/developers/applications) under Bot settings
4. Restart bot and test by creating/deleting messages

---

## Commands

`/help` shows the same groups in the same order.

### Server info

#### Server and channels

- `/server-info` - Display comprehensive server information including channels, roles, members, and features
- `/channel-info [channel]` - Display detailed information about a channel (defaults to current channel, supports all channel types)

#### Members

- `/user-info` - Display info about yourself
- `/avatar-info [user]` - Display a user's avatar with high-quality image and download links (defaults to command user)

#### Roles

- `/role-info <role>` - Display detailed information about a server role (ID, color, permissions, member count, etc.)
- `/role-list` - Display a complete list of all server roles sorted by hierarchy with member counts

### Management

#### Members and messages

- `/kick` - Select a member and kick them (note: this is a demo command)
- `/setnick` - Set a member's nickname in the server (server owner only by default, configurable via permission system)
- `/clean` - Delete bot messages in the current channel (server owner only by default, configurable via permission system)

#### Logs and welcome

- `/log` - Configure logging (channel, event toggles, status, test)
- `/welcome` - Configure the welcome system (channel, message, toggle, status, test)
- `/autorole` - Give new members roles automatically (status, toggle, add, remove, delay, restore)
- `/rolemenu` - Let members pick their own roles (create, add-role, remove-role, edit, post, list, delete)

#### Leveling

- `/rank [user]` - Show your level, XP and position, or another member's
- `/leaderboard [page]` - Show the members with the most XP, ten per page
- `/leveling` - Configure leveling (status, toggle, xp, announce, message, exclude-channel, exclude-role, reward-set, reward-remove, reward-mode, max-level)
- `/xp` - Change the XP and levels of members (add, remove, set, reset)

#### Birthdays

- `/birthday` - Save your birthday, and see when others have theirs (set, remove, show, upcoming, privacy)
- `/birthday-admin` - Configure birthday posts (status, toggle, channel, message, time, role, show-age, set, remove, test)

#### Giveaways

- `/giveaway` - Run giveaways and pick random winners (start, end, cancel, reroll, list). Only for hosts
- `/giveaway-settings` - Choose who can run giveaways and how winners are told (status, host-role, dm-winners)

#### Live alerts

- `/live` - Tell the server when streamers go live (add, edit, remove, list, toggle, channel, message, role, on-end, status, test)

#### Tickets

- `/ticket` - Work on private tickets (close, claim, unclaim, reopen, add, remove, list). Members can only close their own
- `/ticket-settings` - Choose ticket types, staff and the panel (status, type-add, type-edit, type-remove, staff-role, panel, transcripts, limit, auto-close)

#### Command access

- `/permission` - Manage command-level permissions
  - `list` - View all configured permissions and disabled commands
  - `reset` - Clear all role restrictions
  - `set` - Add a role restriction to a command
  - `remove` - Remove a role restriction from a command
- `/togglecommand` - Enable or disable individual commands per guild

### Games

#### World of Warcraft

- `/rio` - Raider IO World of Warcraft information
  - `character` subcommand with required `realm` option
  - `guild` subcommand with required `realm` option

- `/wow` - World of Warcraft information and utilities
  - `realm` subcommand with required `realm` option and optional `region` option: Get realm status, population, and connected realm information
  - `token` subcommand with optional `region` option: Get current WoW Token prices and market data
  - Uses Blizzard API (requires `BLIZZARD_CLIENT_ID` and `BLIZZARD_CLIENT_SECRET` environment variables)

#### Cards and dice

- `/pokemon` - Pokemon TCG card information
  - `search` subcommand with required `query` option: Search cards by name (e.g., "charizard")
  - `random` subcommand: Get a random Pokemon card
  - Uses Pokemon TCG API (free with API key)
  - Shows card images, stats, types, prices, and more

- `/archidekt` - Archidekt deck lookup and card search
  - `deck` subcommand with optional `deck` (ID or Alias) (uses your default linked deck if omitted): Show deck summary, owner, and card count
  - `search` subcommand with required `query` and optional `deck` (ID or Alias): Find cards by `oracleCard.name` (case-insensitive) with safe, truncated results
  - `link` (with optional alias + default flag) / `unlink` (by deck ID or alias) / `default` (show or set) / `list` to manage multiple linked decks per user

- `/roll` - Roll dice of various types

### Utility

#### Bot

- `/help` - Display comprehensive information about all available bot commands (owner-only commands are hidden from regular users)
- `/ping` - Replies with Pong!
- `/bot-stats` - Display bot statistics and status

#### Weather

- `/weather` - Get current weather for a location
  - Required `location` option: City name (e.g., "New York" or "London,UK")
  - Optional `units` option: Temperature units (Celsius (default), Fahrenheit, or Canadian)
  - Uses Pirate Weather API (free, government weather data)
  - Responses are private/ ephemeral (only visible to the command user)

#### Owner only

- `/3d-print-status` - Check 3D print status (private command, only accessible by bot owner and hidden from help for regular users)

## Development

### Scripts

- `bun run dev` - Start the bot with PM2 watch mode
- `bun run dev-win` / `bun run dev-unix` - Platform-specific development commands
- `bun start` - Start the bot in production mode with PM2
- `bun stop` - Stop the bot
- `bun run format` - Format code with Prettier
- `bun run format:check` - Check code formatting with Prettier
- `bun run test` - Run the tests in `test/`

### Tools

- **ESLint**: Code linting with `eslint.config.js` configuration
- **Prettier**: Code formatting with `.prettierrc.json` configuration
- **Pino**: Advanced logging library for better log management
- **Husky**: Pre-commit hook runs `bun format` to enforce Prettier before commits (installed via the `prepare` script run during `bun install`; if the hook is missing, run `bun run prepare`)

### Project Documentation

The project includes comprehensive memory bank documentation located in `/memory-bank/`:

- **projectbrief.md** - Project overview, core requirements, and success criteria
- **productContext.md** - Product vision, problems solved, and user experience goals
- **systemPatterns.md** - System architecture, design patterns, and implementation flows
- **techContext.md** - Technology stack and development setup
- **activeContext.md** - Current work focus, recent changes, and next steps
- **progress.md** - Feature status, development progress, and future roadmap

These files provide detailed context for understanding the project architecture and contributing effectively.

## Deployment

The bot is designed to run with PM2 for process management. Use the provided scripts or run PM2 commands directly.

For production deployment, ensure you have PM2 installed globally and set up your environment variables.

## Environment Variables

Create a `.env` file in the root directory (automatically ignored by .gitignore). Full configuration example:

```
CLIENT_ID=your_discord_client_id
GUILD_IDS=your_guild_id_1,your_guild_id_2
TOKEN=your_discord_bot_token
OWNER_ID=your_discord_user_id
MINI_API=your_3d_printer_api_endpoint_url
PIRATE_WEATHER_API_KEY=your_pirate_weather_api_key
POKEMON_API_KEY=your_pokemon_tcg_api_key
RAIDER_IO_API_KEY=your_raider_io_api_key
BLIZZARD_CLIENT_ID=your_blizzard_api_client_id
BLIZZARD_CLIENT_SECRET=your_blizzard_api_client_secret
TWITCH_CLIENT_ID=your_twitch_client_id
TWITCH_CLIENT_SECRET=your_twitch_client_secret
KICK_CLIENT_ID=your_kick_client_id
KICK_CLIENT_SECRET=your_kick_client_secret
YOUTUBE_API_KEY=your_youtube_api_key
NOMINATIM_CONTACT=your_contact_email_for_geocoding
MONGO_CONNECTION_STRING=mongodb+srv://username:password@cluster.mongodb.net/
MONGO_DATABASE_NAME=database_name
LOG_LEVEL=debug
```

### Configuration Parameters:

- `CLIENT_ID`: Your Discord application client ID
- `GUILD_IDS`: Comma-separated list of server/guild IDs for command deployment
- `TOKEN`: Your Discord bot token from the Discord Developer Portal
- `OWNER_ID`: Your Discord user ID (required for private commands like 3d-print-status)
- `MINI_API`: URL for your 3D printer's telemetry API (required for 3d-print-status command)
- `PIRATE_WEATHER_API_KEY`: Free API key obtained from [pirateweather.net](https://pirateweather.net/) (required for weather command)
- `POKEMON_API_KEY`: Free API key obtained from [pokemontcg.io](https://pokemontcg.io/) (required for pokemon command)
- `RAIDER_IO_API_KEY`: Optional API key obtained from [raider.io](https://raider.io/) (provides higher rate limits for WoW character/guild lookups)
- `BLIZZARD_CLIENT_ID`: Your Blizzard API client ID obtained from [Battle.net Developer Portal](https://develop.battle.net/) (required for wow command)
- `BLIZZARD_CLIENT_SECRET`: Your Blizzard API client secret obtained from [Battle.net Developer Portal](https://develop.battle.net/) (required for wow command)
- `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`: Optional, for Twitch live alerts
- `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`: Optional, for Kick live alerts
- `YOUTUBE_API_KEY`: Optional, for YouTube live alerts
- `YOUTUBE_MAX_CHANNELS`: Optional. How many YouTube channels the bot follows across all servers (default: 30)
- `MONGO_CONNECTION_STRING`: MongoDB connection string for database storage
- `MONGO_DATABASE_NAME`: Name of the MongoDB database to use
- `LOG_LEVEL`: Set the logging level (default: info, options: trace, debug, info, warn, error, fatal)
- `NOMINATIM_CONTACT`: Contact email used with the Nominatim geocoding API (per their usage policy)

### Keys for live alerts

All three are free. Restart the bot after you add a key.

**Twitch**

1. Turn on two-factor authentication for your Twitch account
2. Open the [Twitch developer console](https://dev.twitch.tv/console/apps) and click Register Your Application
3. Enter a name and `http://localhost` as the OAuth redirect URL. The bot doesn't use the URL
4. Pick a category, set the client type to Confidential and click Create
5. Click Manage. Copy the client ID to `TWITCH_CLIENT_ID`, then click New Secret and copy it to `TWITCH_CLIENT_SECRET`

**Kick**

1. Turn on two-factor authentication for your Kick account
2. Open the [Developer tab](https://kick.com/settings/developer) in your account settings and create an app
3. Enter a name and `http://localhost` as the redirect URL. The bot doesn't use the URL and needs no scopes
4. Copy the client ID to `KICK_CLIENT_ID` and the client secret to `KICK_CLIENT_SECRET`

**YouTube**

1. Create a project in the [Google Cloud console](https://console.cloud.google.com/)
2. Open APIs & Services, then Library, and enable YouTube Data API v3
3. Open Credentials and create an API key. Restrict it to YouTube Data API v3
4. Copy it to `YOUTUBE_API_KEY`

YouTube allows 10,000 requests a day, and each followed channel uses 288. Raise `YOUTUBE_MAX_CHANNELS` only after Google gave your project a higher limit. When the limit is reached, YouTube alerts stop until midnight in California.

## Database

The bot uses MongoDB with Mongoose for persistent data storage, including guild settings, permissions, logging configurations, member XP, birthdays, giveaways, live alerts, and tickets. Configure the `MONGO_CONNECTION_STRING` and `MONGO_DATABASE_NAME` environment variables to connect to your MongoDB instance.

## Logging

Logs are handled by the Pino logger library and output through PM2.

## Contributing

1. Fork the repository
2. Create a feature branch
3. Run `bun run format` before committing
4. Submit a pull request

## License

ISC License - see LICENSE file for details
