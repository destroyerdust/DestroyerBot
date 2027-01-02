# Project brief

DestroyerBot is a Discord bot for server managers and gaming groups. Each server has its own settings.

## Goals

- Cover the everyday work of a server: welcome messages, roles, leveling, birthdays, giveaways, live alerts, tickets and message logs
- Answer game and weather lookups in the chat
- Let managers change settings with commands or on the website, with the same result

## Limits

- Discord.js v14 and CommonJS
- MongoDB is required. See "Guild settings" in `CLAUDE.md` for what still works while it is down
- `DestroyerBot-web` uses the same database, so a change to shared data needs a change in both repos
- Tokens, API keys, birthdays and the content of tickets never go into the logs
