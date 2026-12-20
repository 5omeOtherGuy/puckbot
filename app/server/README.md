# PuckBot server

This Bun server serves the PuckBot web app from `../web` and connects it to your bots' Amp threads. It listens on `127.0.0.1` only. `../../install.sh` installs and starts it.

The server talks to bots through [Amp's Threads API](https://ampcode.com/api/external) with a personal access token in `AMP_THREADS_TOKEN`. Create the token in Amp's settings for your whole account, not a workspace, with only `amp.api:threads:write`, `amp.api:threads.meta:read`, `amp.api:threads.meta:write` (to pin new bots) and `amp.api:threads.contents:read`. The server never logs the token or sends it to the browser.

To send, the server posts the message to the bot's thread with a message ID derived from the page's job ID, so a retry after a timeout never adds a second message. It sends one message per bot at a time and queues the rest. It then reads the thread's state and messages every 2 s and sends each finished assistant message to the page over server-sent events. The API has no live stream, so a reply appears message by message, a few seconds after each one finishes.

To show history, the server reads each bot's thread state every `PUCKBOT_POLL_MS` (3 s by default) and reads its messages only when the state changed, every 6 s while the bot works, and at least every 5 minutes. After the first full read, it reads only the newest page. The API's messages don't say which thread, schedule or plugin sent a message, so the senders mark it: Amp names the sending thread in a notice it appends to messages threads send and starts scheduled runs with `Scheduled run of schedule`, and PuckBot's own posts have message IDs starting with `M-PuckBot`. Any other message no person wrote counts as a plugin wake. That is how messages sent from Amp, other threads or routines reach PuckBot. Neither read runs a model, so polling costs no tokens.

The bundled Amp CLI, which uses this computer's Amp login, still reads Connect apps, orb sizes and, when you add a bot, whether its thread is a private, unshared orb, which the API doesn't report. The server never reads that credential and never sends it to the browser or the log.

## Add a bot

`POST /api/` with `{ name, job, project }` starts a private orb thread in the bot's project (`https://ampcode.com/@you/project`), titled with its name and labeled `bot`. Create the project in Amp first; the API can't create projects. The project is also the bot's backup. The server pins the thread, waits for the setup turn that saves the profile with `bot_profile`, then checks the `bot_profile` result and the thread's pin, title and label. With `{ name, thread, backup? }`, the server checks that this computer's Amp login can export a private, unshared orb thread. It doesn't set up a profile on import. Supplying a first backup URL for an existing bot links it without duplicating the bot. The list lives in `$PUCKBOT_STATE/bots.json`.

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUCKBOT_PORT` | `8796` | Port on `127.0.0.1`. |
| `PUCKBOT_STATE` | `~/.local/state/puckbot` | Bot list, chosen avatars and backup clones. |
| `AMP_THREADS_TOKEN` | required | Amp personal access token for the Threads API, as above. |
| `PUCKBOT_POLL_MS` | `3000` | How often to read each bot's thread state. |
| `PUCKBOT_BOTS` | unset | A fixed bot list instead of `bots.json`: `id=Name=T-…[=backup URL]`, comma-separated. Disables **Add a bot**. |
| `AMP_CLI_PATH` | unset | Fallback if the bundled CLI is absent. It doesn't override the installed package. |
| `PUCKBOT_ALLOWED_LOGIN` | unset | Accept only requests that carry this Tailscale login. See below. |
| `OPENAI_API_KEY` | unset | Turns on OpenAI dictation. See below. |
| `DEEPGRAM_API_KEY` | unset | Turns on Deepgram dictation. |
| `ELEVENLABS_API_KEY` | unset | Turns on ElevenLabs dictation. |
| `PUCKBOT_WHISPER_URL` | unset | A [whisper.cpp](https://github.com/ggml-org/whisper.cpp) server on this computer, such as `http://127.0.0.1:8178`, for local dictation. |
| `PUCKBOT_DICTATION_LANGUAGES` | unset | The languages you dictate in, such as `de,en`, as a hint to the providers that take one. |

## Dictation

Settings › General › Dictation picks who turns speech into text, on each device. Providers the server has no key or address for are listed but greyed out. Without a choice, PuckBot uses the first one set up, and the browser last.

| Provider | Languages | Where the audio goes | Cost |
| --- | --- | --- | --- |
| Browser | One at a time, set in Settings | Chrome sends it to Google; Firefox can't dictate | Free |
| OpenAI `gpt-live-transcribe`, live | Any, also switching mid-recording | OpenAI | Billed by length |
| Deepgram Nova-3, `language=multi` | 55, also switching mid-sentence | Deepgram | Billed by length |
| ElevenLabs Scribe v3 | 90+ | ElevenLabs | Billed by length |
| Whisper (whisper.cpp) | Any, switching between sentences | Stays on this computer | Free, needs a GPU to be quick |

OpenAI writes the words into the message box while you speak. The page streams the microphone as 24 kHz PCM over a WebSocket to `GET /api/listen`, which accepts only sockets opened by PuckBot's own page and passes the audio to an OpenAI realtime transcription session with the key. Tapping the microphone again commits the audio, and the final transcript replaces the words typed so far. The session gets the bots' names as keywords, so it spells them as you named them, the languages from `PUCKBOT_DICTATION_LANGUAGES`, and a prompt asking for text without filler words such as "um" or "ähm", as does OpenAI file dictation.

For the other server providers, the page records you and `POST /api/transcribe?provider=<name>` passes the recording on with the key, which never reaches the browser or the log. ElevenLabs gets `no_verbatim`, and Deepgram leaves filler words out by default. Use keys from separate projects with a monthly budget.

Whisper picks one language per request, so for Whisper the page cuts the recording at pauses of half a second or more and sends each piece as 16 kHz WAV, without the pieces that hold no speech. To set it up, build `whisper-server` from whisper.cpp (with CUDA if the computer has an NVIDIA GPU), download a multilingual model such as `ggml-large-v3-turbo-q5_0.bin`, and run:

```sh
whisper-server -m ggml-large-v3-turbo-q5_0.bin --host 127.0.0.1 --port 8178 -l auto
```

Google Cloud's Chirp 3 and AssemblyAI aren't offered: Chirp 3 transcribes only the main language of a recording and needs a Google Cloud service account, and AssemblyAI takes an upload and then polling for the result.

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
| `POST /api/<bot>/messages` | Queues `{ id, text }` for the bot. Sending an `id` again doesn't send the message twice |
| `GET /api/<bot>/details` | Profile (with its description and account names), memory count, linked bots, tasks, library and routines from the bot's backup, plus its orb `size` |
| `POST /api/<bot>/puck` | Saves the bot's avatar |
| `POST /api/<bot>/prefs` | Saves `{ hidden }`, `{ pinned }`, `{ section }` (a section ID, or empty for Unassigned) or `{ react: { key, emoji } }` in `$PUCKBOT_STATE/prefs.json`. The bots never see these |
| `GET /api/account` | Settings › Account: the scopes of PuckBot's Amp token, from Amp's `GET /actor`. Amp gives a token no name or email |
| `GET /api/permissions` | Settings › Permissions: whether a desk is set up, and for each bot whether the desk serves it and its saved "Always allow" rules. `POST /api/<bot>/cards` with `{ id, action: 'revoke', tool, account }` removes one |
| `GET /api/sections` | The sidebar's sections in order, as `[{ id, name }]`; the entry with an empty ID marks where Unassigned sits |
| `POST /api/sections` | Replaces the list with `{ sections }`, kept in `$PUCKBOT_STATE/sections.json`. Bots in a removed section go back to Unassigned |
| `POST /api/<bot>/profile` | Queues a bot turn that sets `{ name, title, zone, publicDescription }` with `bot_profile` |
| `POST /api/<bot>/routine` | Queues a bot turn that pauses or resumes `{ id, enabled }` with `bot_routine`. Only routines the backup lists are accepted |

The details pane reads the bot's private backup project (`bot_backup`), not its live tools. The server keeps a shallow clone of each backup in `$PUCKBOT_STATE/backups/`. It fetches the backup at startup and after thread changes. While you watch a bot or a fetch keeps failing, the server checks that backup about once a minute.

Bots list their routines in the backup once their plugin includes the routine list; until then, and for a bot without routines, the pane shows "No routines yet". The Computer row shows whether the bot is working and its orb size, which the server reads from `amp orb system-metrics` every half hour.

The name, role label, time zone (Settings › Bot), one-line description (Manage) and routine on/off switches are the only things PuckBot edits. Saving one sends the bot one turn that calls `bot_profile` or `bot_routine`, and the chat shows that turn as one grey line. Everything else changes by asking the bot in chat.

The `PUCKBOT_DESK_*` variables and `POST /api/<bot>/cards` connect the coordinator's owner desk, which is not part of the pre-alpha release.
