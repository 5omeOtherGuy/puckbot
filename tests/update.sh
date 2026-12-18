#!/usr/bin/env bash
# Linux integration check: disposable releases and a personal plugins remote.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME=$tmp PUCKBOT_STATE=$tmp/state REAL_BUN=$(command -v bun)
export PATH="$tmp/bin:$PATH" GIT_ALLOW_PROTOCOL=file GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=$tmp/.gitconfig
export PUCKBOT_PORT=0
unset AMP_API_KEY
mkdir -p "$tmp/bin" "$tmp/state" "$tmp/source/app/server"
echo '[{"name":"Keep me"}]' > "$tmp/state/bots.json"
git config --global user.name Tester
git config --global user.email tester@example.com
git config --global url."$tmp/source".insteadOf https://github.com/5omeOtherGuy/puckbot.git
git init -q --bare "$tmp/plugins"

# Use Bun for release selection. Substitute only GitHub's response and the Amp package.
cat > "$tmp/github.js" <<'EOF'
globalThis.fetch = async () => Response.json([
	{ draft: true, published_at: 'today', tag_name: 'v9.0.0' },
	{ draft: false, published_at: 'today', tag_name: 'v0.1.0-alpha.2' },
	{ draft: false, published_at: 'today', tag_name: 'v0.1.0-alpha.10' },
])
EOF
cat > "$tmp/bin/bun" <<'EOF'
#!/usr/bin/env bash
case $1 in
	install) mkdir -p node_modules/.bin; cp "$HOME/bin/amp" node_modules/.bin/amp ;;
	app/server/releases.ts) exec "$REAL_BUN" --preload "$HOME/github.js" "$@" ;;
	*) exec "$REAL_BUN" "$@" ;;
esac
EOF
cat > "$tmp/bin/amp" <<'EOF'
#!/usr/bin/env bash
case $1 in
	--version|threads) exit 0 ;;
	clone) exec git clone -q "$HOME/plugins" "$3" ;;
	*) exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/"*
cd "$tmp/source"
cp "$root"/{install.sh,update.sh,rollback.sh,LICENSE,.gitignore} .
cp "$root/app/server/releases.ts" app/server/
mkdir bots
git init -q
for n in 2 10; do
	echo "{\"version\":\"0.1.0-alpha.$n\"}" > app/server/package.json
	echo "plugin $n" > bots/index.ts
	git add .gitignore LICENSE ./*.sh app bots
	git commit -qm "Release $n" -- .gitignore LICENSE ./*.sh app bots
	git tag "v0.1.0-alpha.$n"
done
git clone -q --no-tags "$tmp/source" "$tmp/app"
cd "$tmp/app"
git checkout -q --detach HEAD~1
old=$(git rev-parse HEAD)
echo private > bots/.env
approve() { printf 'y\n' | script -qec "$1" /dev/null; }
approve "./install.sh --sync $old"
git -C "$tmp/plugins" show HEAD:bots/LICENSE | cmp - LICENSE
if git -C "$tmp/plugins" cat-file -e HEAD:bots/.env 2>/dev/null; then exit 1; fi
echo 'local edit' > notes.txt
if ./update.sh; then exit 1; fi
grep -qx 'local edit' notes.txt
rm notes.txt
if ./update.sh </dev/null; then exit 1; fi
[[ $(git rev-parse HEAD) == "$old" ]]
git -C "$tmp/plugins" show HEAD:bots/index.ts | grep -qx 'plugin 2'
approve ./update.sh
grep -qx 'plugin 10' bots/index.ts
git -C "$tmp/plugins" show HEAD:bots/index.ts | grep -qx 'plugin 10'
./update.sh
approve ./rollback.sh
[[ $(git rev-parse HEAD) == "$old" ]]
git -C "$tmp/plugins" show HEAD:bots/index.ts | grep -qx 'plugin 2'
git update-ref refs/puckbot/pending HEAD
git checkout -q --detach origin/HEAD
if ./update.sh; then exit 1; fi
./rollback.sh
[[ $(git rev-parse HEAD) == "$old" ]]
git clone -q "$tmp/plugins" "$tmp/edited"
echo 'custom' > "$tmp/edited/bots/index.ts"
git -C "$tmp/edited" commit -qm Customize -- bots/index.ts
git -C "$tmp/edited" push -q
if approve ./update.sh; then exit 1; fi
git -C "$tmp/plugins" show HEAD:bots/index.ts | grep -qx custom
[[ $(git rev-parse HEAD) == "$old" ]]
[[ $(cat "$PUCKBOT_STATE/bots.json") == '[{"name":"Keep me"}]' ]]
echo 'Update, rollback and preservation checks passed.'
