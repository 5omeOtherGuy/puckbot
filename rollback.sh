#!/usr/bin/env bash
set -eu
exec "$(dirname "$0")/update.sh" --rollback
