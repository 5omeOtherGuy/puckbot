# How a bot runs

## The thread owns the bot

Amp runs the conversation and controls access. The [plugin](../bots/index.ts) checks the thread's owner, sharing, and archive status. At the start of a conversation and again after Amp compacts it, the bot gets its profile, recent notes, and summaries of open work. Later turns refresh changed sections and deliver inbox, group and warning updates. The bot can look up older information with [tools](plugin.md).

For example, Editor can queue a proofread and assign a worker. The worker gets the brief and the bot's instructions. A text worker cannot browse the parent's notes. A page worker can edit one assigned page. Completion moves the task to review. Editor checks the result before closing it.

## State lives in three places

| Location | What survives there | What to watch for |
| --- | --- | --- |
| Orb SQLite under `.amp/in/orb-backup/bots/` | Per-owner, per-thread records, including routines and run history | Programs in the orb can read these files. Orb backup limits apply. |
| Optional private Amp Git projects | `bot.json` snapshots, Git inboxes, and shared team data | Git retains deleted content. A snapshot cannot restore chat, active schedules, or worker controls. |
| Coordinator state directory | Per-thread `inbox.db`, delivery records, timers, and review state | One process locks the directory. Each inbox binds to a specific Amp workload. |

The plugin writes local changes before syncing a snapshot. A failed push can leave the orb ahead of Git. Check `bot_backup status` before restoring or resolving a conflict.

## A wake tells the bot to check its inbox

The optional [coordinator](coordinator.md) is a separate service that you run on your own computer or [Amp Box](coordinator.md#run-on-an-amp-box).

1. A provider posts to `/events/{name}`. The [coordinator](../coordinator/coordinator.py) checks the source signature and routes the event to one bot. A host timer can also trigger a wake.
2. The [dispatcher](../coordinator/wakes.py) sends a signed timestamp and nonce to the registered Amp webhook. The webhook can trigger only the task saved in the bot's profile.
3. The bot uses its Amp Workload Identity to fetch the receipt's events over [MCP](../coordinator/connector.py). The coordinator checks the audience and workload against the configured route. Provider text is input to the task, never authority to change it.
4. The bot processes matching routines and acknowledges handled items. A later turn can find outstanding receipts. A successful webhook response means Amp queued the wake. It says nothing about delivery to an outside account.

Keep the same event ID on retry. If an external action has an unknown outcome, inspect the destination before retrying. Deduplicating a receipt cannot guarantee a single external effect.

## The owner desk is separate from Bot details

The plugin's [panel](../bots/panel.html) shows one bot in Amp. The coordinator's [owner desk](../coordinator/owner_desk.py) serves review cards on a separate loopback listener with mutual TLS. The bot can propose a reply. The owner can edit, send, or discard it. Discards appear on the next ordinary turn without waking the bot.

An explicit Slack report allowlist lets a routine post to a configured channel without per-post review. Treat that setting as permission to publish excerpts of the routine's inputs.
