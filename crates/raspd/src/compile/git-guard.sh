#!/bin/bash
# git for agent seats on macOS: adds -I to `git grep`, so it skips binary files.
# `git grep -E` there uses memory without limit on them (max3 ran out, 2026-12-16).
# -I goes before the caller's own flags, so a later -a or --text still wins.

# By path, never through PATH, which would find this file again.
for git in /opt/homebrew/bin/git /usr/local/bin/git /usr/bin/git; do
  [ -x "$git" ] && break
done

n=1
while [ "$n" -le "$#" ]; do
  case ${!n} in
    -C | -c | --git-dir | --work-tree | --namespace | --config-env | --attr-source) n=$((n + 2)) ;;
    -*) n=$((n + 1)) ;;
    *) break ;;
  esac
done
next=$((n + 1))
if [ "${!n}" = grep ] && [ "${!next}" != --help ]; then
  exec "$git" "${@:1:n}" -I "${@:next}"
fi
exec "$git" "$@"
