#!/usr/bin/env bash
# Drive an isolated PuckBot instance for verification. Run from anywhere in the repo.
#   verify.sh launch            start a fresh instance; prints RUN, PORT, URL, STATE, EVIDENCE
#   verify.sh doctor  <run>     read-only health check; exits non-zero on any failure
#   verify.sh bots    <run>     the instance's saved bot list (bots.json)
#   verify.sh export  <run> <bot-id> <file>   save the bot's Amp thread export as evidence
#   verify.sh cleanup <run>     stop the instance, archive bots this run created, delete state
# Evidence in .amp/in/artifacts/verify-puckbot/<run>/ survives cleanup.
set -euo pipefail
repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
root=/tmp/puckbot-verify
# Like install.sh: Bun's installer may not have edited the shell profile, and testers have only the bundled amp.
command -v bun >/dev/null || PATH="$HOME/.bun/bin:$PATH"
command -v amp >/dev/null || PATH="$repo/app/server/node_modules/.bin:$PATH"
cmd=${1:-}
run=${2:-}

need_run() {
	[[ -n $run && -f $root/$run/run.env ]] || { echo "Unknown run '$run'. Runs: $(ls $root 2>/dev/null | tr '\n' ' ')" >&2; exit 2; }
	# shellcheck disable=SC1090
	source "$root/$run/run.env"
}
api() { curl -sS -H "Host: localhost:$PORT" "$@"; }
# "<command> <address:port>" per TCP listener on port $1: ss on Linux, lsof on macOS.
listeners() {
	if command -v ss >/dev/null; then
		ss -ltnp 2>/dev/null | awk -v p=":$1" 'substr($4, length($4) - length(p) + 1) == p { match($0, /"[^"]+"/); print substr($0, RSTART + 1, RLENGTH - 2), $4 }'
	else
		lsof -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | awk 'NR > 1 { print $1, $9 }'
	fi
}
# The orb's own service forwarder may also listen on a link-local address; only bun's sockets count.
bun_local_only() {
	local bun
	bun=$(listeners "$1" | awk '$1 == "bun"')
	[[ -n $bun ]] && ! grep -vq " 127.0.0.1:$1\$" <<<"$bun"
}

case $cmd in
launch)
	command -v bun >/dev/null || { echo "bun is not on PATH" >&2; exit 1; }
	(cd "$repo/app/server" && bun install --frozen-lockfile >/dev/null)
	run=$(date +%d%H%M%S)-$RANDOM
	port=$((18700 + RANDOM % 200))
	state=$root/$run/state
	evidence=$repo/.amp/in/artifacts/verify-puckbot/$run
	mkdir -p "$state" "$evidence"
	chmod 700 "$root/$run"
	started=$(($(date +%s) * 1000))
	server="cd '$repo/app/server' && PUCKBOT_STATE='$state' PUCKBOT_PORT=$port exec bun server.ts"
	if [[ ${AMP_ORB:-} == 1 ]] && command -v amp >/dev/null; then
		amp orb service start "pbv-$run" --command "$server" --port "$port" >/dev/null
		mode=service
	else
		nohup bash -c "$server" >"$root/$run/server.log" 2>&1 &
		echo $! >"$root/$run/server.pid"
		mode=pid
	fi
	cat >"$root/$run/run.env" <<EOF
RUN=$run
PORT=$port
URL=http://localhost:$port
STATE=$state
EVIDENCE=$evidence
MODE=$mode
STARTED_MS=$started
EOF
	for _ in $(seq 60); do
		[[ $(curl -s -o /dev/null -w '%{http_code}' -H "Host: localhost:$port" "http://127.0.0.1:$port/api/") == 200 ]] && break
		sleep 0.5
	done
	cat "$root/$run/run.env"
	[[ $(curl -s -o /dev/null -w '%{http_code}' -H "Host: localhost:$port" "http://127.0.0.1:$port/api/") == 200 ]] || { echo "Not ready after 30 s. Run: $0 cleanup $run" >&2; exit 1; }
	echo "READY"
	;;
doctor)
	need_run
	fail=0
	check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; fail=1; fi; }
	if [[ $MODE == service ]]; then
		check "service pbv-$RUN is running" "amp orb service status pbv-$RUN 2>/dev/null | grep -qi running"
	else
		check "server pid $(cat "$root/$RUN/server.pid") is alive" "kill -0 $(cat "$root/$RUN/server.pid") 2>/dev/null"
	fi
	check "GET /api/ answers 200" "[[ \$(api -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/api/) == 200 ]]"
	release=$(api -D - -o /dev/null "http://127.0.0.1:$PORT/api/" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-puckbot-release"{print $2}')
	check "serves this checkout (release '$release' = HEAD $(git -C "$repo" rev-parse --short HEAD))" "[[ '$release' == '$(git -C "$repo" rev-parse --short HEAD)' ]]"
	check "bun listens on 127.0.0.1 only" "bun_local_only $PORT"
	check "foreign Host gets 403" "[[ \$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example' http://127.0.0.1:$PORT/api/) == 403 ]]"
	check "POST without X-PuckBot gets 403" "[[ \$(api -o /dev/null -w '%{http_code}' -X POST -d '{}' http://127.0.0.1:$PORT/api/) == 403 ]]"
	check "Amp CLI is signed in" "amp threads list --limit 1 --json >/dev/null 2>&1"
	exit $fail
	;;
bots)
	need_run
	cat "$STATE/bots.json" 2>/dev/null || echo "[]"
	;;
export)
	need_run
	thread=$(jq -r --arg id "${3:?bot id}" '.[] | select(.id == $id) | .thread' "$STATE/bots.json")
	[[ -n $thread ]] || { echo "No bot '$3' in this run" >&2; exit 2; }
	amp threads export "$thread" >"${4:?output file}"
	jq -c '{id, title, pinned, created, visibility: .meta.visibility, executorType: .meta.executorType, projectID: .meta.projectID, sharedUserIDs: .meta.sharedUserIDs, messages: (.messages | length)}' "$4"
	;;
cleanup)
	need_run
	if [[ $MODE == service ]]; then
		amp orb service logs "pbv-$RUN" >"$EVIDENCE/server.log" 2>&1 || true
		amp orb service stop "pbv-$RUN" >/dev/null 2>&1 || true
	elif [[ -f $root/$RUN/server.pid ]]; then
		kill "$(cat "$root/$RUN/server.pid")" 2>/dev/null || true
	fi
	[[ -f $root/$RUN/server.log ]] && cp "$root/$RUN/server.log" "$EVIDENCE/server.log"
	# Archive only threads created after launch: bots this run made, never imported ones.
	for thread in $(jq -r '.[].thread' "$STATE/bots.json" 2>/dev/null); do
		# Amp refuses repeated full reads of one thread for about a minute.
		for _ in 1 2 3 4; do
			created=$(amp threads export "$thread" 2>/dev/null | jq -r '.created // empty') || true
			[[ -n $created ]] && break
			sleep 20
		done
		if [[ -z $created ]]; then
			echo "unread  $thread (export failed; archive it by hand if this run created it)"
		elif (( created >= STARTED_MS )); then
			amp threads archive "$thread" >/dev/null && echo "archived $thread"
		else
			echo "kept    $thread (existed before this run)"
		fi
	done
	rm -rf "${root:?}/$RUN"
	echo "Evidence kept in $EVIDENCE"
	ls "$EVIDENCE"
	;;
*)
	sed -n 2,8p "$0"
	exit 2
	;;
esac
