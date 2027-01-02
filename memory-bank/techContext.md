# Tech context

`bun.lock` has the exact versions. `README.md` explains the installation, scripts and environment variables.

| Part               | Used for                                                                              |
| ------------------ | ------------------------------------------------------------------------------------- |
| Node.js 20.19+     | Runs the bot                                                                          |
| Bun                | Installs packages and runs scripts                                                    |
| PM2                | Keeps the bot running                                                                 |
| Discord.js 14      | Discord gateway and API                                                               |
| Mongoose 9         | MongoDB models                                                                        |
| Pino               | Logs, as JSON in production                                                           |
| `@tcgdex/sdk`      | Pokemon cards                                                                         |
| Node's test runner | Tests in `test/`. Many need a MongoDB in `TEST_MONGO_URI`                             |
| GitHub Actions     | Formatting, lint, syntax check and tests on pull requests to `main` and `development` |

## Local files

The bot writes `data/guildSettings.json` and `data/archidektUserDecks.json` as backups. Git ignores both.
