# Install

A tester clones the repository and runs `./install.sh`, which checks Git, Bun and the Amp sign-in, offers to push the `bots` plugin to their personal plugins, and starts PuckBot on port 8796.

## Sub-features

- `install-tools` checks Git and Bun and installs locked dependencies, including the bundled Amp CLI.
- `install-login` detects a signed-in Amp CLI, or asks to sign in.
- `install-plugin` copies `bots/` (without tests) into personal plugins and pushes only on an explicit `y`.
- `install-start` starts the server and prints the URL.

## How to get to it (user POV)

- `git clone <repo> puckbot && cd puckbot && ./install.sh`, as the README says.

## Driving it with tmux

Preconditions:

- A fresh clone in an empty directory, such as `git clone . /tmp/puckbot-verify/install-<run>`.
- `PUCKBOT_STATE` and `PUCKBOT_PORT` set to this run's values, so it does not touch the tester's instance.
- **Never answer `y`** unless the run is authorized to change the signed-in account's personal plugins.

- **Run.** In a tmux session, `PUCKBOT_PORT=$PORT PUCKBOT_STATE=$STATE ./install.sh`. Expect `1/3 Checking tools`, `Git, Bun and Amp are ready.`, then `2/3 …` with a diff stat when the plugin differs, and a `[y/N]` prompt. Answer `n`: it prints `Skipped.` Then `3/3 Starting PuckBot` and `PuckBot is running. Open http://localhost:<port>`.
- **Without a terminal.** Run it with `</dev/null`: no prompt appears and the push is skipped.
- **Proof.** Save the tmux pane (`tmux capture-pane -p`) to `$EVIDENCE/install-transcript.txt`, check `GET /api/` returns 200, and check `amp clone user-plugins` shows no new commit.

## Gotchas

- The installer exports the bundled CLI directory on `PATH` because Amp's Git credential helper calls `amp` by name. A missing global `amp` must still work.
- `amp login` needs a browser; headless machines need `AMP_API_KEY`.
- A brand-new Amp account's personal plugins repository, signed-commit requirements and macOS or WSL behavior are not covered by this orb.
- The installer `exec`s the server; stop it with Ctrl+C in tmux, then run `verify.sh cleanup`.
