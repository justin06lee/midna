#!/bin/sh
# A development-signed build of the iPhone app, with Screen Time, installed from a link on the phone: the way to
# Screen Time before Apple grants Family Controls (Distribution), which TestFlight needs (docs/screen-time.md).
# Development use of Family Controls comes with the paid team. The build runs only on phones registered with the
# team (Justin's iPhone 15 is) and only with Developer Mode on. It replaces the TestFlight app until he installs
# from TestFlight again; the app's data stays.
#
#   scripts/devbuild.sh               prebuild, archive, export the .ipa, and serve the install page on the tailnet
#   ARCHIVE=0 scripts/devbuild.sh     export and serve the archive already in build/dev
#   SERVE=0 scripts/devbuild.sh       build only
#
# Signing is manual, each target with its development profile ("midna Development", "midna focus-monitor
# Development", …), made and checked by scripts/devprofiles.ts through the App Store Connect API for this Mac's
# Apple Development identity and the registered phones. Xcode's automatic signing can't be used: with an API key
# it can't turn on Family Controls ("Authentication failed"), and the API has no Family Controls either, so that
# and the app group are set once on the developer site (docs/screen-time.md, "The development build"). The install page is https://<this Mac's tailnet name>:$PORT/ (tailnet only):
# iOS installs an app from a link only over HTTPS with a real certificate, which Tailscale's serve gives.
set -eu
cd "$(dirname "$0")/.."

: "${DEVELOPER_DIR:=/Applications/Xcode.app/Contents/Developer}"
: "${TEAM_ID:=65UN46K6FA}"
: "${ASC_KEY_ID:?the App Store Connect API key id, e.g. ASC_KEY_ID=ABC123DEFG}"
: "${ASC_ISSUER_ID:?the App Store Connect API issuer id}"
: "${ASC_KEY_PATH:=$HOME/.appstoreconnect/private_keys/AuthKey_$ASC_KEY_ID.p8}"
: "${MIDNA_FOCUS:=1}"
: "${SERVE:=1}"
: "${PORT:=8445}"
export DEVELOPER_DIR MIDNA_FOCUS ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_PATH
# CocoaPods (pod, and the xcodeproj gem the signing step uses) from Homebrew's Ruby.
export PATH="/opt/homebrew/lib/ruby/gems/4.0.0/bin:/opt/homebrew/opt/ruby/bin:$PATH"
export LANG="${LANG:-en_US.UTF-8}" LC_ALL="${LC_ALL:-en_US.UTF-8}"
[ -f "$ASC_KEY_PATH" ] || { echo "no API key at $ASC_KEY_PATH" >&2; exit 1; }

out=build/dev
run() {
  log=$1
  shift
  if ! "$@" >"$log" 2>&1; then
    grep -E "error:|warning: .*[Pp]rovision" "$log" | sort -u | head -20 >&2
    tail -n 25 "$log" >&2
    echo "failed: see $log" >&2
    exit 1
  fi
}

version=$(bun -e 'console.log(require("./app.json").expo.version)')
build=$(bun -e 'console.log(require("./app.json").expo.ios.buildNumber)')
mkdir -p "$out"
if [ "${ARCHIVE:-1}" = 0 ]; then
  [ -d "$out/midna.xcarchive" ] || { echo "ARCHIVE=0: no archive in $out" >&2; exit 1; }
  echo "[1/3] using the archive already in $out"
else
  [ "$MIDNA_FOCUS" = 1 ] || mv modules/midna-focus/expo-module.config.json modules/midna-focus/expo-module.config.json.off
  trap '[ -f modules/midna-focus/expo-module.config.json.off ] && mv modules/midna-focus/expo-module.config.json.off modules/midna-focus/expo-module.config.json; true' EXIT
  echo "[1/3] development profiles"
  bun scripts/devprofiles.ts
  echo "[1/3] prebuild$([ "$MIDNA_FOCUS" = 1 ] && echo ", with Screen Time")"
  CI=1 bunx expo prebuild -p ios --clean >"$out/prebuild.log" 2>&1 || { tail -n 30 "$out/prebuild.log" >&2; exit 1; }
  # Each target signs manually with its own profile (CocoaPods brings the xcodeproj gem).
  ruby -rxcodeproj -e '
    project = Xcodeproj::Project.open("ios/midna.xcodeproj")
    project.targets.each do |t|
      profile = t.name == "midna" ? "midna Development" : "midna #{t.name} Development"
      t.build_configurations.each do |c|
        c.build_settings.merge!("CODE_SIGN_STYLE" => "Manual", "CODE_SIGN_IDENTITY" => "Apple Development", "DEVELOPMENT_TEAM" => ENV["TEAM_ID"], "PROVISIONING_PROFILE_SPECIFIER" => profile)
      end
    end
    project.save'
  export TEAM_ID
  rm -rf "$out/midna.xcarchive" "$out/export"
  echo "[1/3] archiving $version ($build), development signing for team $TEAM_ID (several minutes; log $out/archive.log)"
  run "$out/archive.log" xcodebuild -workspace ios/midna.xcworkspace -scheme midna -configuration Release \
    -destination generic/platform=iOS -derivedDataPath build/DerivedData \
    -archivePath "$out/midna.xcarchive" archive
fi

echo "[2/3] exporting the .ipa"
rm -rf "$out/export"
cat > "$out/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>debugging</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Development</string>
  <key>provisioningProfiles</key>
  <dict>
    <key>sh.midna.mobile</key><string>midna Development</string>
    <key>sh.midna.mobile.focus-monitor</key><string>midna focus-monitor Development</string>
    <key>sh.midna.mobile.focus-shield</key><string>midna focus-shield Development</string>
    <key>sh.midna.mobile.focus-shield-action</key><string>midna focus-shield-action Development</string>
  </dict>
  <key>compileBitcode</key><false/>
  <key>thinning</key><string>&lt;none&gt;</string>
</dict>
</plist>
PLIST
run "$out/export.log" xcodebuild -exportArchive -archivePath "$out/midna.xcarchive" -exportPath "$out/export" \
  -exportOptionsPlist "$out/ExportOptions.plist"
ipa=$(ls "$out"/export/*.ipa | head -1)
echo "[2/3] $ipa"

[ "$SERVE" = 1 ] || exit 0
host=$(tailscale status --json 2>/dev/null | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).Self.DNSName.replace(/\.$/, ""))')
base="https://$host:$PORT"
site="$out/site"
rm -rf "$site"
mkdir -p "$site"
cp "$ipa" "$site/midna.ipa"
cat > "$site/manifest.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array><dict><key>kind</key><string>software-package</string><key>url</key><string>$base/midna.ipa</string></dict></array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key><string>sh.midna.mobile</string>
        <key>bundle-version</key><string>$version</string>
        <key>kind</key><string>software</string>
        <key>title</key><string>midna $version ($build), with Screen Time</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
PLIST
manifest=$(printf '%s' "$base/manifest.plist" | sed 's/:/%3A/g; s#/#%2F#g')
cat > "$site/index.html" <<HTML
<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>midna with Screen Time</title>
<body style="font:17px -apple-system,system-ui;background:#f4f0e8;color:#1f1d1a;padding:32px 24px;max-width:520px;margin:auto">
<h1 style="font-weight:600">midna $version ($build)</h1>
<p>With Screen Time. It replaces the TestFlight app; your pairing and chats stay.</p>
<p><a style="display:inline-block;background:#1f1d1a;color:#f4f0e8;padding:14px 22px;border-radius:14px;text-decoration:none" href="itms-services://?action=download-manifest&amp;url=$manifest">Install</a></p>
<p style="color:#6b665e">Needs Developer Mode: Settings → Privacy &amp; Security → Developer Mode.</p>
HTML
tailscale serve --bg --https="$PORT" "$PWD/$site" >/dev/null
echo "[3/3] install page: $base/  (tailnet only; stop it with: tailscale serve --https=$PORT off)"
