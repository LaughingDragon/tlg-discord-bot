# Scribbles (tlg-discord-bot)

Scribbles is a Discord bot for a tabletop gaming community. It is the Discord
half of a pair: a companion web API (the community's website) decides what
should happen, and Scribbles carries it out on one Discord server. It also
forwards members' slash commands to that API and shows the answers.

Author: Liam P. Ward. Licence: GPL-3.0-or-later (see `LICENSE`).

## What it does

- **Jobs.** Every 30 seconds it sends the web API a heartbeat, fetches pending
  jobs, runs them and posts each result back. Jobs include: syncing a
  member's roles with their website account, giving or removing game roles,
  planning and applying approved changes to channels and permissions (game
  tables, video game chats, a retro gaming area, an access gate), posting,
  editing and deleting its own announcements, sending task reminders by
  direct message, and checking uploaded music tracks.
- **Slash commands.** `/link` (link a Discord account to a website account),
  plus member commands such as `/games`, `/apply`, `/roll`, `/ic`, `/log`,
  `/dj` and `/who`. The web API answers each command; Scribbles renders the
  reply. Dice are rolled in the bot with `crypto.randomInt`.
- **Game log.** At game tables whose log is switched on, it forwards messages
  from people who agreed to be logged to the web API. Nothing else is kept.
- **DJ.** Plays approved music tracks, streamed from the web API, in a voice
  channel, with a request and vote queue.
- **Chat and presence.** Simple rule-based replies when mentioned, a welcome
  line, and a "who's here" board.

It never opens a network port: every connection is outbound (to Discord and
to the web API). It works on exactly one Discord server and stops if it is in
more than one.

## The companion web API

Scribbles is written against its own API and is not useful without one. The
API must offer, over https, with the shared secret as a `Bearer` token:

- **Heartbeat** (`POST /api/scribbles/heartbeat`): receives the bot's status
  (version, uptime, server, role counts, voice and presence counts) and may
  answer with a few settings.
- **Jobs** (`GET /api/scribbles/jobs`, `POST /api/scribbles/jobs/{id}/result`):
  hands out pending jobs (`{id, type, payload}`) and records each result
  (`{status: "done", result}` or `{status: "failed", reason}`). The job types
  are the keys of `handlers` in `src/index.js`.
- **Commands** (`POST /api/scribbles/interact`): receives a slash command,
  button press or autocomplete request and answers with a response spec
  (`src/commands.js` renders it).
- **Switch** (`GET /api/scribbles/enabled`): whether the bot may change
  anything right now (a kill switch).
- Further endpoints for the optional features (account links, the game log,
  the DJ, chat and the presence board) are listed in `src/drupal.js`.

## Requirements

- Node.js 20 or later (tested with Node.js 24).
- discord.js 14.27 and @discordjs/voice 0.19 (installed from the lock file).
- ffmpeg is bundled through `ffmpeg-static` (used by the DJ only).

## Setup

```sh
git clone https://github.com/LaughingDragon/tlg-discord-bot.git
cd tlg-discord-bot
npm ci --omit=dev
cp .env.example .env            # then fill it in
cp config.example.json config.json   # then use your server's names
npm start
```

With a value missing, the bot stops at once with a "Missing configuration"
message and does not connect to Discord.

Run it under a process manager (for example a systemd service) that restarts
it on failure. Exit code 78 means "do not restart": wrong token, missing
configuration, or the bot is in more than one server.

## Configuration

### `.env` (secrets and addresses)

This public copy reads exactly the names in the table below (for example
`API_SECRET` and `API_URL`); it reads no other variable names. Environment
variables with the same names win over the file. Set `BOT_ENV_FILE` to read a
different file.

| Name | Required | What |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | yes | The bot token (Developer Portal, Bot tab). |
| `DISCORD_APP_ID` | no | The Application ID. Not used by the code yet. |
| `DISCORD_GUILD_ID` | no | The server ID. Written to `.env` on first start. |
| `API_SECRET` | yes | The shared secret the web API expects. |
| `API_URL` | yes | The web API's base address, `https://` only. |
| `BOT_CONFIG` | no | Path to the config file (default `./config.json`). |
| `DATA_DIR` | no | Folder for the bot's state files (default `./data`). |

### `config.json` (your server's names)

Copy `config.example.json` and set:

- `community_name`: used in the `/link` command description.
- `roles`: the names of the member, game master, moderators, dice bot and
  bot roles. Scribbles creates the member and game master roles if they are
  missing, and never edits the moderators or dice bot roles.
- `channels`: the announcements, looking-for-group and staff channels it may
  post in, and the channel for welcome lines.
- `game_table`: the channels each game table gets, which of them is the
  in-character channel, where a dice bot may work, and the ruleset keys
  (as the web API sends them) that get a dice bot.
- `retro_voice_channel`: the default voice channel name in the retro area.

The `data/` folder holds the bot's own state (its ledger of sent posts, link
records, command hashes). Keep it out of version control.

## Creating your own bot application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications)
   and choose **New Application**.
2. On the **Bot** tab, reset and copy the token into `DISCORD_BOT_TOKEN`.
   Turn on these **Privileged Gateway Intents**:
   - **Server Members Intent** (roles and member sync),
   - **Message Content Intent** (game log and chat),
   - **Presence Intent** (optional: the "who's here" board; without it the
     bot falls back to voice and recent activity).
3. Non-privileged intents used: Guilds, Guild Messages, Guild Voice States.
4. On **OAuth2 > URL Generator**, tick the scopes `bot` and
   `applications.commands`, and these bot permissions: Manage Roles, Manage
   Channels, Create Events, Manage Events, View Channels, Send Messages,
   Embed Links, Read Message History, Attach Files, Use Application Commands,
   Create Public Threads, Send Messages in Threads, Connect and Speak (DJ),
   and Manage Webhooks (only for `/ic` posts). Open the generated link to
   invite the bot to your one server.
5. In your server's role list, move the bot's role above the roles it must
   manage (member, game master, game roles and the dice bot role).

## Licence

Copyright (C) Liam P. Ward.

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version. It is distributed WITHOUT ANY WARRANTY. See `LICENSE`.

All dependencies use licences compatible with GPL-3.0-or-later (MIT, ISC,
BSD, 0BSD, Apache-2.0, and GPL-3.0-or-later for `ffmpeg-static`).
