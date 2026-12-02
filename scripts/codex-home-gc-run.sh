#!/bin/sh
set -eu

# The loaded LaunchAgent calls this checkout path directly.
exec "$1" "${0%.sh}.ts" "$@"
