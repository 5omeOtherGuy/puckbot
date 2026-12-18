# Messages from Amp

A bot thread is an ordinary Amp thread. When the tester messages the bot in Amp, or a schedule or another thread wakes it, PuckBot shows that exchange without a reload.

## Sub-features

- `sync-amp-message` shows a message sent in Amp and the bot's reply.
- `sync-thinking` shows the bot as thinking while that turn runs.

## How to get to it (user POV)

- Open the bot's thread on ampcode.com or in an Amp app and send a message, with PuckBot open in another window.

## Driving it with agent-browser

Preconditions:

- A bot from [Add a bot](add-bot.md) is open in PuckBot and idle.

- **Send from Amp.** `amp threads continue <thread> -ox 'Reply with only the word Harbor'` (thread from `verify.sh bots`). This is the CLI form of sending in the Amp app.
- **See it in PuckBot.** Without reloading, within about 10 s of the turn starting the page shows `Verify Bot is thinking`, then a user bubble with the prompt and a bot bubble containing `Harbor`, once each. Screenshot both states.

## Gotchas

- PuckBot polls Amp every 3 s and reads a working thread every 6 s. Allow 15 s after the reply lands.
- Amp limits how often a thread can be read in full; after "Too many full reads" PuckBot waits 20 s. Do not run other `amp threads export` loops on the same thread while proving this.
