#!/bin/sh
set -eu

bun=$1
asp=$2
asp_home=$3
shift 3

printf '\n%s Codex home maintenance starts\n' "$(date -u +%FT%TZ)"
df -k "$asp_home"
status=0
"$bun" "$asp" gc --scope-roots --asp-home "$asp_home" "$@" || status=$?
df -k "$asp_home"
printf '%s Codex home maintenance exited %s\n' "$(date -u +%FT%TZ)" "$status"
exit "$status"
