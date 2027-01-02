# Product context

## Who uses it

- **Server managers** set up features, choose who can use each command, and read the log channel
- **Members** pick roles, earn XP, save their birthday, enter giveaways, open tickets and look things up
- **The bot owner** runs the bot and has `/3d-print-status`

## How it should behave

- Features that act on their own are off until a manager sets them up
- `status` subcommands show every setting and any problem, such as a missing permission
- Errors are private and say what to do next
- Work that is due while the bot or MongoDB is down happens once they are back
- Data is deleted when nobody needs it any more. The website's privacy policy lists how long each kind is kept, so update it when that changes
- Bot messages use plain words without decorative emoji
