#!/bin/sh
# Put the latest released midna.app on this Mac, by hand: the first install, or
# a Mac whose app is too old to update itself (before 0.13.15).
#
#   curl -fsSL https://raw.githubusercontent.com/justin06lee/midna/master/clients/desktop/scripts/install-release.sh | sh
#
# It makes the checks the app makes of an update (src-tauri/src/update.rs):
# the download matches the release's SHA-256, and the app in it is midna,
# signed with midna's Developer ID and notarized. It goes where midna.app
# already is (~/Applications or /Applications; ~/Applications when it is
# nowhere), and a running midna is started again on the new version. Signed
# the same way as the app it replaces, it keeps the permissions macOS has
# granted it. MIDNA_VERSION=0.13.15 installs that release instead of the latest.
set -eu

RELEASES="https://github.com/justin06lee/midna/releases"
SIGNED_BY_MIDNA='identifier "sh.midna.desktop" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "65UN46K6FA"'

say() { printf '%s\n' "$*"; }
die() { printf '\nnot installed: %s\n' "$*" >&2; exit 1; }
[ "$(uname -s)" = Darwin ] || die "this installs the Mac app"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

say "[1/5] asking which release is the latest"
curl -fsSL "$RELEASES/latest/download/latest.json" -o "$tmp/latest.json" || die "couldn't reach midna's releases"
latest=$(/usr/bin/plutil -extract version raw -o - "$tmp/latest.json") || die "the release's manifest isn't readable"
version=${MIDNA_VERSION:-$latest}
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "\"$version\" isn't a version"
if [ "$version" != "$latest" ]; then
  curl -fsSL "$RELEASES/download/v$version/latest.json" -o "$tmp/latest.json" || die "there is no release $version"
fi
sum=$(/usr/bin/plutil -extract sha256 raw -o - "$tmp/latest.json") || die "the release's manifest has no checksum"

say "[2/5] downloading midna $version"
curl -fL --progress-bar "$RELEASES/download/v$version/midna.app.zip" -o "$tmp/midna.app.zip" || die "the download failed"
got=$(/usr/bin/shasum -a 256 "$tmp/midna.app.zip" | cut -d' ' -f1)
[ "$got" = "$sum" ] || die "the download doesn't match the release's checksum"

say "[3/5] checking it is midna's: Developer ID, notarized"
/usr/bin/ditto -x -k "$tmp/midna.app.zip" "$tmp/app" || die "the download doesn't unpack"
new="$tmp/app/midna.app"
[ -d "$new" ] && [ ! -L "$new" ] || die "the download holds no midna.app"
/usr/bin/codesign --verify --deep --strict -R="$SIGNED_BY_MIDNA and notarized" "$new" 2>/dev/null || die "the downloaded app isn't signed and notarized as midna's"
[ "$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$new/Contents/Info.plist")" = "$version" ] || die "the downloaded app isn't version $version"

if [ -d "$HOME/Applications/midna.app" ]; then dest="$HOME/Applications/midna.app"
elif [ -d /Applications/midna.app ]; then dest=/Applications/midna.app
else dest="$HOME/Applications/midna.app"; fi
dir=$(dirname "$dest")
mkdir -p "$dir"
[ -w "$dir" ] || die "can't write to $dir"

if [ -d "$dest" ]; then
  was=$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$dest/Contents/Info.plist" 2>/dev/null || echo "an unknown version")
  # An app signed some other way (a local build) is a different app to macOS: replacing it resets what it was granted.
  if ! /usr/bin/codesign --verify -R="$SIGNED_BY_MIDNA" "$dest" 2>/dev/null && [ "${MIDNA_SWITCH_SIGNER:-}" != 1 ]; then
    die "$dest isn't signed with midna's Developer ID (a local build?). Replacing it resets the permissions macOS granted it; to do that anyway: MIDNA_SWITCH_SIGNER=1"
  fi
else
  was=""
fi

say "[4/5] putting it in $dest${was:+ (in place of $was)}"
running=$(pgrep -f "$dest/Contents/MacOS/midna-desktop" || true)
stage="$dir/.midna.app.new"
old="$dir/.midna.app.old"
rm -rf "$stage" "$old"
/usr/bin/ditto "$new" "$stage" || die "couldn't copy the app into $dir"
if [ -d "$dest" ]; then mv "$dest" "$old"; fi
if ! mv "$stage" "$dest"; then
  [ -d "$old" ] && mv "$old" "$dest"
  die "couldn't put the app in place; the one before it is back"
fi
rm -rf "$old"

if [ -n "$running" ]; then
  say "[5/5] starting midna again on $version, in a few seconds"
  # Apart from this script, in a session of its own, and a moment later: the script may be running from the
  # very app it restarts (midna's shell on this Mac), which must hand back what it printed first, and whose
  # commands die with their process group.
  restart='sleep 3; for pid in $MIDNA_PIDS; do kill "$pid" 2>/dev/null; done; n=0; while pgrep -f "$MIDNA_APP/Contents/MacOS/midna-desktop" >/dev/null && [ $n -lt 40 ]; do sleep 0.5; n=$((n+1)); done; exec /usr/bin/open -g "$MIDNA_APP" --args --hidden'
  if [ -x /usr/bin/perl ]; then
    MIDNA_PIDS="$running" MIDNA_APP="$dest" /usr/bin/perl -MPOSIX -e 'exit 0 if fork; POSIX::setsid(); exec @ARGV' /bin/sh -c "$restart" </dev/null >/dev/null 2>&1
  else
    (trap '' HUP TERM; MIDNA_PIDS="$running" MIDNA_APP="$dest" /bin/sh -c "$restart") </dev/null >/dev/null 2>&1 &
  fi
else
  say "[5/5] midna wasn't running: open it from $dest"
fi
say "installed midna $version"
