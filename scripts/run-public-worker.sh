#!/usr/bin/env bash
set -euo pipefail
state="${RUNNER_TEMP:?}/oc-live-progress"
case "${1:-}" in
  start)
    mkdir -m 700 "$state"
    # Never give the agent workflow command files or publishing credentials.
    nohup env -u GITHUB_ENV -u GITHUB_PATH -u GITHUB_OUTPUT -u GITHUB_STEP_SUMMARY \
      -u GITHUB_STATE -u GITHUB_TOKEN -u GH_TOKEN -u MULTICA_TOKEN -u DOPPLER_TOKEN \
      -u ACTIONS_RUNTIME_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_TOKEN -u ACTIONS_ID_TOKEN_REQUEST_URL \
      bash -c 'node src/remote-run.mjs run; rc=$?; printf "%s\n" "$rc" > "$1/exit.tmp"; mv "$1/exit.tmp" "$1/exit"; exit "$rc"' _ "$state" \
      > "$state/worker.log" 2>&1 < /dev/null &
    ;;
  wait)
    for ((i=0;i<900;i++)); do
      if [[ -f "$state/exit" ]]; then
        read -r rc < "$state/exit"
        [[ "$rc" =~ ^[0-9]{1,3}$ ]] && (( rc <= 255 ))
        printf 'Worker exit code: %s\n' "$rc"
        exit "$rc"
      fi
      sleep 1
    done
    echo 'Worker result deadline exceeded' >&2
    exit 124
    ;;
  *) exit 2 ;;
esac
