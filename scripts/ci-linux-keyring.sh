#!/usr/bin/env bash
# CI only (Linux). Run it inside a D-Bus session:
#
#   dbus-run-session -- bash scripts/ci-linux-keyring.sh
#
# What it does:
#   1. starts gnome-keyring's Secret Service, unlocked with an empty password
#      (a throwaway CI runner, nothing real is stored in it),
#   2. waits until the keychain really accepts a write, using the same native
#      library the vault uses (@napi-rs/keyring), instead of hoping that a
#      fixed start-up order worked,
#   3. only then runs the smoke test and the unit tests in that same session.
#
# If the keychain never becomes ready, it fails here with the facts that are
# needed to debug it (shown in the job's annotations), rather than letting
# dozens of vault tests fail with "unlock prompt was dismissed".
set -euo pipefail

PROBE='
const { Entry } = require("@napi-rs/keyring");
const entry = new Entry("ae-ci-probe", "probe");
entry.setPassword("x"); // not a secret: only proves the keychain accepts writes
if (entry.getPassword() !== "x") { console.error("read-back mismatch"); process.exit(2); }
entry.deletePassword();
'

ATTEMPTS=20
SLEEP=0.5
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

start_keyring() {
  # Output goes to a file, not a $(...) capture: the daemon forks and keeps the
  # pipe open, so a capture could hang. The file holds the NAME=value lines the
  # daemon prints (for example GNOME_KEYRING_CONTROL) and they are exported so
  # that clients talk to this very instance.
  # `echo ""` (one empty line = empty password) is the form that already worked on Linux Node 22.
  echo "" | gnome-keyring-daemon "$@" --unlock --components=secrets >"$WORK/keyring.env" 2>"$WORK/keyring.err" || true
  while IFS='=' read -r name value; do
    case "$name" in
      GNOME_KEYRING_CONTROL | SSH_AUTH_SOCK) export "$name=$value" ;;
    esac
  done <"$WORK/keyring.env"
}

probe() {
  node -e "$PROBE" >"$WORK/probe.out" 2>&1
}

wait_ready() {
  local i
  for ((i = 1; i <= ATTEMPTS; i++)); do
    if probe; then
      echo "keyring ready after attempt $i"
      return 0
    fi
    sleep "$SLEEP"
  done
  return 1
}

diagnostics() {
  {
    echo "last probe output:"
    cat "$WORK/probe.out" 2>/dev/null || true
    echo "DBUS_SESSION_BUS_ADDRESS=${DBUS_SESSION_BUS_ADDRESS:-<unset>}"
    echo "GNOME_KEYRING_CONTROL=${GNOME_KEYRING_CONTROL:-<unset>}"
    echo "keyring daemon stdout:"
    cat "$WORK/keyring.env" 2>/dev/null || true
    echo "keyring daemon stderr:"
    cat "$WORK/keyring.err" 2>/dev/null || true
    echo "processes:"
    ps -eo pid,args 2>/dev/null | grep -E 'gnome-keyring|dbus' | grep -v grep || echo "(none)"
    echo "bus names:"
    dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus \
      org.freedesktop.DBus.ListNames 2>&1 | grep -E 'secrets|keyring|error' || echo "(no secrets/keyring name on the bus)"
  } 2>&1
}

fail() {
  local report
  report="$(diagnostics)"
  echo "$report"
  # %0A makes the newlines survive into the public check-run annotation.
  echo "::error title=keyring setup failed::${report//$'\n'/%0A}"
  exit 1
}

start_keyring
if ! wait_ready; then
  echo "keyring not ready; replacing the daemon once and trying again"
  start_keyring --replace
  wait_ready || fail
fi

npm run smoke
npm test
