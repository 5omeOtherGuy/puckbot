# PuckBot verification map

The maintained list of what an alpha tester does with PuckBot. Read this index, then use the feature file as the recipe.

## Baseline preconditions

- A fresh instance from `verify.sh launch`, with `doctor` all `ok`.
- The signed-in Amp account has the `bots` plugin in its personal plugins.
- The page is open at `$URL` in `agent-browser` and shows **Add your first bot**.
- Never drive an instance this run did not launch.

## Driving conventions

- Prefer element IDs, `name` attributes and visible text from the SKILL.md handle table over positions.
- Wait for turns by polling the page for the end state (a new `li.bubble`, no `li.line.thinking`), up to 120 s per turn. Do not sleep a fixed time and assume.
- Reuse the bot created in [Add a bot](add-bot.md) for later features in the same run.
- Keep test messages short. Ask for a token answer, such as "Reply with only the word Apricot", so the result is easy to assert.

## Proof and skip reporting

- Capture the action and the resulting state, plus the Amp side effect where there is one.
- Name the feature ID and entry point with each artifact.
- Report an unreached entry point as skipped with the reason. Never count a different path as covering it.

## Features

- [Add a bot](add-bot.md): first-run and sidebar entry, new bot setup in Amp, existing thread import, and validation errors.
- [Chat](chat.md): send, thinking state, one reply, queueing, reload and restart.
- [Messages from Amp](amp-sync.md): a message sent to the bot outside PuckBot appears in PuckBot.
- [Server boundary](server-boundary.md): localhost-only access and the write header.
- [Install](install.md): `install.sh` from a fresh clone.
