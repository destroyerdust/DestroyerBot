# System patterns

`CLAUDE.md` describes the architecture and the rules of each feature. This file has the reasons behind the patterns that several features share.

- **MongoDB is the source, and the Discord message is a copy.** Role menus, giveaways and ticket panels are drawn from the database and never read back. A restart or a lost message does no harm.
- **One atomic update decides.** The bot, its jobs and the website can act at the same moment. An update that checks the old state lets only one of them win.
- **Jobs live in the database.** A timer in memory is lost on restart. Jobs can run twice after a crash, so handlers must be safe to repeat.
- **The website asks, and the bot acts.** The website saves a request and a job. The bot checks the person again, carries it out, and saves a problem if it fails. Role menu posts are the exception, because the website posts those itself.
- **Roles change one at a time.** Sending the full list can undo a role that another feature gave a moment before.
- **Cleanup waits 30 days.** A server that removes the bot and adds it again within that time keeps its data. Autorole deletes its jobs and saved roles at once, and open giveaways are cancelled. Live alerts are the only server settings that are deleted.
