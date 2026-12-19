# Run the coordinator

Use a trusted Linux host with [uv](https://docs.astral.sh/uv/). Run the commands below from `coordinator/`. The coordinator reads one JSON document on standard input and stores private state outside the checkout.

## Start a local instance

1. Install the pinned dependencies in uv's cache and check the entry point:

   ```sh
   uv run --no-project --python 3.12 --with-requirements requirements.txt python -B coordinator.py --help
   ```

2. Create a private JSON record in your secret manager. Replace the example IDs and generate a unique random `secret` of at least 32 characters. Use the Amp user and project IDs, not display names. Include `workspace` at the top level for a workspace project. Use a lowercase HTTPS origin without a path, trailing slash, or default port.

   ```json
   {
     "origin": "https://inbox.example.org",
     "owner": "<user-id>",
     "bots": [{
       "thread": "T-00000000-0000-0000-0000-000000000001",
       "project": "<project-id>",
       "secret": "<generate in your secret manager>",
       "sources": []
     }]
   }
   ```

3. Use a private shell. Replace `read-config` below with the command that writes the raw record to the pipe. Never pass the record as a command argument. Keep the state directory on a private volume.

   ```sh
   umask 077
   state="$HOME/.local/state/puckbot"
   mkdir -p "$state"
   read-config | uv run --offline --no-project --python 3.12 --with-requirements requirements.txt \
     python -B coordinator.py --state "$state" --port 8765
   ```

4. From another shell on the host, check that the MCP listener requires authentication. Replace the host header with your configured hostname. Expect `401`.

   ```sh
   curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: inbox.example.org' http://127.0.0.1:8765/mcp
   ```

Stop the foreground instance with Ctrl+C. Only one process can use a state directory. The [configuration models](../coordinator/coordinator.py) define optional sources, mailboxes, calendars, and timers. Start with no sources or outbound accounts.

## Connect the inbox

1. Put the loopback listener behind HTTPS at `origin`. Preserve the original Host header and signed request bodies. Keep authorization headers, webhook URLs, and request bodies out of logs.
2. In the dedicated Amp project, connect `origin` plus `/mcp` as a remote MCP server with Amp Workload Identity. Set `AMP_BOT_INBOX` to its module name and `AMP_BOT_WAKE_THREAD` to the full thread ID. Store the matching bot secret as `AMP_BOT_WAKE_SECRET` in Amp secrets.
3. Reload the plugin in that private top-level thread. Set a fixed `wake` task with `bot_profile` to read the receipt and report pending items without sending anything. Run `bot_connect`. A retry with the same endpoint is safe. A changed endpoint needs owner intervention.
4. Add one [event source](../bots/README.md#run-a-text-task-without-chat-history) with its own signing secret. Restart the coordinator with the updated configuration. Send a synthetic event and confirm the right bot sees it before enabling real traffic.

To schedule a routine, choose either an Amp schedule or `timers: true` on the coordinator with `timer: true` on the routine. Using both risks duplicate work.

## Run on an Amp Box

An [Amp Box](https://ampcode.com/docs/boxes) can host the coordinator instead of a workstation. The smallest size, `b1.tiny`, is enough: the coordinator uses about 60 MiB of memory, and extra bots add little.

1. On Linux x64 with uv, deploy from `coordinator/` in a checkout of this repository. The first deploy fails because the service has no configuration yet.

   ```sh
   amp boxes deploy --on <namespace>/<box> --name <deployment>
   ```

2. Store the JSON record from [Start a local instance](#start-a-local-instance) as the deployment secret `PUCKBOT_CONFIG`, for example with `amp secrets set PUCKBOT_CONFIG --box <namespace>/<box> --deployment <deployment> --secret --data-file <file>`. Leave out `origin`; the coordinator uses the deployment's URL. Leave out `desk`; the coordinator refuses to start with it.
3. Deploy again with the same command. Expect `401` from the deployment's URL plus `/mcp`.
4. Follow [Connect the inbox](#connect-the-inbox) from step 2, with the deployment's URL as `origin`.

Keep the deployment public. A private deployment turns away webhooks and Amp's MCP requests, and the coordinator authenticates every request itself. A Box has no owner desk, so outbound mail, calendar changes, and Slack replies stay off; incoming sources, mailbox reading, and timers work as on a workstation. To change the configuration, update the secret and deploy again.

The coordinator keeps its state in `state` under the deployment's data directory. It survives redeploys but not deletion of the Box. Shortly after each deploy, the Box gives its own account access to the whole data directory again. The coordinator removes that access whenever it starts, but treat the state as readable by threads on the Box.

## Enable the owner desk

Add a top-level `desk` object with a separate `port` and paths for `certificate`, `private_key`, and `owner_ca`. Use a server certificate valid for the loopback IP and a dedicated CA for the owner's client certificate. Keep the private keys outside the repository.

Restart the coordinator. Open the desk on the host over HTTPS using `127.0.0.1` and the desk port. Present the owner client certificate. The desk checks the exact host and origin. Never route it through the public MCP proxy. Test with a synthetic draft before connecting outbound accounts.

## Run under systemd

Use a systemd user manager with `systemd-creds --user` support and `/usr/bin/uv`. Warm the runtime cache as the service user with the first command above. Stop the foreground process first. Use the same `state` variable and secret manager command as before.

```sh
uvbot() {
  /usr/bin/uv run --offline --no-project --python 3.12 --with-requirements requirements.txt \
    python -B service.py --state "$state" "$@"
}
read-config | uvbot configure
uvbot start --port 8765
systemctl --user status amp-bots-8765.service
```

`configure` seals the settings as `inbox.cred`. After changing settings, run `configure` again and restart the unit. Use `systemctl --user stop amp-bots-8765.service` to stop it. For a quick trial, `uvbot start --port 8765` runs a transient unit from this checkout. Install a long-running service with `deploy` instead.

## Deploy reviewed code

A long-running service runs a read-only copy of one commit, never a working checkout. Land the change on `origin/main` first. Then run this from a checkout of the repository:

```sh
uvbot deploy --port 8765
```

`deploy` refuses any commit that `origin/main` does not contain. It exports `coordinator/` from Git to `~/.local/share/puckbot/releases/<commit>`, removes write permission, and points `~/.local/share/puckbot/current` at it. The unit always runs from `current/coordinator` and starts with the user manager. `deploy` restarts the unit and waits until it answers on loopback and keeps the same process for 10 seconds. If it doesn't, `deploy` points `current` back at the previous release, restarts, and exits with an error. Pass `--revision <commit>` to roll back on purpose. Uncommitted files and local branches never reach the service.

The unit decrypts `inbox.cred` in its start command and pipes the settings to the coordinator. After a crash, systemd retries after 3 seconds, backs off to 60 seconds, and never gives up. A restart issued during an automatic restart is safe. (Units that use `LoadCredentialEncrypted` wedge in that case on systemd 262.)

## Read mail

Use `senders` for exact addresses or `sender_pattern` for a regular expression that a mailbox applies to the `From` address. Several bots can read the same inbox; give each its own mailbox entry and filter.

The reader accepts a message when the provider reports DMARC `pass`. When the sender's domain publishes no DMARC policy, it accepts an SPF or DKIM pass for the `From` domain or its parent or subdomain. It rejects every other DMARC result.

## Recover interrupted work

| Symptom | Next action |
| --- | --- |
| `deploy` refused or restored the previous release | Read `journalctl --user -u amp-bots-8765.service`. Fix the change on `origin/main` and deploy again. The previous release keeps running. |
| Startup rejects the state directory | Check ownership, mode `0700`, and the existing process. Never point a different workload at an old inbox. |
| A connected bot gets `401` | Compare the configured origin, owner, workspace, project, and thread with the Amp connection. Check that the thread is still private. |
| A wake is late or a report is unconfirmed | Inspect pending receipts, routine history, and the destination before retrying. Acknowledge only handled items. |
| An orb was replaced | Follow [bot recovery](../bots/README.md#recover-a-bot). Recheck logins and schedules separately. |

Before moving coordinator state, stop the unit and back up the entire private directory securely. Keep access to the original configuration in the vault. A new host may need to seal it again.

## Test the coordinator

Install Bun as well as uv. The tests exercise routing, delivery, review, peer mail, enrollment, and wake retries with synthetic bots and the plugin in this repository. They need no Amp account or network access.

```sh
uv run --no-project --python 3.12 --with-requirements requirements.txt \
  python -B -m unittest discover
```
