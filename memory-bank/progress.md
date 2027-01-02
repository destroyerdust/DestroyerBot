# Progress

Last updated: January 2, 2027

| Feature                         | Commands                                                                                  | Status           |
| ------------------------------- | ----------------------------------------------------------------------------------------- | ---------------- |
| Command permissions             | `/permission`, `/togglecommand`                                                           | Released         |
| Message logging                 | `/log`                                                                                    | Released         |
| Welcome messages                | `/welcome`                                                                                | Released         |
| Autorole                        | `/autorole`                                                                               | Released         |
| Role menus                      | `/rolemenu`                                                                               | Released         |
| Leveling                        | `/leveling`, `/xp`, `/rank`, `/leaderboard`                                               | Released         |
| Birthdays                       | `/birthday`, `/birthday-admin`                                                            | On `development` |
| Giveaways                       | `/giveaway`, `/giveaway-settings`                                                         | On `development` |
| Live alerts                     | `/live`                                                                                   | On `development` |
| Tickets                         | `/ticket`, `/ticket-settings`                                                             | On `development` |
| Server, member and role details | `/server-info`, `/channel-info`, `/user-info`, `/avatar-info`, `/role-info`, `/role-list` | Released         |
| Messages and nicknames          | `/clean`, `/setnick`                                                                      | Released         |
| Lookups                         | `/rio`, `/wow`, `/pokemon`, `/archidekt`, `/weather`                                      | Released         |
| Bot and small commands          | `/help`, `/ping`, `/bot-stats`, `/roll`, `/3d-print-status`                               | Released         |

`/kick` is a demo. It does not remove anyone.

## Known limits

- Edits and deletions are only logged for messages in the bot's cache
- `/clean` also checks the roles in `data/guildSettings.json`. If that file is missing or old, members with an allowed role can be refused
- Copying the JSON backup into an empty database loses the log channel, log events and welcome settings, because `utils/migrateToMongoDB.js` reads their old field names
- After the last role is removed from `/kick`, `/clean` or `/setnick`, `/permission list` shows "Everyone", but only the server owner can use the command
