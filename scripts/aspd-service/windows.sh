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
exec ssh -T "$host" "\$ErrorActionPreference='Stop'; & ([scriptblock]::Create([Console]::In.ReadToEnd())) -Verb $verb -Commit '$sha' $scope" < "$(dirname "$0")/windows.ps1"
