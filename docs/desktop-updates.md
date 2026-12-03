# The Mac app updates itself

From 0.13.15 the Mac app keeps itself on the latest release. Installing it once on a Mac is the last install by hand.

## What it does

As it opens (twenty seconds in) and every six hours after, the app reads the latest release's manifest:

```
https://github.com/justin06lee/midna/releases/latest/download/latest.json
{ "version": "0.13.15", "sha256": "<of midna.app.zip>", "size": 194000000, "published": "…" }
```

When that version is newer than the one running, it:

1. downloads `midna.app.zip` from that release (the address is built from the version: a manifest can't point the app anywhere else), over HTTPS only;
2. checks the download against the manifest's SHA-256;
3. unpacks it beside the app (`.midna-update/`, so the swap is a rename on the same disk);
4. checks the unpacked app: it is `sh.midna.desktop`, signed with midna's Developer ID (team 65UN46K6FA) **and notarized**, every nested binary included, and it is the version the manifest named;
5. waits for a quiet moment, checks it once more, keeps the running app as `.midna.app.old`, puts the new one in its place and starts it, hidden if the window was hidden.

Anything that fails a check is deleted and this version keeps running; Settings says what failed. A release that failed isn't fetched again until the app restarts. An unsigned app, one signed by anyone else, a Developer ID build Apple hasn't notarized, a tampered bundle and an older version are all refused at step 4 (`codesign --verify --deep --strict -R '<requirement> and notarized'`).

**A quiet moment** is all of: no command of midna's running on this Mac, none in the last two minutes, nothing waiting for a yes here, no machine being set up from this app, and the window either out of sight or the Mac left alone for three minutes. So midna is never cut off mid-task, and nothing moves under your hands. While a version waits, the window shows "midna 0.13.16 is ready" with **Restart Now**.

**If the new version doesn't come up:** the first thing a version does when its window loads is say so. One that starts twice without getting that far is replaced by the kept `.midna.app.old` on its third start, and that version is not tried again (a later release is).

**Permissions** (Accessibility, Screen Recording, Automation, Full Disk Access) are filed by macOS under the app's signature, which is the same on every release. An update keeps them. For that reason only a Developer ID build updates itself: a local build (`make app` on a Mac without the certificate, signed "midna dev" or ad hoc) says so in Settings and stays as it is, since swapping in a release would make it a different app to macOS.

**Settings → This computer** shows the version, where the update stands, **Check Now**, and the switch **Update automatically** (on unless turned off; `MIDNA_NO_AUTO_UPDATE=1` in the app's environment also turns it off). With it off, Check Now still fetches and checks a release, and Restart Now installs it.

It doesn't update itself where it can't: run from a disk image or a quarantined download (macOS runs those from a read-only copy; move it to Applications), or installed where the account can't write. Linux builds don't update themselves.

## Releasing

A release is the normal cut plus one step. On the Mac with the Developer ID certificate and the `midna-notary` profile:

```sh
# bump the six version files, commit "chore(release): X.Y.Z", git tag -a vX.Y.Z, push master and the tag
make release-app        # builds the universal app, signs, notarizes, staples, then publishes it
```

`make release-app` is `clients/desktop/scripts/release.ts --build`. It refuses to publish unless the tag is on the commit checked out and on GitHub, the tree is clean, the app is that version with both architectures, and it passes the same signature-and-notarization check the apps apply. It zips the app with `ditto`, unpacks the zip and checks it again, writes `latest.json`, and creates the GitHub release `vX.Y.Z` with both files. `--dry-run` does everything but publish. A version already released is never replaced. Installed apps pick the release up within six hours.

Nothing is needed beyond what a release already took: no extra key. What an app trusts is Apple's signature and notarization of midna's Developer ID, not the place the file came from.

## Installing by hand

The first time on a Mac, or over an app older than 0.13.15:

```sh
curl -fsSL https://raw.githubusercontent.com/justin06lee/midna/master/clients/desktop/scripts/install-release.sh | sh
```

It makes the same checks, puts the app where `midna.app` already is (`~/Applications` or `/Applications`), and starts a running midna again on the new version. It refuses to replace a locally built app unless `MIDNA_SWITCH_SIGNER=1`, because that resets its permissions.

## Code

- `clients/desktop/src-tauri/src/update.rs`: all of it, with its tests (versions, the manifest, the quiet moment, the put-back).
- `clients/desktop/src/useUpdate.ts`, `src/update.ts`, the rows in `src/screens/Settings.tsx`, the banner in `src/screens/Main.tsx`.
- `clients/desktop/scripts/release.ts`, `scripts/install-release.sh`. `test/update.test.ts` holds the app and the release script to the same requirement.
