#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
command -v bun >/dev/null || export PATH="$HOME/.bun/bin:$PATH"
fail() { echo "$*" >&2; exit 1; }

# Parse the whole function before checkout replaces the script on disk.
change_version() {
	local current target tag changes previous=refs/puckbot/previous pending=refs/puckbot/pending
	current=$(git rev-parse HEAD)
	changes=$(git status --porcelain --untracked-files=all)
	[[ -z $changes ]] || fail 'Local changes found. Keep this folder and use a clean clone instead.'
	bun -e 'Bun.listen({ hostname: "127.0.0.1", port: Number(process.env.PUCKBOT_PORT || 8796), socket: { data() {} } }).stop()' 2>/dev/null || fail 'Check Bun and stop the running server first. Use the same PUCKBOT_PORT as the server.'
	if target=$(git rev-parse --verify -q "$pending") && [[ $target != "$current" ]]; then
		[[ ${1:-} == --rollback ]] || fail 'An earlier update was interrupted. Run ./rollback.sh first.'
	elif [[ ${1:-} == --rollback ]]; then
		target=$(git rev-parse --verify -q "$previous") || fail 'No previous version saved by ./update.sh in this clone.'
	else
		tag=$(bun app/server/releases.ts)
		if [[ -z $tag ]]; then echo 'No newer Puckbot release on GitHub.'; return; fi
		echo "Updating to $tag. Release notes: https://github.com/5omeOtherGuy/puckbot/releases/tag/$tag"
		git fetch --no-tags https://github.com/5omeOtherGuy/puckbot.git "refs/tags/$tag"
		target=$(git rev-parse 'FETCH_HEAD^{commit}')
		git merge-base --is-ancestor "$current" "$target" || fail 'This checkout differs from the release history. Use a fresh clone.'
		git show "$target:app/server/package.json" | bun -e 'if ("v" + (await Bun.stdin.json()).version !== Bun.argv[1]) process.exit(1)' "$tag" || fail 'The release version does not match its tag.'
		git update-ref "$pending" "$current"
	fi
	git checkout --quiet --detach --no-overwrite-ignore "$target"
	if ! ./install.sh --sync "$current"; then
		echo 'Restoring the original app. Check your personal plugin in Amp if a push was interrupted.' >&2
		git checkout --quiet --detach --no-overwrite-ignore "$current"
		(cd app/server && bun install --frozen-lockfile) || fail 'Could not restore dependencies. Run ./install.sh before restarting.'
		return 1
	fi
	if [[ ${1:-} != --rollback ]]; then
		git update-ref "$previous" "$current"
	elif [[ $target == "$(git rev-parse --verify -q "$previous" || true)" ]]; then
		git update-ref -d "$previous"
	fi
	git update-ref -d "$pending"
	echo 'Start with: bun run --cwd app/server start'
	echo 'Refresh the page and use Reload Configuration in each existing bot thread.'
}
change_version "$@"
