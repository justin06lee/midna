#!/bin/sh
# agy (Google Antigravity's CLI) with a keyring of its own, for a host with no one at a screen.
#
# agy keeps its Google sign-in in the Secret Service's "login" collection (go-keyring). On a headless host the
# desktop's login keyring stays locked, so `agy login` can't save its token ("Cannot create an item in a locked
# collection"). This wrapper never touches that keyring: it runs a private D-Bus and gnome-keyring for agy alone,
# with their own folders and a password kept in a file beside them, unlocks it, and runs the real agy against it.
# The keyring is started on first use after a boot, so it survives reboots with nobody there.
#
# The password file guards the token exactly as well as the file's permissions do (0600, the midna user's), the
# same as Codex's ~/.codex/auth.json.
#
# Install, as the user midna runs as (docs/providers.md, "Gemini on a headless host"):
#   mkdir -p ~/.local/lib/agy && mv ~/.local/bin/agy ~/.local/lib/agy/agy
#   install -m 755 scripts/agy-keyring.sh ~/.local/bin/agy
#   agy login --no-browser        # once; the token lands in this keyring
#
# Environment: AGY_REAL (the real binary; ~/.local/lib/agy/agy), AGY_KEYRING_HOME (~/.local/share/agy-keyring).
set -eu
real=${AGY_REAL:-$HOME/.local/lib/agy/agy}
home=${AGY_KEYRING_HOME:-$HOME/.local/share/agy-keyring}
run=${XDG_RUNTIME_DIR:-/tmp/agy-keyring-$(id -u)}/agy-keyring
bus="$run/bus"
[ -x "$real" ] || { echo "agy-keyring: no agy at $real (set AGY_REAL)" >&2; exit 127; }
mkdir -p "$home/data" "$run"
chmod 700 "$home" "$run"

# The keyring's password: made once, kept beside it.
if [ ! -s "$home/password" ]; then
  (umask 077 && head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$home/password")
fi

# Ready means the unlocked "login" collection is there, not just that the bus answers.
alive() {
  DBUS_SESSION_BUS_ADDRESS="unix:path=$bus" dbus-send --session --print-reply --dest=org.freedesktop.secrets /org/freedesktop/secrets \
    org.freedesktop.DBus.Properties.Get string:org.freedesktop.Secret.Service string:Collections 2>/dev/null | grep -q '/collection/login"'
}

# One starter at a time: two agy calls at once must not start two keyrings.
exec 9>"$run/lock"
flock 9
if ! alive; then
  [ -f "$run/dbus.pid" ] && kill "$(cat "$run/dbus.pid")" 2>/dev/null || true
  rm -f "$bus"
  # A bus of agy's own, with no service activation: nothing but the keyring below may answer as the Secret Service.
  cat >"$run/bus.conf" <<CONF
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig><type>session</type><listen>unix:path=$bus</listen><auth>EXTERNAL</auth>
<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>
CONF
  pkill -u "$(id -u)" -f -- "--control-directory=$run\$" 2>/dev/null || true
  dbus-daemon --config-file="$run/bus.conf" --fork --print-pid >"$run/dbus.pid"
  # gnome-keyring creates the "login" keyring with this password the first time, and unlocks it after.
  DBUS_SESSION_BUS_ADDRESS="unix:path=$bus" XDG_DATA_HOME="$home/data" \
    gnome-keyring-daemon --unlock --components=secrets --daemonize --control-directory="$run" <"$home/password" >/dev/null
  i=0
  until alive; do
    i=$((i + 1))
    [ "$i" -lt 50 ] || { echo "agy-keyring: the keyring didn't start" >&2; exit 1; }
    sleep 0.1
  done
fi
flock -u 9
exec 9>&-

export DBUS_SESSION_BUS_ADDRESS="unix:path=$bus"
# agy's self-update would write over this wrapper; update by running the installer with --dir ~/.local/lib/agy.
export AGY_CLI_DISABLE_AUTO_UPDATE=true
exec "$real" "$@"
