#!/usr/bin/env bash
set -euo pipefail
verb=$1 host=$2 sha=${3:-}
[[ $host == alphawin ]] || { echo "Expected alphawin" >&2; exit 1; }
case "$verb" in
  deploy)
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo "Expected full source SHA" >&2; exit 1; }
    git fetch --quiet origin refs/heads/main:refs/remotes/origin/main
    if [[ $(git rev-parse --verify "$sha^{commit}") != "$sha" ]] ||
       ! git merge-base --is-ancestor "$sha" origin/main; then
      echo "$sha is not a commit on origin/main" >&2
      exit 1
    fi
    ;;
  status) ;;
  *) exit 1 ;;
esac

# Stream the current operator script. Even first-time status leaves no file.
# Isolated acceptance runs use a separate keeper, service name and namespace.
scope=""
if [[ -n ${ASPD_WINDOWS_TEST_TASK:-} ]]; then
  [[ $ASPD_WINDOWS_TEST_TASK =~ ^T-[0-9]+$ ]] || exit 1
  scope="-TestTask $ASPD_WINDOWS_TEST_TASK"
fi

script="$(dirname "$0")/windows.ps1"
invoke_worker() {
  ssh -T "$host" "\$ErrorActionPreference='Stop'; & ([scriptblock]::Create([Console]::In.ReadToEnd())) -Verb $verb -Commit '$sha' $scope $1" < "$script"
}

# A pin predating the native build contract still deploys Bun, including
# rollback. Never fall back to Bun if a native build or transfer fails.
if [[ $verb == status ]]; then
  invoke_worker ""
  exit
fi
recipes=$(git show "$sha:justfile")
if ! grep -Eq '^build-raspd-windows[[:space:]]' <<< "$recipes"; then
  invoke_worker ""
  exit
fi

# Check before compiling. The worker repeats the check under the deploy
# lock after the build in case another operator activated this pin.
plan=$(invoke_worker "-Role sole" | tr -d '\r')
if [[ $plan != build ]]; then
  [[ $plan == '{'* ]] || { echo "Invalid deploy preflight" >&2; exit 1; }
  printf '%s\n' "$plan"
  exit
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
just build-raspd-windows "$sha" "$tmp/raspd.exe" >&2
digest=$(shasum -a 256 "$tmp/raspd.exe" | cut -d' ' -f1)
[[ $digest =~ ^[0-9a-f]{64}$ ]] || exit 1

# One SSH stream: read exactly the script prefix as UTF-8, then copy the
# remaining bytes unchanged to a private file under the namespace.
length=$(wc -c < "$script")
cat "$script" "$tmp/raspd.exe" | ssh -T "$host" "
  \$ErrorActionPreference='Stop'
  \$stream=[Console]::OpenStandardInput()
  \$bytes=[byte[]]::new($length)
  \$stream.ReadExactly(\$bytes,0,\$bytes.Length)
  & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString(\$bytes))) -Verb deploy -Commit '$sha' $scope -Role sole -Payload \$stream -Digest '$digest'"
