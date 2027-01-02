# Active context

Last updated: January 2, 2027

## Not released yet

These are on `development` but not on `main`:

- Birthdays (#146)
- Giveaways (#147)
- Tickets (#148)
- Live alerts (#149)
- Autorole keeps roles that are given at the same moment (#159)

The matching website pages are on `development` in `DestroyerBot-web`. Release both repos together.

## Before the release

- Add the Twitch, Kick and YouTube keys to `.env` for the platforms you want. See "Keys for live alerts" in `README.md`
- Run `bun deploy-commands.js`, because there are new commands

## Next

- One shared cache for guild settings, to make fewer MongoDB calls (#152)
