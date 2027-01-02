# Command permissions

Choose which roles can use a command, or turn a command off for the whole server. `/permission` and `/togglecommand` need the Manage Server permission and only work in a server.

## Who can use a command

The bot checks these rules in order:

1. The server owner can use every command.
2. Nobody else can use a command that is turned off with `/togglecommand`.
3. If you set roles for a command, members need at least one of them.
4. If you set no roles, everyone can use the command. The exceptions are `/kick`, `/clean` and `/setnick`, which only the server owner can use.

Discord adds its own check for some commands. It hides admin commands such as `/log` from members without Manage Server, `/clean` from members without Manage Messages, and `/setnick` from members without Manage Nicknames. A role that you set here does not change that. Change it in Discord under **Server Settings > Integrations**.

The rules do not apply in direct messages, or to buttons, dropdowns and forms. Features with buttons, such as tickets and role menus, check the member themselves.

## Set roles for a command

| Command                               | What it does                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `/permission set <command> <role>`    | Lets a role use a command. Run it again to add more roles                                         |
| `/permission remove <command> <role>` | Takes one role off a command                                                                      |
| `/permission list`                    | Shows the commands that have roles, are turned off, or are limited to the server owner by default |
| `/permission reset`                   | Removes the roles of every command. `/kick`, `/clean` and `/setnick` are for the owner again      |

Pick the command from the list that appears while you type. The bot does not check a name that you type by hand.

If you remove the last role from a command, rule 4 applies again. Commands that `/permission list` does not show are open to everyone who can see them.

Example: let moderators and admins delete the bot's messages, then take the moderators off again.

```
/permission set command:clean role:@Moderator
/permission set command:clean role:@Admin
/permission remove command:clean role:@Moderator
```

## Turn a command off

| Command                            | What it does                                      |
| ---------------------------------- | ------------------------------------------------- |
| `/togglecommand disable <command>` | Turns a command off for everyone except the owner |
| `/togglecommand enable <command>`  | Turns it on again                                 |
| `/togglecommand status <command>`  | Shows whether it is on, and its roles             |

You can't turn off `/togglecommand`, `/permission`, `/log` or `/welcome`.

## Troubleshooting

**An admin gets "You don't have permission to use this command."** The bot looks at roles, not at Discord permissions. Add one of the admin's roles with `/permission set`, and check that the command is on with `/togglecommand status`.

**A member with the right role can't find the command.** Discord hides it. See the second check in [Who can use a command](#who-can-use-a-command).

**A new command does not appear.** Run `bun deploy-commands.js`, then restart the bot.
