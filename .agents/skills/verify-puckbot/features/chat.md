# Chat

A tester types a message to a bot and sees a thinking state, then exactly one reply. Messages sent while the bot is busy wait their turn. History survives a page reload and a server restart.

## Sub-features

- `chat-send` sends a message and shows the reply once.
- `chat-queue` holds a second message until the first answer finishes.
- `chat-reload` shows the same history after reloading the page.
- `chat-restart` keeps bots and history after the server restarts.
- `chat-phone` works at phone width.

## How to get to it (user POV)

- Select a bot in the sidebar and type in the composer.
- On a phone, tap the bot in the list, then type.

## Driving it with agent-browser

Preconditions:

- A bot from [Add a bot](add-bot.md) is selected.

- **Send.** `agent-browser fill '#input' 'Reply with only the word Apricot'`, `agent-browser press Enter`. Within 5 s `#messages` shows the `li.bubble.me` and `li.line.thinking` reading `Verify Bot is thinking`; screenshot it. Within 120 s one new `li.bubble` contains `Apricot` and no thinking line remains; screenshot it. Count bubbles containing `Apricot`: exactly one.
- **Queue.** Send `Reply with only the word River`, then immediately `Reply with only the word Lilac`. The second shows `Waiting for Verify Bot to finish the last message`. Replies arrive in order, `River` then `Lilac`, each once.
- **Reload.** `agent-browser reload`. The same messages show, each once, with no duplicate of the last reply.
- **Restart.** `amp orb service restart pbv-<run>` (or kill and relaunch the pid with the same `PUCKBOT_STATE` and port). Reopen the page. The bot and its history are there.
- **Phone.** `agent-browser set viewport 390 844 2`, reload, tap the bot, send `Reply with only the word Cove`. One reply. Screenshot.
- **Side effect.** `verify.sh export` the bot thread: the user messages appear in Amp in the same order. Filter the export to text blocks starting with your prompt, such as `jq -r '.messages[] | select(.role=="user") | .content[]? | select(.type=="text") | .text | select(startswith("Reply with only"))'`; every user message also carries the plugin's hidden per-turn profile text.

## Gotchas

- A reply streams as several text blocks. Assert on the final bubble after the thinking line disappears, not the first block.
- A message sent to the same bot from Amp while PuckBot is waiting can merge the two answers. Do not overlap with [Messages from Amp](amp-sync.md).
- `Couldn't send: Forbidden` means the page's POST lacked `X-PuckBot`; that is a page bug, not an Amp failure.
