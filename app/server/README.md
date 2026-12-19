# PuckBot server

This Bun server serves the PuckBot web app from `../web` and connects it to your bots' Amp threads. It listens on `127.0.0.1` only. `../../install.sh` installs and starts it.

To send, the server runs `@ampcode/sdk` `execute()` with `continue: <bot thread>` and `executor: 'orb'`, so each turn runs in the bot's own orb. It sends one message per bot at a time and queues the rest, and it streams each assistant text block to the page over server-sent events.

To show history, the server runs `amp threads list --json` every `PUCKBOT_POLL_MS` (3 s by default) and exports a bot's thread with `amp threads export` only when it changed, every 6 s while the bot works, and at least once a minute. That is how messages sent from Amp, other threads or routines reach PuckBot. Neither command runs a model, so polling costs no tokens. After Amp refuses a read ("Too many full reads of this thread"), the server waits 20 s before reading that bot again.

The Amp CLI that the SDK starts uses this computer's Amp login. The server never reads that credential and never sends it to the browser or the log.

## Add a bot

`POST /api/` with `{ name, job }` starts a private orb from an empty directory. Keep `PUCKBOT_STATE` outside any Git checkout so Amp doesn't infer a project. The server checks the thread export for a saved profile, pin and title, and the setup turn's `update_thread` result for the `bot` label, because Amp's export has no labels. With `{ name, thread, backup? }`, the server checks that this computer's Amp login can export a private, unshared orb thread. It doesn't set up a profile on import. Supplying a first backup URL for an existing bot links it without duplicating the bot. The list lives in `$PUCKBOT_STATE/bots.json`.

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUCKBOT_PORT` | `8796` | Port on `127.0.0.1`. |
| `PUCKBOT_STATE` | `~/.local/state/puckbot` | Bot list, chosen avatars and backup clones. |
| `PUCKBOT_POLL_MS` | `3000` | How often to check for changed threads. |
| `PUCKBOT_BOTS` | unset | A fixed bot list instead of `bots.json`: `id=Name=T-…[=backup URL]`, comma-separated. Disables **Add a bot**. |
| `AMP_CLI_PATH` | unset | Fallback if the bundled CLI is absent. It doesn't override the installed package. |
| `PUCKBOT_ALLOWED_LOGIN` | unset | Accept only requests that carry this Tailscale login. See below. |

## Security

The server is for one person on one computer. By default it checks that the Host header is `localhost:<port>` or `127.0.0.1:<port>`. Every `POST` needs `X-PuckBot: 1`, a custom header browsers can't send cross-origin without a successful preflight. These checks aren't a login. Local programs can send both headers and act with your Amp account.

### Optional: reach it from your phone

Use your own [Tailscale](https://tailscale.com) network. Set `PUCKBOT_ALLOWED_LOGIN` to your Tailscale login, restart the server, and run:

```sh
tailscale serve --bg --https=8796 http://127.0.0.1:8796
```

This replaces the Host check with a check of the `Tailscale-User-Login` header. Ordinary localhost requests now fail too. Use only Tailscale Serve on a trusted computer. **Never use Tailscale Funnel** or any other public tunnel. Stop with `tailscale serve --https=8796 off`, unset `PUCKBOT_ALLOWED_LOGIN` and restart PuckBot.

## API

| Request | Returns |
| --- | --- |
| `GET /api/` | Each bot's ID, name, thread, last preview and reply count. `X-PuckBot-Release` names the running commit and `X-PuckBot-Version` gives the app version |
| `GET /api/apps` | Connect apps: the owner's remote MCP servers (status, tool count, Amp's reconnect page; never the account label), Amp plugins with their tools, commands and skills, and Amp's and the owner's own skills, read with the Amp CLI at most every five minutes. `?tools=<server id>` lists one server's tools and whether each writes |
| `GET /api/usage` | Settings › Usage: each bot's Amp usage this week (Monday to Monday in the server's time zone) with cost, paid and covered credits, requests, tokens, orb runtime, orb size and models, plus its cost per day so far. Finished days are read once; today is read again at most every ten minutes (`?fresh`: 30 s). Model routing is left out |
| `GET /api/?updates` | Installed version and newer published version, or `null` for no update. The server caches GitHub results for one hour and errors for one minute. |
| `POST /api/` | Adds a bot, as described above |
| `GET /api/<bot>/messages` | The last 200 parsed messages and the history version |
| `GET /api/<bot>/conversation?with=<thread>` | Everything this bot and another thread said to each other |
| `GET /api/<bot>/events?since=<seq>` | Events: `queued`, `thinking`, `tool`, `block`, `done`, `error`, `history` and `details` |
| `POST /api/<bot>/messages` | Queues `{ id, text }` for the bot |
| `GET /api/<bot>/details` | Profile (with its description and account names), memory count, linked bots, tasks, library and routines from the bot's backup, plus its orb `size` |
| `POST /api/<bot>/puck` | Saves the bot's avatar |
| `POST /api/<bot>/prefs` | Saves `{ hidden }`, `{ pinned }`, `{ section }` (a section ID, or empty for Unassigned) or `{ react: { key, emoji } }` in `$PUCKBOT_STATE/prefs.json`. The bots never see these |
| `GET /api/sections` | The sidebar's sections in order, as `[{ id, name }]`; the entry with an empty ID marks where Unassigned sits |
| `POST /api/sections` | Replaces the list with `{ sections }`, kept in `$PUCKBOT_STATE/sections.json`. Bots in a removed section go back to Unassigned |
| `POST /api/<bot>/profile` | Queues a bot turn that sets `{ name, title, zone, publicDescription }` with `bot_profile` |
| `POST /api/<bot>/routine` | Queues a bot turn that pauses or resumes `{ id, enabled }` with `bot_routine`. Only routines the backup lists are accepted |

The details pane reads the bot's private backup project (`bot_backup`), not its live tools. The server keeps a shallow clone of each backup in `$PUCKBOT_STATE/backups/` and fetches it about once a minute.

Bots list their routines in the backup once their plugin includes the routine list; until then, and for a bot without routines, the pane shows "No routines yet". The Computer row shows whether the bot is working and its orb size, which the server reads from `amp orb system-metrics` every half hour.

The name, role label, time zone (Settings › Bot), one-line description (Manage) and routine on/off switches are the only things PuckBot edits. Saving one sends the bot one turn that calls `bot_profile` or `bot_routine`, and the chat shows that turn as one grey line. Everything else changes by asking the bot in chat.

The `PUCKBOT_DESK_*` variables and `POST /api/<bot>/cards` connect the coordinator's owner desk, which is not part of the pre-alpha release.
