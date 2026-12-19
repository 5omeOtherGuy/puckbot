---
name: verify-puckbot
description: Drives the PuckBot chat app (app/server + app/web) and the bots plugin it sets up the way an alpha tester does, through the browser at localhost, and captures proof. Use to prove a change to PuckBot, install.sh, or the bot setup and chat path works end to end, or to reproduce a tester's report.
---

# Verify PuckBot

PuckBot is a Bun server on `127.0.0.1` that serves `app/web` and talks to bots, which are private Amp orb threads running the `bots` plugin. A tester's path is: open the page, **Add a bot** (name + job), chat with it, and see messages sent from Amp appear. `verify.sh` in this directory runs an isolated instance; every command below runs from the repository root.

**Every bot turn is a real Amp turn and costs credits.** Creating a bot is one turn of about 30 to 60 seconds; a chat message is one turn of about 10 to 25 seconds. Plan the fewest turns that prove the change, and reuse one created bot across features in the same run.

## Launch

```sh
.agents/skills/verify-puckbot/verify.sh launch
```

Export `AMP_THREADS_TOKEN` first (see `app/server/README.md`); the instance inherits it. It installs the server's locked dependencies, starts a fresh instance with its own `PUCKBOT_STATE` under `/tmp/puckbot-verify/<run>/` on a random port from 18700, and prints `RUN`, `PORT`, `URL`, `STATE`, `EVIDENCE`. It is ready when it prints `READY` (`GET /api/` answered 200). In an orb it runs as the supervised service `pbv-<run>`; elsewhere as a background process with a pidfile. Instances never share state, so several runs can coexist. Never drive the tester's or owner's own instance on port 8796.

The new instance has no bots and shows the **Add your first bot** screen. That is the baseline.

## Doctor

```sh
.agents/skills/verify-puckbot/verify.sh doctor <run>
```

Run it first, and again whenever anything looks off. It checks, read-only: the process is up, `X-PuckBot-Release` equals `git rev-parse --short HEAD` (uncommitted edits still report HEAD, so restart after editing), bun's socket is bound to `127.0.0.1` only, a foreign `Host` gets 403, a `POST` without `X-PuckBot: 1` gets 403, and the Amp CLI is signed in. Any `FAIL` means stop and fix the instance, not the feature.

Bot creation also needs the `bots` plugin in the signed-in account's personal plugins. Doctor cannot see that. If creation returns "Could not confirm bot_profile saved the job", check `amp clone user-plugins` for `bots/index.ts`.

## Drive

Use `agent-browser` (run `agent-browser skills get core --full` once per session), then:

```sh
agent-browser open "$URL" && agent-browser set viewport 1280 800 2
```

Stable handles, from `app/web/index.html` and `app/web/app.js`:

| What | Handle |
| --- | --- |
| Add a bot (sidebar) | `#new` (aria-label `Add a bot`), or `Ctrl+N` |
| Add a bot (first run) | `.welcome button.go` |
| Add dialog | `#add form`; fields `[name=name]`, `[name=job]`, summary `Use an existing bot thread instead`, `[name=thread]`, `[name=backup]`; submit `#add button.go` (reads `Setting up…` while waiting); errors in `#add p.error` |
| Bot list | `#home` (first bot), `#roster` rows `button.row` |
| Composer | `#input`, Enter sends; `#send` |
| Chat | `#messages`: `li.bubble.me` (you), `li.bubble` (bot), `li.line.thinking` (`<Name> is thinking`), `li.line` `Waiting for <Name> to finish the last message`, `li.line.error` (`Couldn't send: …`) |
| Details pane | `#pill`, `#details` |

The HTTP API behind the page is documented in `app/server/README.md`. Use it for reads and for side-effect checks; drive user actions through the page. Phone layout: `agent-browser set viewport 390 844 2`.

Features and their recipes are in [features/README.md](features/README.md). Cover every entry point a feature file lists when proving that feature.

## Evidence

Save everything under `$EVIDENCE` (`.amp/in/artifacts/verify-puckbot/<run>/`), named `<feature>-<step>.<ext>`. A proof has:

- A screenshot of the action and one of the resulting state, taken with an absolute path (`agent-browser screenshot "$EVIDENCE/add-bot-done.png"`), and inspected with `view_media` against the expected result.
- The side effect in Amp, read from a second view: `verify.sh export <run> <bot-id> "$EVIDENCE/<feature>-thread.json"` prints the thread's title, pin, visibility, executor and project. A page that shows the bot is not proof the thread is private and pinned.
- `verify.sh bots <run>` for what PuckBot persisted.
- `server.log`, which cleanup copies into `$EVIDENCE`.

Drive the real path: the page, a real Amp turn, the real plugin. Do not stub the Threads API or call `/api/` in place of a page action you are proving. A mocked `fetch` is fine only for error paths that would otherwise cost a turn per case, and the report must say so.

## Cleanup

```sh
.agents/skills/verify-puckbot/verify.sh cleanup <run>
```

It saves the server log to `$EVIDENCE`, stops this run's instance (only its own service or pid), archives the bot threads this run created (created after launch), keeps threads that existed before the run, and deletes `/tmp/puckbot-verify/<run>`. Evidence stays. Run cleanup after every failed attempt too. Close the browser session with `agent-browser close`.
