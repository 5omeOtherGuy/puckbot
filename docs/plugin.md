# Plugin tool reference

The [plugin entry point](../bots/index.ts) registers tools in Amp. Ask for a tool by name in the bot's thread. For examples, see the [bot guide](../bots/README.md).

| Tool | Purpose | Limit or prerequisite |
| --- | --- | --- |
| `bot_profile` | Read or edit the bot's identity, instructions, preferences, and wake task. | Account names do not sign the bot in. |
| `bot_memory` | Save, recall, import, or forget facts. | `user_profile` uses the team's shared project. Ordinary notes stay with the bot. |
| `bot_library` | Keep private skills and editable pages. | Page edits require the current revision. Publishing a copy is separate. |
| `bot_panel` | Open Bot details in the orb's portal. | The panel can edit preferences. It cannot approve or send drafts. |
| `bot_task` | Queue work, track progress, and link a worker or public pull request. | Creating a task starts no work. Use the current task version for updates. |
| `bot_worker` | Start, steer, resume, inspect, or stop managed work. | Text workers have no tools. Review the report before closing the task. |
| `bot_workpage` | Read or edit the page assigned to a page worker. | Only the assigned worker can use it. Edits take effect immediately. |
| `bot_machine` | Check a runner before assigning machine work. | A connected runner does not prove that its isolated guest is online. |
| `bot_backup` | Connect, sync, check, or restore a private Git snapshot. | Restore needs the original owner and thread and an empty local bot. |
| `bot_roster` | Reserve a name, link a bot, or resolve a contact. | A pending name can mean that setup stopped after creating a thread. Check before retrying. |
| `bot_mail` | Send a message to a linked bot. | Uses the coordinator database when connected (all messages; mutual link and `inbox: true`; `priority: true` queues a signed wake). Without a coordinator, sends directly via `send_thread_message`. |
| `bot_group` | Join, read, post to, or leave a team room. | Members need the same team project. A post wakes other members. |
| `bot_routine` | Save a self-contained text job, run it, or inspect history. | The model has no tools or chat history. Configure a wake source separately. |
| `bot_connect` | Register the bot's encrypted wake endpoint with the coordinator. | Available with wake settings and `AMP_BOT_INBOX`. Requires the configured top-level thread and a saved wake task. |

The coordinator exposes separate MCP tools, including `senders`, `wake_events`, and `acknowledge`. Their module name comes from the Amp connection. The coordinator is not part of the pre-alpha release, so these tools are unavailable there.
