# Run a personal bot in Amp

Use a separate private Amp-hosted orb thread for each bot. The plugin checks that you own the thread, nobody else has access, and the thread is unarchived. It adds no permission dialogs. Amp and connected services still enforce their own permissions. Keep the workspace trusted. Anyone who can run code there can read or change its files, including memory.

## Give the bot a job

1. Start a private **No Project** orb, or use a dedicated project if it needs project connections. Pin the thread. Amp keeps a pinned, unarchived orb through inactivity and lets it sleep between turns.
2. Ask Amp: “Use `bot_profile` to name this bot Editor. Review drafts in German. Use the editorial calendar. Name the thread Editor.”
3. Send another message: “Remember that the print deadline is Friday.” Ask which notes it saved. Ask it to correct the deadline or forget it. For a lasting rule, ask it to update the profile instead.

`bot_profile` with no arguments reads the profile. An edit returns the updated instructions in the current conversation. At the start and after Amp summarizes the thread, the bot gets its profile, eight recent notes and up to twelve open tasks. Later turns refresh only changed sections and deliver new messages and warnings. Ask for `bot_task list` or `bot_memory recall` to look further back.

## Open bot details

Ask the bot to open `bot_panel`. Select **Bot details** in Amp's Portal tab or follow the returned link. Use **Menu** on narrow screens. The page reads this bot's tasks, runs, routines, library and contacts. It shows page and skill content as plain text. Select **Refresh** for newer results.

Edit the profile, default time zone and update preferences here. Change instructions in chat. The time zone applies to new schedules without an explicit zone. **Auto-review** sets a drafting preference only. The page cannot grant access, approve actions or send anything. Amp still controls the thread title, sidebar and push notifications. Keep this orb private and trusted. The page checks the owner identity supplied by the external Amp proxy, which cannot protect against programs already running inside the orb.

## Find or correct a fact

Ask the bot to remember one fact at a time. `bot_memory` returns a key. Repeating the same text in the same folder returns the existing key without changing the date. Different workstreams can keep identical facts. The bot flags similar wording in the same folder. Forget by key if the text matches several notes. Earlier messages and tool results remain.

For example, ask: “Remember that the Print deadline workstream needs a cover by Friday.” To find it later, ask for facts under `/bot/workstream/print-deadline`. The bot can also group facts by person, place, organization or behavior. These notes stay private to the bot. Behavior notes do not override the profile.

To import up to 200 facts at once, give the bot a list and name one private workstream. The bot saves each new fact as a separate note. An invalid entry stops the whole import. To forget a list, give the exact text and the workstream. This removes every match in that folder, including facts saved before the import.

Recall filters by path, category or folder and UTC date before ranking word matches. If no words match, it searches for a literal fragment. `after` includes its date and `before` excludes it. Results show the number searched and the next offset. The default page holds 20 notes, with a maximum of 50.

## Give one bot a skill or page

Ask the bot to save a procedure in `bot_library` as a private skill. Give it a name like `checking-proofs`, a short description of when to use it, and the instructions. Each turn lists the latest 20 skill descriptions. The bot can search for older skills and read instructions by name. This does not install a global Amp skill, tools, or scripts.

Use `page` for editable source. Ask for an exact replacement or specify all matches. The bot needs the current revision for each change. If another edit wins, read the page before trying again. Ask separately to publish an Amp artifact. Later edits to the source do not update a published copy.

When the parent reads a page over 32 KiB, it gets the revision, byte count, and a local `asset` path instead of the text. The file is a copy. Editing it does not update the page. Removing the page leaves that copy in the orb. To hand it off, ask the recipient to verify the sender with `bot_roster resolve` and copy that file with `amp.download_thread_file`. Later changes stay separate.

Both kinds stay in this bot's database. If you connect a backup, Git retains earlier contents even after removal.

## Track a handoff

Ask the bot to queue a task with `bot_task`. A task starts as `unstarted`. Its first line appears in the open task summaries on wake. The full body stays in the bot's task list and its private backup. Creating a task starts no work.

For text work, ask the bot to start a `bot_worker` with the task key, version, and brief. The private child runs Astra 6.3 at medium effort without tools. Completion moves the task to `review` and wakes the parent. Ask for `status` to see the final report. Use `resume` to continue in the same context or `stop` to cancel a running job. Worker controls and reports stay in the orb. A Git restore recovers the task link only.

Each assignment includes the parent bot’s name, title, and instructions. Keep private details out of those fields. The plugin leaves out account preferences, notes, and wake tasks. A profile edit reaches a running worker with its next correction or follow-up. To apply it now, use `steer`.

To let a worker edit a page, give it the existing page name in `page` when it starts. This worker runs in the same orb. Its only tool reads and edits the assigned page. Edits take effect immediately. Changing or deleting the page yourself cuts off access. The bot backs up edits on its next wake if you connected a backup.

Workers share the bot's orb by default. For separate cloud workers, set `AMP_BOT_WORKER_PROJECT` to the name of a private personal Amp project such as `bot-workers`. Keep it empty and free of secrets. One project can serve multiple bots. New `executor: orb` jobs refuse the parent's project and its backup. Start fresh jobs instead of resuming old workers that ran in a bot project. Separate orbs may cost extra.

After four minutes without a result, the plugin tries to wake the parent once. It leaves the worker running. If the orb sleeps or the wake fails, the bot sees overdue tasks on its next turn. Resuming a finished worker starts a new four-minute timer.

To correct a running worker, use `steer` for a priority message or `queue` for a follow-up after the current turn. Amp chooses when to read a steering message. Use `interrupt` to cancel the current turn before sending its replacement. Each correction takes the current task version. Only the latest report moves the task to review.

Use `stop_all` without a task key to stop this bot's managed workers. Check `stopping` and `conflict` before retrying. `unreachable` includes external links and workers the plugin cannot access. Stop those jobs separately.

For a separately launched worker, ask it to report back and link its private Amp thread ID to the task. On each wake, the bot checks linked workers. An idle worker moves a `started` task to `review`. If the worker is still finishing its turn, refresh the task after it goes idle. Verify the result before marking it `completed`. Unlinking an external worker or marking a task `canceled` does not stop the worker.

To close a task on merge, link a public GitHub pull request with `pr`. The bot checks GitHub without credentials on refresh or wake. A merge alone does not wake the bot. If GitHub cannot verify a merge, the bot reports the failed check. A running worker or a canceled task prevents automatic completion. Set `pr` to an empty string to unlink it.

Updates and refreshes require the task key and version. If someone else edited the task, the bot gets the current version and a conflict. Compare the changes before retrying.

## Back up the bot to a personal Amp project

1. Create a private Amp-hosted project called `bot-editor` under your personal account. Give each bot its own project. Leave **Public Read-Only Code Access** off.
2. Check the profile, notes, tasks, library, and roster for sensitive data. Keep credentials in a secret store. The plugin blocks some common credential formats, but it cannot recognize every secret.
3. In the original bot thread, ask: “Connect `bot_backup` to `bot-editor`.” The bot stays in its current orb. Look for `saved` and the new `bot.json` on `main`.

The plugin saves profile, memory, task and roster changes to SQLite first. It then pushes a snapshot of those records to Git. **Forget leaves older commits intact.** Git excludes the chat, browser sessions, installed apps, webhook receipts and live Amp schedules. Use notes for nonsecret setup details that the bot should remember.

`bot_backup status` reports the last local sync state. If a push fails, the bot retries on its next turn. Use `bot_backup sync` to check the remote now. If another writer changed `bot.json`, compare the two copies before reconciling them. The plugin never force-pushes. Keep the snapshot under 8 MiB.

## Add a bot to the roster

Ask your coordinator: “Create a bot called Planner to plan the next issue.” The coordinator reserves the name, starts a top-level orb with Amp's `create_thread`, and links the new thread. Pin the new bot to keep its orb. If setup finds a child thread, move it to the top level first.

For an existing bot, ask the coordinator to link its private thread URL under a name. `bot_roster` checks access when linking and again when resolving a name for a message. Unlinking removes the contact without changing the other bot.

If setup stops, ask the coordinator to list its roster. Open the saved link and finish setup there. If the name is pending, check your threads and link the orb you found. Unlink the pending name and retry only if the first orb never started.

## Share a fact or a room

Choose one bot to host the team in its private backup project. Link the participating bots in each other's rosters. Set `team` in each profile, including the host, to the host's project name. Use this only with trusted bots under the same owner. The plugin filters what it returns. The account can still read the underlying repositories.

Ask for `bot_memory` with `type: user_profile` to save, recall or forget a shared fact. Other notes stay private. The team sees the latest eight shared facts on each turn. Git retains older versions.

To let the bot choose which facts to keep, ask it to journal specific facts for the team. Reload the plugin in every team member first. **The shared Git history keeps every entry**, even if the bot skips it. After a successful turn, Astra selects lasting facts from up to 20 of that bot’s pending entries. It receives no private notes or chat. The next successful turn retries unfinished batches. Search the shared profile for `dream` to find selected facts. Forget by exact text to withdraw a pending entry.

Ask each member to join the same named `bot_group` room. Only a post sends text to the room. The bot can post up to three times per room per turn. A post wakes the other members. If a wake fails, the post remains available on the next turn. Leave the rooms before clearing `team` to stop receiving wakes. Removing the other bot from the host roster revokes access through the plugin.

## Leave a message without waking a bot

After updating, run `bot_backup sync` on each Git inbox or team host before using it. This publishes `peers.json` alongside the snapshot so peers can check links without downloading private notes. A stale roster stops delivery until the host syncs again.

Link each bot in the other’s roster. Connect the receiving bot to its private backup project and set `inbox: true` with `bot_profile`. The bot checks that project at the start of each turn. Turning the inbox off suspends delivery.

Ask the sender to use `bot_mail` with the recipient’s roster name, backup project, a stable message ID and the text. Leave `priority` off for the next ordinary turn. With `priority: true`, Amp sends a wake immediately. The receiver reads up to eight priority messages first and leaves ordinary mail for another turn.

Retry with the same ID and text if a connection drops. A retry checks the receipt without sending a second wake. `received` means the turn ended successfully. It does not guarantee an outside action ran. A canceled turn or failed receipt write can cause redelivery. Check the destination before repeating an action. Git history retains message bodies.

### Optional coordinator inbox

Use this only when the signed inbox supports `set_peer_inbox`, `send_peer_mail`, `peer_mail_inbox` and `peer_mail_ack`. Pause sends and drain pending Git mail first. Set `AMP_BOT_PEER_MAIL=coordinator` on both bots, reload the plugin and run `bot_connect` on each. Keep mutual links and enable the receiving inbox. Omit `project` from `bot_mail`. The coordinator stores both priorities, wakes only for urgent mail and clears message bodies on acknowledgment. If it is unavailable, retry with the same ID. The plugin never switches transports on error. Drain the queue before switching back.

## Connect an account or use a machine

Connect the intended account through Amp's supported connector or MCP authorization flow, or use a dedicated browser login in the orb. Before writing, ask the bot to verify the connected identity with a read-only check. Account names in the profile are preferences. They neither establish a login nor isolate account-wide connections. Keep credentials out of chat, profiles, tasks and notes.

Use the orb's shell and desktop for work that can stay in the cloud. For a local app, ask: “On runner:my-laptop, launch Calculator on an isolated desktop, confirm its window opens, then close your instance.” The bot checks `bot_machine` before starting a child job with Amp's `create_thread`. An offline check starts nothing. If the runner disconnects after the check, inspect the child before trying again.

Amp copies the bot's `bot` label onto every thread the bot starts. When each bot turn ends, the plugin removes that label from the jobs the bot started, nested or top-level, so they never look like bots. It leaves alone the bots it created through `bot_roster`, and any thread that a person or another thread started, even when it sits under the bot.

The plugin also archives a finished child job once it has been idle for three days. Set the Amp environment variable `AMP_BOT_JOB_ARCHIVE_DAYS` to change the period, or to `0` to turn archiving off. It never archives a job that is running, waiting on someone, pinned or linked to an open `bot_task`. It also skips any job whose transcript shows edits, delegation or commands that write files or change Git. Those jobs might hold unpushed work, and Amp can't check Git for jobs that start outside a checkout, so you archive them yourself. When Amp refuses to archive a job, for example with "cannot verify Git changes", the plugin posts the job and Amp's reason in the bot's chat, and the bot tells you. The plugin leaves the job alone and tries again after another period. The plugin checks at most once an hour per bot.

Name a computer by its exact Amp runner ID, such as `runner:studio-1`. If that runner is offline, the bot offers the orb. Reconnecting the runner does not retry the request.

To give friendly names to your runners, set the Amp environment variable `AMP_BOT_COMPUTERS` to a JSON object such as `{"Laptop":"my-laptop-runner"}`.

For a team with an existing isolated guest computer, add a `Shared` entry such as `{"runner":"host-runner","command":"/path/to/guest-command"}` and request **Shared**. The runner job uses that command to work in `/workspace`. A connected runner does not mean the team's computer is online. If the guest is unavailable, the job must stop rather than run on the host.

## Run a text task without chat history

Ask the bot to save a paused `bot_routine` with a name, a self-contained prompt and either a schedule or an event source. Set the time zone in your profile or pin it in the schedule, for example `CRON_TZ=Europe/Berlin 0 9 * * 1-5`.

Use `@hourly`, `@daily`, `@weekly` or `@monthly` to repeat at the local creation time. For an elapsed interval, use `@every 7m`, `@every 3h` or `@every 1d`. Intervals start at the creation minute and keep their cadence after a late wake. `@every 1d` means 24 hours, even when the clocks change. Leave at least five minutes between runs.

A single date and time defaults to one run. To repeat it annually, set `once` to false. Other schedules default to a flexible window of 15 minutes on each side, capped at half the interval. Set both windows to zero for exact timing. Changing the schedule keeps the windows up to the new cap.

Set `expiresAt` to a timestamp with an offset to prevent new runs, including manual runs, at or after the deadline. A run already in progress can finish. To restart an expired routine, update the deadline or clear it with an empty string, then resume. The `bounded` and `perpetual` lifetime labels do not stop runs.

Choose one wake source. By default, ask separately for an Amp schedule that calls `due` with the saved ID. Update or pause the Amp schedule when you change the routine. For an event, connect an authorized listener that calls `event` with the source and the provider's event ID.

To use the coordinator instead of an Amp schedule, enable `timers` for this bot on the coordinator. Connect the signed inbox and set the wake task to run `bot_routine inbox` with the receipt. Create the routine with `timer: true`. When enabled, it sends the next deadline, a random ID and a revision to the coordinator. The prompt and cron stay in the orb. Pausing or deleting the routine cancels that timer.

If a timer update shows **pending**, check the connection and read the routine again. The bot retries on its next turn. An overdue wake runs one catch-up and records it as late. If no wake arrives, check for missed receipts before running manually.

Use `run` for an immediate manual run. Repeat the same receipt to avoid a second charge after an uncertain response. A run sends the saved prompt and assigned inputs to Astra at medium effort. The model has no tools or chat history. Ask for `history` to inspect the last 50 results. If a run has no confirmation after ten minutes, check before requesting another one.

Set `deliverTo` when you create or edit a routine. The list replaces all report destinations. `app_chat` returns the result to the bot for chat. `group:Print` posts up to 2,000 characters to the joined room named Print. Longer results stay in history. `[]` mutes all reports. The bot still sees the wake and status. Instead of a list, `report: true` selects chat only and `report: false` mutes all reports.

Room posts can include excerpts from assigned pages or mail. Use only rooms where everyone can see that information. If the team or membership changes, check the recipients before assigning the room again. If history shows `delivery_unconfirmed`, check the room before posting anything by hand. Replaying a receipt never sends another post.

Slack reports are off by default. To authorize automatic posts, add the routine ID to `slack.reports` on the bot's coordinator source for that channel. Set `deliverTo` to `["slack:C123"]` with the channel ID. This grants the bot permission to post that routine's results, including excerpts from assigned inputs, without reviewing each post. Use a dedicated project. The coordinator checks the saved account and channel membership before posting. Reports over 4,000 characters stay in history. Check the channel before retrying an unconfirmed delivery. Two consecutive `slack_needs_auth` results pause the routine.

To read pending mail, connect the coordinator inbox and set `mailbox` to one account ID from `mailbox_status`. Each run includes the oldest 20 pending messages at most. It neither marks them read nor acknowledges them. A later run can see the same messages. A page log or chat report can contain mail excerpts. Set `mailbox` to an empty string to remove access.

If the reader cannot supply that mailbox, the routine stops before calling the model. Two consecutive `mailbox_needs_auth` results pause the routine. Reconnect the same account, check `mailbox_status`, then resume the routine. The bot never substitutes another account.

To include a private page, assign its name and current revision with `page` and `pageRevision`. The routine can read only that version. To keep a log, set `append` to true when you assign the page. Each successful run adds its result, even when muted. If another editor changes the page, the routine reports `page_changed`. Read the page before assigning it again. To revoke access, update the routine with an empty `page`.

To include incoming messages, connect the coordinator inbox and set the saved wake task to run `bot_routine inbox` with the receipt. Use `inbox:email`, `inbox:slack`, `inbox:voice` or `inbox:webhook` for external messages. Use `inbox:review` for owner desk results. These report past decisions and deliveries. They do not authorize new actions.

To restrict a source to one account, append a colon and its ID from `senders`. To combine sources in one prompt, set `trigger` to an array such as `["inbox:email", "inbox:webhook"]`. Each routine gets only the matching events, once per receipt, even if an event matches twice. Check all matching runs before acknowledging each item. A retry skips existing runs, including failed ones. Read their history before deciding how to recover.

Prefer Amp GitHub subscriptions for a single commit or pull request. For a filtered watch, configure a `github` source on the coordinator with a unique `name` and signing secret. Set `subject` to one `owner/repo`. Choose `events` from `pr-opened`, `pr-updated`, `pr-comment`, `review`, `pr-closed`, `pr-merged`, `issue-opened`, `issue-closed`, `issue-comment` and `ci`. To limit senders, set `logins`. For CI, set either `pr` to the pull request number or `ciBranch` to the branch name. The listener accepts completed workflow runs.

Use a GitHub JSON webhook at `/events/<name>` with the matching secret. The coordinator checks `X-Hub-Signature-256` and accepts bodies up to 1 MiB. Choose `inbox:github` for all watches or append the matching ID from `senders`. A PR-specific watch stops after a selected close or merge. A routine with only that watch retires after the final wake. A combined routine keeps its other sources. Remove the external webhook separately.

For a custom webhook, configure a separate coordinator source with service `webhook`, a stable subject and a unique signing secret. For a source named `stock`, POST `{"event":"delivery-12","address":"webhook:stock","body":"17 units"}` to `/events/stock`. Set `X-Bot-Request-Timestamp` to Unix seconds. Set `X-Bot-Signature` to `v1=` followed by the lowercase hex HMAC-SHA256 of `v1:stock:<timestamp>:` and the exact body bytes. Reuse the event ID for retries. A changed payload with the same ID returns 409. Never share the bot's Amp wake key with a source.

Routines and results stay in the orb database, outside the Git snapshot. Deleting a routine disables it and keeps the reason, prompt and run history. Disable any associated Amp wake separately.

## Wake the same bot

Send a message or ask in the bot thread: “Every weekday at 09:00 Europe/Berlin, check the editorial calendar for deadlines today. Report only changes here. Do not edit events.” Verify the next run in **Automations**. Use an existing-thread schedule. Ask to pause, resume, change or remove it there. Snooze instead of archiving to keep delivery active.

For a webhook, use a dedicated trusted project. Set the bot's `wake` task through `bot_profile`. Configure `AMP_BOT_WAKE_THREAD` with the full thread ID and `AMP_BOT_WAKE_SECRET` with a unique random signing secret of at least 32 characters through Amp's secret settings. Reload the plugin in the bot thread. Treat the endpoint URL as a secret. The plugin never prints it. Keep the same secret with the authorized sender only.

For the coordinator, connect the project's inbox MCP server with Amp Workload Identity. Set `AMP_BOT_INBOX` to the server's module name, reload the plugin, and ask the top-level bot to run `bot_connect`. The plugin encrypts the webhook URL for that bot before registration. Retrying the same registration is safe. A different endpoint requires an owner change on the coordinator. The coordinator must recognize this exact owner, workspace, project, and thread. Do not put other workloads in a project with the signing secret.

Send a POST with a JSON body containing only `at` (Unix milliseconds) and `nonce` (a fresh UUID). Set `x-bot-signature` to the lowercase hex HMAC-SHA256 over the thread ID, one newline and the exact body bytes, using the signing secret. Use the nonce as `Idempotency-Key` and keep it on retries. The timestamp must be within five minutes of Amp's receipt. The sender can trigger only the saved task. Clear `wake` to stop running it and disable the trigger in Amp to stop accepting requests.

HTTP 200 means Amp queued the event. The plugin checks prior deliveries and reconciles uncertain appends against the thread. On an ordinary turn it checks the configured inbox for unprocessed receipts. Read `wake_events` by receipt. Use `acknowledge` after processing a one-way item. Check the destination before repeating an external action.

For a two-way voice relay, enable the owner desk and set `voice_return: true` on its `voice` source. Use `answer_call` with the receipt, sequence number, and a short result or blocker. This also marks the request as read. Set `end: true` on the last answer and put unfinished work in `remaining`. If the caller already hung up, the coordinator collects outstanding answers in request order. Post the resulting `review:chat` message in the private bot chat and acknowledge it. Review routines never receive these follow-ups.

Discarding a draft on the owner desk never wakes the bot or starts a review routine. The next ordinary turn receives up to 20 discarded request IDs. The plugin marks them read only after the turn finishes successfully. A canceled turn or a failed acknowledgment leaves unread notices for the next turn.

## Recover a bot

Check that the thread is unarchived, the plugin is loaded, and the profile is readable. The plugin keeps one SQLite database per owner and thread under `.amp/in/orb-backup/bots/`. Amp-hosted orbs [restore this directory subject to the backup limit](https://ampcode.com/docs/orbs/sizes-and-costs#what-is-saved-when-an-orb-is-replaced). Self-hosted orbs need separate storage. A replacement can lose browser sessions and installed apps. Verify each account again.

If the original thread has no local bot, ask: “Use `bot_backup restore` with `bot-editor` before creating a profile.” Restore checks the owner and thread ID. It refuses to overwrite existing data. Check the profile, contacts and notes on the next turn. Reload the plugin if the bot uses a webhook.

An older copy can bring back corrected or forgotten notes. Compare it with the latest saved state before resuming work. Git backups list routines for display only. Restore does not recreate them, and the next save removes those summaries. Check external schedules, prior deliveries and outstanding approvals before recreating any routine.

Run `bun test bots` from the plugin repository for the offline contract tests. They use temporary SQLite databases, local Git repositories and simulated Amp metadata, thread messages and webhooks. They fail if the plugin asks for confirmation. They do not start a billable routine or use a personal account.
