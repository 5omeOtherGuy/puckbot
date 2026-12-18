# Try Puckbot with a test bot

Use a made-up reading list. You need a personal Amp account with paid usage or included credits. Each bot gets a cloud computer called an orb. Setup, messages, retries, scheduled work, and worker threads can cost money. Check [Amp pricing](https://ampcode.com/docs/pricing) and [orb charges](https://ampcode.com/docs/orbs/sizes-and-costs) before starting.

## What you give Puckbot access to

- The app uses your computer's Amp login. It lists recent threads and reads the threads you link. Local programs can act as you through the server. Keep it on your own computer.
- The installer asks before replacing `bots/` in your personal Amp plugins. The plugin loads in Amp orb threads. Bots can run commands and use tools available to the thread. Keep bots private and out of sensitive projects.
- Amp processes your messages and stores the conversation. The bot keeps its notes in the orb. An optional backup copies bot data to a dedicated private Amp project. Your computer stores bot links, avatar choices, and cached backups in `~/.local/state/puckbot` by default. Your browser keeps settings and read status.
- The browser requests avatar images from Amp. General settings checks GitHub for releases. GitHub sees your network address, but the check sends no chat, bot list, or Amp login. Puckbot doesn't send analytics or crash reports.

## Try a first conversation

1. [Install the app](../README.md#install-it). Add a bot named **Reader** with the job **Track my reading list**. Wait for its greeting. Check that Amp shows a private, pinned thread named Reader with the label bot.
2. Send "Use bot_memory to remember that my reading code is lilac." Wait for one reply. Reload the page. Ask "Use bot_memory to recall my reading code." Check that the answer includes "lilac".
3. Open the bot's thread in Amp. Send "Say hello once." Check that the reply appears in PuckBot too. Avoid sending from both places at the same time.
4. Stop the local server with Ctrl+C. Run `bun run --cwd app/server start` from the `puckbot` folder. Refresh the page and check that Reader is still there.

## Stop work and report a problem

**If the bot is doing something unexpected, stop the active turn in Amp.** Check for worker threads and stop those turns too. Disable schedules in Amp. Close open portals and stop the local server with Ctrl+C. The orb can keep running until it pauses. Check usage in Amp. Follow [Remove it](../README.md#remove-it) when you finish testing.

Check the [known issues](../README.md#limitations). For an ordinary bug or idea, open a [GitHub issue](https://github.com/5omeOtherGuy/puckbot/issues/new/choose). Include the version from **Settings → General**, your operating system, and the shortest example that shows the problem. Use invented names. Never paste raw logs, private thread URLs, tokens, or screenshots of personal chats. [Report security problems privately](../SECURITY.md).
