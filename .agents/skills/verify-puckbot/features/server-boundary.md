# Server boundary

PuckBot acts with the tester's Amp account, so only the tester's own browser on the same computer may use it. Another website, another hostname, or a request without the page's header gets 403.

## Sub-features

- `boundary-bind` binds only to `127.0.0.1`.
- `boundary-host` refuses any `Host` other than `localhost:<port>` and `127.0.0.1:<port>`.
- `boundary-write` refuses any `POST` without `X-PuckBot: 1`.

## How to get to it (user POV)

- A tester never sees this unless something else on their machine or network tries to reach PuckBot.

## Driving it with curl

Preconditions:

- A launched instance; no bots needed.

- **Doctor.** `verify.sh doctor <run>` covers all three with `ok` lines; save its output to `$EVIDENCE/boundary-doctor.txt`.
- **Allowed.** `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/` and the same with `-H "Host: localhost:$PORT"`: both 200.
- **Wrong port in Host.** `-H "Host: localhost:1"`: 403.
- **Write with header, bad body.** `curl -s -X POST -H "Host: localhost:$PORT" -H 'x-puckbot: 1' -d '{}' http://127.0.0.1:$PORT/api/`: 400 with a validation message, so the header passed and no Amp turn started.

## Gotchas

- In an orb, `ss` also shows a link-local listener on the same port; that is Amp's service forwarder, not PuckBot.
- With `PUCKBOT_ALLOWED_LOGIN` set, the Host check is replaced by the Tailscale login header. Test that mode separately; it is off by default.
