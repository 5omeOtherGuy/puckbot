#!/usr/bin/env bash
# Puckbot pre-alpha installer for macOS and Linux (Windows: use WSL).
# 1. Checks Bun and Git, installs dependencies and checks your Amp login.
# 2. Installs the bots plugin into your personal Amp plugins (asks before pushing).
# 3. Starts the chat app on http://localhost:8796.
# Safe to run again: unchanged steps are skipped.
set -euo pipefail
cd "$(dirname "$0")"
repo=$PWD
port=${PUCKBOT_PORT:-8796}

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
# Without a terminal to answer, the answer is no.
ask() { local reply; [[ -t 0 ]] && read -r -p "$1 [y/N] " reply && [[ $reply =~ ^[Yy]([Ee][Ss])?$ ]]; }

say "1/3 Checking tools"
command -v git >/dev/null || fail "Install Git first: https://git-scm.com/downloads"
if ! command -v bun >/dev/null; then export PATH="$HOME/.bun/bin:$PATH"; fi
command -v bun >/dev/null || fail "Install Bun first: curl -fsSL https://bun.sh/install | bash   (then open a new terminal)"
(cd app/server && bun install --frozen-lockfile >/dev/null) || fail "bun install failed in app/server."
# Amp's Git credential helper also looks up `amp` on PATH.
export PATH="$repo/app/server/node_modules/.bin:$PATH"
amp --version >/dev/null || fail "The bundled Amp CLI could not start. Check the platform requirements in the README."
if ! amp threads list --limit 1 --json >/dev/null; then
	[[ -t 0 ]] || fail "Sign in from a terminal with app/server/node_modules/.bin/amp login, or set AMP_API_KEY for headless use."
	echo "Sign in to Amp in the browser window that opens."
	amp login || fail "Amp sign-in did not finish. Run: app/server/node_modules/.bin/amp login"
fi
[[ -n ${AMP_THREADS_TOKEN:-} ]] || fail "Set AMP_THREADS_TOKEN to an Amp personal access token for your whole account with only threads:write, threads.meta:read, threads.meta:write and threads.contents:read. See app/server/README.md."
echo "Git, Bun and Amp are ready."

say "2/3 Installing the bots plugin into your personal Amp plugins"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd "$work" && amp clone user-plugins plugins) || fail "Could not clone your personal plugins. Run app/server/node_modules/.bin/amp plugins repositories to check access."
plugins=$work/plugins
# Copy only release files, never ignored files such as a local .env.
plugin_files() {
	git archive "$1" LICENSE bots | tar -x -C "$2"
	mv "$2/LICENSE" "$2/bots/LICENSE"
	rm -rf "$2/bots/tests"
}
plugin_files HEAD "$work"
if [[ ${1:-} == --sync && -e $plugins/bots ]]; then
	mkdir "$work/previous"
	plugin_files "$2" "$work/previous"
	if ! diff -qr "$plugins/bots" "$work/previous/bots" >/dev/null && ! diff -qr "$plugins/bots" "$work/bots" >/dev/null; then
		fail "Your personal bots plugin has separate changes. Review them before replacing it with ./install.sh."
	fi
fi
rm -rf "$plugins/bots"
mv "$work/bots" "$plugins/bots"
if [[ -z $(git -C "$plugins" status --porcelain -- bots) ]]; then
	echo "The bots plugin is already up to date."
else
	git -C "$plugins" add -A -- bots
	git -C "$plugins" diff --cached --stat -- bots | tail -5
	echo "Pushing replaces the entire bots/ folder in your personal plugins. Amp loads it in new threads."
	if ask "Push the bots plugin to your personal plugins now?"; then
		git -C "$plugins" commit -q -m "Install the Puckbot bots plugin" -- bots || fail "Check your Git author and signing settings, then rerun ./install.sh."
		git -C "$plugins" push -q || fail "Push failed. Your personal plugins repository may require signed commits."
		echo "Installed. Threads that are already open load it after 'Reload Configuration'."
	else
		[[ ${1:-} != --sync ]] || fail "Plugin change declined."
		echo "Skipped. PuckBot cannot set up new bots until the plugin is installed."
	fi
fi

rm -rf "$work"
trap - EXIT
if [[ ${1:-} == --sync ]]; then exit 0; fi
say "3/3 Starting PuckBot"
echo "Open http://localhost:$port in your browser and select Add a bot. Press Ctrl+C to stop."
echo "Start it again later with: bun run --cwd '$repo/app/server' start"
cd app/server
PUCKBOT_PORT=$port exec bun server.ts
