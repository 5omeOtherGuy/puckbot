# Puckbot releases

## 0.1.0-alpha.2

We tested this pre-release on macOS 27 on Apple silicon as well as Linux. If a new Mac terminal can't find `bun`, the README now covers Bun's missing `~/.zshrc`.

Bots now get their profile, recent notes and open tasks once at the start of a conversation and again after Amp summarizes the thread, instead of on every wake. When a note or task changes, the next wake gets only the change. Memory recall stays inside the folder you ask about, and the same fact can live in two workstreams. Backups list routines for display only.

PuckBot adds Grok Bot's Manage page, and the details pane shows each bot's routines and computer. Chat and sidebar interactions now match Grok Bot more closely.

Separate cloud workers now need `AMP_BOT_WORKER_PROJECT`, set to an empty private personal Amp project. If you link bots for mail, run `bot_backup sync` on each Git inbox or team host after updating. See the [plugin guide](bots/README.md) for both.

To update from 0.1.0-alpha.1, stop the server and run `./update.sh` in your copy. Bot threads and notes stay as they are. Afterwards, refresh the page and use Reload Configuration in each existing bot thread. See [known issues and limitations](README.md#limitations) before testing.

## 0.1.0-alpha.1

This first numbered pre-release adds version checks in Settings, `./update.sh`, and `./rollback.sh`. The app checks public GitHub releases when you open General settings. You decide when to install one.

The installer copies only committed plugin files and includes the [MIT license](LICENSE). The update scripts stop if they find a customized plugin or local edits. New bots get the Amp thread label `bot`, so you can filter your threads to just your bots. This release doesn't migrate bot data.

If you already use the unnumbered build, [keep your old copy and install alongside it](README.md#update-or-go-back). Rollback becomes available after your first scripted update. See [known issues and limitations](README.md#limitations) before testing.
