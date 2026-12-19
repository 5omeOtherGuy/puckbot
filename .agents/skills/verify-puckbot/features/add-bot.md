# Add a bot

A tester names a bot, gives it a job and an existing Amp project, and PuckBot starts a private, pinned, titled Amp orb thread labeled `bot` in that project, whose first turn saves that profile with the `bots` plugin. A tester can instead add an existing bot thread by URL.

## Sub-features

- `add-open` opens the dialog from each entry point.
- `add-new` creates a bot from a name and job.
- `add-existing` adds an existing private bot thread without a new turn.
- `add-errors` rejects bad input before any Amp turn starts.

## How to get to it (user POV)

- **Add a bot** on the first-run screen.
- The `+` button in the sidebar (`Add a bot`).
- `Ctrl+N` outside a text field.
- `Add a bot` in the `Ctrl+K` palette.

## Driving it with agent-browser

Preconditions:

- Baseline instance with no bots.
- No other bot thread named `Verify Bot` in this run.
- An Amp project for the bot, such as `https://ampcode.com/@you/bot-verify`. The API can't create one.

- **Open from first run.** Click `.welcome button.go`. `#add` becomes visible with focus in `[name=name]`.
- **Create.** `agent-browser fill '[name=name]' 'Verify Bot'`, `agent-browser fill '[name=job]' 'Test bot for PuckBot verification. Answer in one short line.'`, `agent-browser fill '[name=project]' <project URL>`, `agent-browser click '#add button.go'`. Screenshot while the button reads `Setting up…`. Within about 60 s the dialog closes, `Verify Bot` appears in the sidebar and as the chat title, and the chat shows one bot introduction and no setup prompt text.
- **Side effect.** `verify.sh bots <run>` lists `verify-bot`. `verify.sh export <run> verify-bot "$EVIDENCE/add-bot-thread.json"` shows `title` `Verify Bot`, `pinned` true, `visibility` `private`, `executorType` `sandbox`, the project's ID as `projectID` and no shared users. The export has no labels: save `GET https://ampcode.com/api/v2/threads/<thread>/metadata` with the token as `$EVIDENCE/add-bot-status.json` and check `labels` includes `bot`.
- **Other entry points.** Press `Escape`, then `Ctrl+N`: the dialog opens. Close it, click `#new`: it opens. `Ctrl+K`, type `Add`, Enter: it opens. Close without submitting.
- **Existing thread.** Launch a second instance, open the dialog, click the summary `Use an existing bot thread instead`, fill `[name=name]` `Verify Bot` and `[name=thread]` with the thread URL from the export. Submit. The bot appears within a few seconds with its history, and `amp threads export` shows no new message in that thread. Clean up the second instance; its cleanup keeps the thread because it predates that run.
- **Errors (no turn).** In the existing-thread mode submit `not-a-thread`: `#add p.error` says to paste an Amp thread URL. Submit the bot's own URL again on the first instance: `That thread is already in PuckBot.` Submit the bot's URL with backup `http://example.com`: the backup must be an `https://ampcode.com/@you/project` URL. `amp threads list` shows no thread created by these attempts.

## Gotchas

- Without the `bots` plugin in personal plugins, setup returns "Could not confirm bot_profile saved the job" and leaves a thread in Amp. Cleanup archives it only if the run launched before it was created, which it was.
- A thread that is shared, not an orb, or archived is refused with "Use a private Amp orb thread that you own and have not shared."
- Setup can take over a minute on a cold orb. Wait for the dialog to close or an error to appear, up to 120 s.
