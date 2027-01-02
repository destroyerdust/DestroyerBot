# Copilot instructions

DestroyerBot is a Discord bot built with Discord.js v14, CommonJS and Bun. `CLAUDE.md` describes the architecture and the rules of each feature. Read the section of a feature before you change it.

## Where things are

- `index.js` loads every file in `commands/` and `events/`.
- `events/interactionCreate.js` checks permissions, runs commands, and passes clicks and forms to a command's `handleComponent`.
- `utils/guildSettings.js` reads and writes guild settings. Use its `*Async` functions.
- `models/` has the Mongoose schemas. `DestroyerBot-web` reads and writes some of the same collections.
- `.env.example` lists the environment variables.

## Checks for a pull request

- A command exports `data` and `execute`, and `data.name` is unique.
- If `data` changed, someone has to run `bun deploy-commands.js`. Say so in the pull request.
- A command that only the owner may use by default is in `DEFAULT_RESTRICTED_COMMANDS` in `utils/guildSettings.js`.
- `handleComponent` checks the member itself. The router does not check command permissions for clicks.
- Errors and private answers use `MessageFlags.Ephemeral`.
- Errors go through `logger`, without tokens, API keys or members' private data.
- `bun run format:check`, `bun run lint`, `bun run build` and `bun run test` pass.
- `README.md`, `COMMAND_GROUPS` in `commands/utility/help.js` and the website's `src/data/documentation.js` list a new or changed command.
