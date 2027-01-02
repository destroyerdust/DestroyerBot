# DestroyerBot

[![Known Vulnerabilities](https://snyk.io/test/github/destroyerdust/DestroyerBot/badge.svg)](https://snyk.io/test/github/destroyerdust/DestroyerBot)

A Discord bot built with Discord.js v14. It welcomes members, gives out roles, runs leveling, birthdays, giveaways, live alerts and tickets, logs messages, and looks up games and weather. Server managers can change most settings with commands or on the [website](https://github.com/destroyerdust/DestroyerBot-web).

## Installation

You need Node.js 20.19 or newer, [Bun](https://bun.sh/), PM2 (`npm install -g pm2`) and a MongoDB database.

1. Clone the repository and install the dependencies:

   ```bash
   git clone https://github.com/destroyerdust/DestroyerBot.git
   cd DestroyerBot
   bun install
   ```

2. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application with a bot. Under **Bot**, turn on all three privileged intents: Presence, Server Members and Message Content. The bot can't log in without them.

3. Copy `.env.example` to `.env` and fill it in. See [Environment variables](#environment-variables).

   ```bash
   cp .env.example .env
   ```

4. Invite the bot to your server with the permissions that its features need. Each feature below lists them.

5. Send the slash commands to Discord. Do this again when a command's name, description or options change.

   ```bash
   bun deploy-commands.js
   ```

6. Start the bot:

   ```bash
   bun run dev  # Restarts when a file changes
   bun start    # Production
   bun stop
   ```

## Features

### Welcome messages

The bot greets new members in a channel. It is off by default.

**Features:**

- `/welcome channel set` chooses the channel, and `/welcome toggle` turns the messages on
- `/welcome message set` sets the text. `{user}` pings the member, and `{username}` and `{guild}` fill in names
- `/welcome status` shows the settings, and `/welcome test` sends a sample

The bot needs View Channel and Send Messages. `/welcome` is for members with Manage Server.

### Autorole

The bot gives new members and bots their roles when they join. It is off by default, and works with or without welcome messages.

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

The bot needs View Channel, Send Messages, Send Messages in Threads, Create Private Threads, Manage Threads, Embed Links, Attach Files and Read Message History. To bring in a staff role that not everyone can mention, it also needs Mention Everyone. Discord only brings in roles with fewer than 100 members, so use smaller staff roles. `/ticket-settings status` marks the ones that are too large. `/ticket-settings` is for members with Manage Server.

### Command permissions

Choose which roles can use a command with `/permission`, or turn a command off with `/togglecommand`. Only the server owner can use `/kick`, `/clean` and `/setnick` until you give them roles. Both commands are for members with Manage Server.

See the [permissions guide](PERMISSIONS_GUIDE.md) for the rules and examples.

### Message logging

The bot posts new, edited and deleted messages and created and deleted invites in a channel. It starts when you choose a channel, with all five events on.

**Setup:**

1. Choose the channel with `/log channel set`. Everyone who can read it can read the logged messages
2. Turn off what you don't need with `/log events disable`. The events are `message.create`, `message.update`, `message.delete`, `invite.create` and `invite.delete`
3. Check it with `/log events status` and `/log test`

**Limits:**

- Direct messages and messages in tickets are not logged. For messages from bots, only deletions are
- An edit or a deletion is only logged if the message was sent after the bot started and is one of the last 200 in its channel
- The bot finds out who deleted a message from the audit log, which needs View Audit Log

The bot needs View Channel, Send Messages and Embed Links, and Manage Channels to see invites. `/log` is for members with Manage Server.

## Commands

`/help` shows the same groups in the same order.

### Server info

#### Server and channels

- `/server-info` - Show the channels, roles, members and features of the server
- `/channel-info [channel]` - Show details about a channel. The default is the current one

#### Members

- `/user-info [user]` - Show details about yourself or another user
- `/avatar-info [user]` - Show your avatar or another user's, with download links

#### Roles

- `/role-info <role>` - Show the ID, color, permissions and member count of a role
- `/role-list` - List every role from highest to lowest, with member counts

### Management

#### Members and messages

- `/kick <target>` - Pretend to kick a member. Nobody is removed
- `/setnick <user> [nickname]` - Change a member's nickname, or reset it. Server owner only by default. The bot needs Manage Nicknames
- `/clean [count]` - Delete the bot's own messages in the current channel, 10 by default and up to 100. Server owner only by default. The bot needs Manage Messages

#### Logs and welcome

- `/log` - Choose where activity is logged and which events are included (channel, events, test)
- `/welcome` - Greet new members (channel, message, toggle, status, test)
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

- `/permission` - Choose which roles can use a command (list, set, remove, reset)
- `/togglecommand` - Turn a command on or off for the server (enable, disable, status)

### Games

#### World of Warcraft

- `/rio` - Look up characters, guilds and this week's Mythic+ affixes on Raider.IO (character, guild, affixes)
- `/wow` - Show the status of a realm or the price of the WoW Token (realm, token)

#### Cards and dice

- `/pokemon` - Look up Pokemon TCG cards, sets and series on TCGdex (search, random, latest, series)
- `/archidekt` - Show Magic decks from Archidekt and search them for cards (deck, search, link, unlink, default, list). `link` saves a deck to your user, so you can use its alias or leave it out
- `/roll [size] [count]` - Roll up to 10 dice, from d4 to d100. The default is one d6

### Utility

#### Bot

- `/help` - List the bot's commands. Only the bot owner sees `/3d-print-status`
- `/ping` - Check that the bot is awake
- `/bot-stats` - Show uptime, memory use and the number of servers

#### Weather

- `/weather <location> [units]` - Show the current weather, from Pirate Weather. The units are Fahrenheit (default), Celsius or Canadian. Only you see the answer

#### Owner only

- `/3d-print-status` - Show the state of a 3D printer

## Development

- `bun run dev-win` or `bun run dev-unix` - Start the bot without PM2, with readable logs
- `bun run format` - Format the code with Prettier. A Git hook also does this before each commit
- `bun run format:check` - Check the formatting
- `bun run lint` - Run ESLint
- `bun run build` - Check the JavaScript files for syntax errors
- `bun run test` - Run the tests in `test/`. Many are skipped unless `TEST_MONGO_URI` points to a MongoDB that may be emptied

GitHub Actions runs the last four on every pull request to `main` and `development`.

[CLAUDE.md](CLAUDE.md) describes the architecture and the rules of each feature. [memory-bank](memory-bank) has the background and status of the project.

## Environment variables

Put these in `.env`, which Git ignores.

Required:

| Variable                  | Value                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `CLIENT_ID`               | Application ID from the Discord Developer Portal                                                                                      |
| `GUILD_IDS`               | IDs of the servers that get every command, separated by commas. Other servers only get the commands that also work in direct messages |
| `TOKEN`                   | Bot token from the Discord Developer Portal                                                                                           |
| `MONGO_CONNECTION_STRING` | MongoDB connection string                                                                                                             |
| `MONGO_DATABASE_NAME`     | Name of the database. The website must use the same one                                                                               |

Optional:

| Variable                                       | Value                                                                                                   |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                     | Set it to `production` for JSON logs and no database profiling                                          |
| `LOG_LEVEL`                                    | `trace`, `debug`, `info`, `warn`, `error` or `fatal`. The default is `info` in production, else `debug` |
| `OWNER_ID`                                     | Your Discord user ID, for `/3d-print-status`                                                            |
| `MINI_API`                                     | Address of the 3D printer's API, for `/3d-print-status`                                                 |
| `PIRATE_WEATHER_API_KEY`                       | For `/weather`. Free at [pirateweather.net](https://pirateweather.net/)                                 |
| `NOMINATIM_CONTACT`                            | Your email address, for `/weather`. The bot sends it to OpenStreetMap, whose rules ask for a contact    |
| `BLIZZARD_CLIENT_ID`, `BLIZZARD_CLIENT_SECRET` | For `/wow`, from the [Battle.net Developer Portal](https://develop.battle.net/)                         |
| `RAIDER_IO_API_KEY`                            | `/rio` works without it. A key from [raider.io](https://raider.io/) allows more requests                |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`     | For Twitch live alerts                                                                                  |
| `KICK_CLIENT_ID`, `KICK_CLIENT_SECRET`         | For Kick live alerts                                                                                    |
| `YOUTUBE_API_KEY`                              | For YouTube live alerts                                                                                 |
| `YOUTUBE_MAX_CHANNELS`                         | How many YouTube channels the bot follows across all servers. The default is 30                         |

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

## Data

The bot stores everything in MongoDB. It also keeps a copy of the server settings in `data/guildSettings.json`. Changes from the dashboard reach the copy the next time the bot reads them. While MongoDB is down, command permissions, logging, welcome messages and autorole work from that copy. Archidekt decks have a copy of their own. Leveling, role menus, birthdays, giveaways, live alerts and tickets wait until MongoDB is back.

## Contributing

1. Fork the repository and create a branch from `development`
2. Make your change, and run the checks under [Development](#development)
3. Open a pull request to `development`

## License

MIT. See [LICENSE](LICENSE).
