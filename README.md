# Puckbot (pre-alpha)

Puckbot turns private Amp threads into personal bots, like Grok Bot. Each bot has a name, a job, a memory, a task list and its own cloud computer (an Amp orb). PuckBot is a small chat app that runs on your computer, lists your bots and lets you message them one at a time.

> **This is pre-alpha software.** Use a test bot and keep secrets out of chat. Setup and messages run real Amp turns. You pay for model usage and running orbs according to your [Amp plan](https://ampcode.com/docs/pricing). There may be changes without migration.

Start with the [tester guide](docs/testing.md) for what to try, what leaves your computer, and how to stop a bot. See [release notes](CHANGELOG.md), [known issues](#limitations), and [how to report security problems privately](SECURITY.md).

## Install it

Use a terminal on your own computer. We tested Linux x64 with glibc and Bun 1.4.4, and macOS 27 on Apple silicon with Bun 1.5.0. The bundled Amp CLI also ships for Linux arm64 and macOS on Intel. On Windows, try Ubuntu in WSL 2. We haven't tested WSL.

1. Sign up for [Amp](https://ampcode.com). You need access to hosted orbs, a model, and a writable [personal plugins repository](https://ampcode.com/settings/plugins). Hobby includes no usage. Buy credits for hosted orbs and Amp-served models, or use a plan with usage included.
2. Install [Git](https://git-scm.com/downloads) and [set your commit name and email](https://git-scm.com/book/en/v2/Getting-Started-First-Time-Git-Setup). The installer commits the plugin in a temporary clone, so settings limited to this checkout won't apply. Use a shell with Bash, `tar`, and `diff`.
3. Install [Bun](https://bun.sh) and open a new terminal. Bun's shell installer needs `unzip`. Check `bun --version` and `git --version`. On macOS, if the new terminal can't find `bun`, Bun's installer found no `~/.zshrc` to edit: run `echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc` and open another terminal. If `git --version` asks to install the command line developer tools, accept and wait for it to finish. You don't need a separate Amp CLI or Node installation on the tested setup.

```sh
git clone --branch v0.1.0-alpha.2 https://github.com/5omeOtherGuy/puckbot.git
cd puckbot
./install.sh
```

Git's "detached HEAD" message means you have a specific release. That's expected. Use a full Git clone, not the ZIP download.

Keep the terminal open:

1. The installer installs the locked dependencies, including the Amp CLI. Sign in through the browser if prompted. The CLI can use your existing login. [Amp clone](https://ampcode.com/docs/cli/clone) configures the Amp Git credential helper in your global Git config.
2. Review the changes and type **y** to publish the plugin to your personal Amp account. This replaces the entire `bots/` folder in your personal plugins. If you already use that name, check your copy before continuing. Pressing Enter or running without an interactive terminal skips the push. New bots need the plugin.
3. Wait for **PuckBot is running** and open **http://localhost:8796** on the same computer.

Select **Add a bot**, give it a name and a job such as "Track my reading list", then select **Add bot**. Wait for its greeting. Setup took 35 to 45 seconds in our Linux tests. Try "Use bot_memory to remember that my reading code is lilac" and then "Use bot_memory to recall my reading code."

Stop the server with Ctrl+C. To restart it from the `puckbot` directory, run `bun run --cwd app/server start`. Stopping the server doesn't cancel a turn or a schedule in Amp.

## Update or go back

Open **Amp account → Settings → General → Updates** to check for a newer [GitHub release](https://github.com/5omeOtherGuy/puckbot/releases), including pre-releases. PuckBot doesn't install updates in the background. For email notifications, use **Watch → Custom → Releases** on GitHub.

**Installed before version numbers?** Keep your original folder. Stop the server, then follow [Install it](#install-it) in a different parent folder. Use the same Amp account and state directory. To go back to the unnumbered copy, stop the new server and run `./install.sh` in the original folder. Check the plugin changes before accepting them.

1. Read the release notes for compatibility warnings. Finish pending chats and pause schedules in Amp. Keep a private copy of `~/.local/state/puckbot` or your custom `PUCKBOT_STATE` outside the checkout. Back up important bot data separately with `bot_backup`.
2. Stop the server with Ctrl+C. In the `puckbot` folder run `./update.sh`. To undo the last successful update in this clone, run `./rollback.sh` instead. Use the same `PUCKBOT_PORT` if you changed it.
3. Review the plugin changes. Type **y** if you want Amp to use that version for all your bots. If you decline, the script restores the original app. If you customized the plugin, the script stops so you can keep your changes.
4. Run `bun run --cwd app/server start`. Refresh the browser. In each existing Amp bot thread, run **Reload Configuration**. Check the version in Settings and try recalling your test note before resuming schedules.

Rollback changes the software only. It cannot undo bot actions or restore conversations, memory, or a database changed by a newer version. Both commands need access to Amp. The installer alone uses the current checkout and doesn't fetch updates.

## Troubleshooting

- If an update was interrupted, stop the server and run `./rollback.sh`. If a push lost its connection, check the `bots/` folder in [Plugins](https://ampcode.com/settings/plugins) before retrying. Run `./install.sh` to repair the checked-out version only if you want its plugin to replace that folder.
- If Settings can't reach GitHub, continue chatting and check again later. For other problems, [file a bug or suggest an improvement](https://github.com/5omeOtherGuy/puckbot/issues/new/choose). Reports are public. Leave out credentials, chat text, and private links.
- If `bun` or `amp` isn't on your path, run `export PATH="$HOME/.bun/bin:$PWD/app/server/node_modules/.bin:$PATH"` from the `puckbot` directory after installing dependencies. The bundled `amp` is available inside the installer and `bun run`, not in a new shell.
- If sign-in stalls, run `amp login` in a terminal and confirm in your browser. For headless use, set `AMP_API_KEY` from an [Amp access token](https://ampcode.com/docs/cli/execute-mode) in the server environment. It overrides any saved login. Keep it out of chat and Git.
- If the plugin clone or push fails, check `amp plugins repositories --json` and `amp clone user-plugins` in a fresh directory. Check your account and write access in [Plugins](https://ampcode.com/settings/plugins). If the repository requires signed commits, configure Git signing before rerunning the installer. A failed push doesn't install the plugin.
- If setup fails, check Amp for an existing thread before spending credits on another one. Confirm `bots` appears in personal plugins and isn't disabled. Open the private orb thread, run **Reload Configuration**, and ask it to read `bot_profile`. If empty, ask it to save the name and job. Pin and title the thread, then add it as an existing bot below.
- If the port is busy, stop the other copy or run `PUCKBOT_PORT=8797 bun run --cwd app/server start` and open `http://localhost:8797`.

## What happens inside Amp

You do not need to set anything up by hand in Amp. When you add a bot, PuckBot asks Amp to:

| Step | Why |
| --- | --- |
| Start a new **No Project** orb thread | The bot gets its own cloud computer, with no repository and no project secrets. |
| Make the thread **private** | The plugin refuses to work in a thread that anyone else can see. |
| Run `bot_profile` with the name and job | The bot gets its instructions at the start of every turn. |
| **Pin** the thread and title it with the bot's name | You can find it in the Amp sidebar, and Amp keeps its orb (see below). |
| Add the label **bot** | You can filter your Amp threads to just your bots. |

You can also talk to your bot in Amp. Messages appear in PuckBot after a short delay. **Keep active bot threads private, unshared and unarchived.** The plugin refuses access to bot data otherwise. Sharing can expose the conversation.

To use an existing bot, select **Add a bot**, enter its name, expand **Use an existing bot thread instead**, paste the Amp thread URL and select **Add bot**. This links a bot you already set up. It doesn't create a profile or pin the thread.

### What the orb does

Each bot runs in its own orb with a shell, a browser and a desktop. Messages, portal visits and normally opening the thread wake the orb. By default it pauses 5 minutes after work ends or 20 minutes after your last interaction, whichever comes later. Amp meters running orbs by the minute. A paused orb costs nothing. See [Sizes & Costs](https://ampcode.com/docs/orbs/sizes-and-costs).

The bot keeps its profile, notes, tasks and library in a database under `.amp/in/orb-backup/`. Amp restores up to 100 MB from this folder when replacing an Amp-hosted orb. Self-hosted orbs don't get this backup.

### Why the thread is pinned

Amp normally deletes a hosted No Project orb after 30 days of inactivity. An owner pin on an unarchived thread or an active user-requested automation protects it from inactivity deletion. Unpinning restarts the countdown. Pinning doesn't back up files, apps or browser sessions outside the backup folder.

## What a bot can do

Ask in chat. The bot picks the right tool from the `bots` plugin:

- Remember and forget facts, and recall them later (`bot_memory`).
- Keep a task list and hand text work to a worker thread (`bot_task`, `bot_worker`).
- Keep private skills and editable pages (`bot_library`).
- Run a saved text job on a schedule (`bot_routine` with an Amp schedule).
- Open the live **Bot details** portal (`bot_panel`). Sign in to Amp in the browser to follow the link.
- Back itself up to a [dedicated private Amp project](bots/README.md#back-up-the-bot-to-a-personal-amp-project) with `bot_backup`. To fill PuckBot's separate details pane, use **Use an existing bot thread instead** with the bot's name, thread URL and backup project URL. You can link the first backup this way even if the bot is already listed.

See the [tool reference](docs/plugin.md), the [bot guide](bots/README.md) and [how a bot runs](docs/architecture.md).

## Limitations

- **One computer, one person.** PuckBot uses the computer's Amp login. By default it accepts only `localhost` and `127.0.0.1` on its port. Do not expose it to the internet or share it. Anyone who can reach it can talk to your bots as you.
- **One message at a time per bot.** PuckBot queues the rest. A message you send from Amp while PuckBot is waiting on the same bot can mix the two answers.
- **No phone app.** The layout fits narrow screens. Your phone's `localhost` doesn't reach your computer. For optional private network access, see the [server notes](app/server/README.md).
- Voice chat, attachments and Share are disabled. Vault is a placeholder in Settings.
- **Dictation in any language needs a key or a local model.** Settings › General › Dictation offers OpenAI, Deepgram, ElevenLabs and a local Whisper server once the server has a key or address for them; each but Whisper bills you by length. Otherwise dictation uses your browser's speech service, which hears only the language set in Settings, and Chrome sends the audio to Google. Firefox has no speech service. See [Dictation](app/server/README.md#dictation).
- **Not included in this release:** the host coordinator that delivers email, Slack, GitHub and webhook events to bots, its owner desk for approving drafts, and handoffs to isolated guest machines. The plugin tools for those (`bot_connect`, Slack and mailbox routines, `timer: true`) report that no coordinator is connected.
- Memory is a list of short notes, ranked by word matches. A bot sees its eight most recent notes at the start of a turn and searches for older ones. It does not summarize or reorganize what it knows over time.
- Bot avatars load from Amp's public image server at runtime. They are not part of this repository.

## What we are working on

- **The PuckBot app:** voice, attachments, approvals in chat, and a hosted version for phones.
- **Long-term memory:** a nightly "dream" pass that consolidates notes into lasting facts, and better recall across months of chat.
- **The coordinator:** a release you can run yourself, so bots can react to email, Slack, calendars and webhooks.
- A one-step installer for Windows.

## Run the tests

```sh
bun test bots
```

The tests use temporary databases, local Git repositories and simulated Amp calls. They need no account.
On Linux, run `bash tests/update.sh` to test an upgrade and rollback with temporary releases and plugins. It needs `script` from util-linux.

## Remove it

1. Stop PuckBot with Ctrl+C. Disable any bot schedules in Amp, then unpin and archive your test bots. Archiving doesn't erase conversations or backup projects.
2. To remove the plugin from your account, first check no other bots need it. From the `puckbot` directory, run the commands below. Review the staged deletion before committing. If you had your own `bots/` folder before installing, restore that version instead.

```sh
export PATH="$PWD/app/server/node_modules/.bin:$PATH"
amp clone user-plugins ../puckbot-plugin-removal
git -C ../puckbot-plugin-removal rm -r -- bots
git -C ../puckbot-plugin-removal diff --cached --stat
```

```sh
git -C ../puckbot-plugin-removal commit -m "Remove Puckbot" -- bots
git -C ../puckbot-plugin-removal push
```

3. Delete the temporary plugins clone and the `puckbot` checkout when you no longer need them. To remove local bot links, avatars and cached backups, delete `~/.local/state/puckbot` or your custom `PUCKBOT_STATE` directory. This leaves your Amp login and Git credential helper in place.

## License

Puckbot is [MIT licensed](LICENSE). Use it, change it, share it, or include it in another product, including a commercial one. Keep the copyright and license notice with copies or substantial portions. Amp's service, CLI, SDK, and avatar artwork have their own terms.
