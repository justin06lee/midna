# Screen Time: holding back the apps that eat the day

*Written 2026-11-18. Justin loses 1–2 h a day to scrolling and wants midna to steer that time to reading (Justice), study and work. It is on master. midna's side is tested and goes live with the host. The phone's Swift has **never been built for iOS or run**: there is no Xcode on charizard, so it was type-checked there instead (see "Not checked on a phone yet"). It stays out of every build unless the build sets `MIDNA_FOCUS=1`, which TestFlight can do only after Apple grants Family Controls. Justin decided on 2026-11-18 (below): midna holds the rules and the phone fetches them; coarse minutes go to midna for the morning and evening check-ins; shields go up any time, and a lift needs his stated reason.*

## What Apple's Screen Time API allows, on his own phone

FamilyControls, ManagedSettings and DeviceActivity, with **individual** authorization (iOS 16+):

- **Permission.** He allows it once with Face ID or the passcode, and he can take it back any time in Settings → Screen Time. Deleting the app also drops every shield. Only a parent's authorization over a child's phone can stop someone turning it off. This is a commitment device, not a lock.
- **Choosing the apps is only through Apple's picker** (`FamilyActivityPicker`): apps, whole categories, and websites. The app gets opaque tokens. Code never sees which app a token is, and a token means nothing off that phone, so **midna can't say "shield Instagram" by name**. Justin picks once on the phone; midna speaks of "the held apps". Two exceptions name things in code: websites (`webContent.blockedByFilter` with `WebDomain(domain:)`), and `application.blockedApplications` with a bundle id. The second hides an app instead of shielding it and is reported to work, but is untested here.
- **Shields** (`ManagedSettingsStore`) stay up with the app closed and across restarts. A shield-configuration extension sets its look: a title, a subtitle, and two buttons. **A shield's button can't open an app.** It can only close the app or stay on the shield. The usual way round, used here, is that the button leaves a notification, and tapping that opens the link.
- **Schedules** (`DeviceActivitySchedule`, at least 15 min each, about 20 per app) run in a monitor extension with the app closed. That covers daily windows and a lift running out.
- **Usage is the hard limit.** Exact minutes can only be shown in a `DeviceActivityReport`. That is a SwiftUI view drawn by a sandboxed extension, with no network and no way to write data out. Apple staff confirmed this is on purpose ([forum](https://developer.apple.com/forums/thread/818174), [forum](https://developer.apple.com/forums/thread/809823)). What can leave is **threshold events**: "the held apps passed 45 min today", fired in the monitor extension, which can write to the app group. Usage is therefore known in steps (15 min here), and so is how often a shield was met. Whether the monitor extension may make network calls itself is unconfirmed, so plan on the app forwarding the numbers.
- **Apple has no channel to change Screen Time from a server.** The phone applies every change itself, through one of three routes: a background push wakes the app (best effort; iOS throttles it and skips an app he swiped away), the app pulls when it opens, or a button in the chat.

## The Family Controls entitlement

- **Development** comes with the paid team. A build signed for development and installed from Xcode works on his phone today, without asking Apple. It replaces the TestFlight app (same bundle id), and its profile lasts a year.
- **Distribution** (TestFlight and the App Store) needs Apple's approval. It is requested at <https://developer.apple.com/contact/request/family-controls-distribution> by the team's **Account Holder** (team 65UN46K6FA, "Huiyun Lee"; only that person can submit). According to Apple's developer support in 2026, approval covers the whole team, so the extensions need no requests of their own ([forum](https://developer.apple.com/forums/thread/824198)). Developers report anything from a day to several weeks. If an extension stays "Submitted", file a code-level support request with the Team ID.
- **What to submit:** see "The request, step by step" below.
- **After approval** (midna's job):
  1. Developer site → Identifiers: on `sh.midna.mobile`, turn on **Family Controls** and **App Groups** (`group.sh.midna.mobile`). Register `sh.midna.mobile.focus-monitor`, `.focus-shield` and `.focus-shield-action` with the same two.
  2. Developer site → Profiles: make the App Store profile "midna App Store" again (it must now carry Family Controls and the app group), and one for each extension, named exactly `midna focus-monitor App Store`, `midna focus-shield App Store` and `midna focus-shield-action App Store`, all for the "Apple Distribution: Huiyun Lee" certificate. Download each and double-click it on the Air.
  3. On the Air: raise `expo.ios.buildNumber`, then `MIDNA_FOCUS=1 make testflight`. The script checks the app's profile for the two entitlements before the long archive, and signs each extension with its profile.
  4. Fix what the first build finds, and go through "Not checked on a phone yet".

### The request, step by step (Justin, the Account Holder)

Only the Account Holder of team 65UN46K6FA can send it. That is Justin: App Store Connect lists `justin.huiyun.lee@icloud.com` as Account Holder; the team is named "Huiyun Lee" after his Apple account. It takes about five minutes.

1. On a computer, sign in at <https://developer.apple.com/account> with the Apple Account that holds the team (`justin.huiyun.lee@icloud.com`).
2. Open <https://developer.apple.com/contact/request/family-controls-distribution>. If it asks which team, choose **Huiyun Lee (65UN46K6FA)**.
3. Fill it in with these answers. The form's own wording may differ a little; the answers stay the same.
   - **App name:** midna
   - **Bundle ID:** `sh.midna.mobile`. If it asks for the app's extensions too: `sh.midna.mobile.focus-monitor`, `sh.midna.mobile.focus-shield`, `sh.midna.mobile.focus-shield-action`.
   - **App Store Connect Apple ID of the app** (if asked): 6827804165
   - **Is this a parental-control app / who is managed:** No. Individual: the user limits their own iPhone (`AuthorizationCenter.requestAuthorization(for: .individual)`).
   - **How is it distributed:** TestFlight, internal testing only, to one user.
   - **Describe how your app uses Family Controls** (paste):

     > midna is a personal assistant that one person runs for themselves. With that user's own Screen Time authorization (individual, not parental), the app lets the user choose, in FamilyActivityPicker, the apps and websites they want to spend less time in. It then shields them on demand or in daily windows the user sets, using ManagedSettings and DeviceActivity. The shield offers what the user would rather do instead (a book, a study block). The user can lift the shield for a few minutes by stating a reason. A DeviceActivityMonitor extension records only coarse daily totals for the chosen apps (threshold events in 15-minute steps) and how often a shield was shown. The app sends those totals to the user's own assistant server for their morning and evening reviews. The picked apps stay opaque tokens on the device, no data about anyone else is collected, and nothing is sold, shared or used for ads.

   - **Contact:** the Account Holder's email.
4. Submit. Apple answers by email to the Account Holder, usually within a few days (sometimes weeks). Forward the answer to Justin.
5. If nothing comes within a week, reply to Apple's confirmation email, or file a code-level support request quoting the Team ID.

## The development build: Screen Time before Apple answers

Development use of Family Controls needs no approval, so a development-signed build has Screen Time today. It installs from a link on his phone over Tailscale; no cable or Xcode is needed on his side. It runs only on iPhones registered with the team (his iPhone 15, "snau", is) and only with Developer Mode on. It replaces the TestFlight app (same bundle id; the pairing and chats stay) until he installs from TestFlight again. Replies still reach him: the daemon falls back to Apple's development push server for a development build's token (`push.ts`).

**Once, on the developer site (Justin, signed in; about 10 minutes).** The App Store Connect API can register the extensions' ids and turn on App Groups (done 2026-12-13), but it has no Family Controls and can't make an app group. Xcode's automatic signing can't do it with an API key either ("Authentication failed"). At <https://developer.apple.com/account/resources/identifiers/list>:

1. **The app group.** Press **+** next to Identifiers → **App Groups** → Continue. Description `midna`, identifier `group.sh.midna.mobile` → Continue → Register.
2. **Each of the four App IDs.** Switch the list's filter (top right) back to **App IDs**, then open each one in turn:
   - `sh.midna.mobile` (listed as "XC sh midna mobile")
   - `sh.midna.mobile.focus-monitor` ("midna focus-monitor")
   - `sh.midna.mobile.focus-shield` ("midna focus-shield")
   - `sh.midna.mobile.focus-shield-action` ("midna focus-shield-action")

   In each, on the Capabilities list:
   - tick **Family Controls (Development)**;
   - **App Groups** is already ticked: press its **Configure** (or **Edit**), tick `group.sh.midna.mobile`, Continue;
   - press **Save** (top right), then **Confirm**.

   On `sh.midna.mobile`, Apple warns that its profiles become invalid: that is expected. The next `make testflight` remakes the App Store one.

**Then midna's side (charizard):** `ASC_KEY_ID=… ASC_ISSUER_ID=… clients/mobile/scripts/devbuild.sh`. It makes and checks the four development profiles (`scripts/devprofiles.ts`; it names any identifier still missing a capability), prebuilds with `MIDNA_FOCUS=1`, signs each target with its profile, exports the .ipa and serves the install page at `https://justins-mac-mini-1.tailddc9d9.ts.net:8445/` (tailnet only; `tailscale serve --https=8445 off` stops it).

**On his iPhone.** iOS shows the Developer Mode switch only once a development-signed app is on the phone, so install first:

1. With Tailscale on, open the install page in **Safari** and press **Install**, then **Install** again. The app updates in place on the home screen.
2. Open it. iOS says **Developer Mode Required**: press OK.
3. **Settings → Privacy & Security** → scroll to the bottom, under Security → **Developer Mode** → turn it on → **Restart**.
4. After the restart, unlock: iOS asks **Turn On Developer Mode?** → **Turn On**, then the passcode.
5. Open midna → **Settings → Screen Time** → **Allow Screen Time** (Face ID or the passcode) → **Held back: Choose apps** → pick the apps in Apple's picker → **Hold them now**, or set times under **Every day**.

To go back to the TestFlight build at any time: open TestFlight and install midna from there. Developer Mode can be turned off again in the same place once the TestFlight build has Screen Time.

## Until Apple approves: Instagram opens → Justice opens (Shortcuts)

This needs no app change and works today. Set it up once on the iPhone:

1. Open **Shortcuts** → the **Automation** tab → **+** (or **New Automation**).
2. Choose **App**. Tap **Choose** and tick **Instagram**, **YouTube**, **X** and **TikTok** (any app that eats the day) → **Done**.
3. Leave **Is Opened** ticked and **Is Closed** unticked. Choose **Run Immediately**, and turn **Notify When Run** off → **Next**.
4. Tap **New Blank Automation** (or **Add Action**). Search **Open App**, add it, tap **App**, and choose where Justice is: **Books** (Apple Books opens on the book last read), or **Kindle**.
   - For a paper copy, use **Show Notification** instead, with the text "Justice instead? 20 pages."
5. Optional, to keep the habit honest: add **Show Notification** above it with the text "Not now. Justice first."
6. Tap **Done**.

Each time one of those apps opens, the book opens over it at once. When he really needs the app, he goes back to it: the automation runs only on opening, so returning from the app switcher doesn't trigger it again. Or he turns the automation off in Shortcuts for a while. To limit it to certain hours, put the action inside **If** → **Current Date** → **is between** (for example 21:00 and 23:59).

## Other options without the entitlement

- **More Shortcuts automations** (Shortcuts → Automation → App → "Is Opened", Run Immediately, with "Notify When Run" off), one per app:
  - **Open the better thing:** "Open App" Books, or a link to Justice. This works today and needs no midna change.
  - **Tell midna:** "Get Contents of URL", POST to `/v1/inbound` with a device token, `{"source":"phone","title":"Opened Instagram","data":{"kind":"app.opened","app":"Instagram"}}`. midna then hears **named** app opens from a TestFlight build, with no Apple approval. Each event wakes midna (one turn per 2-minute window), so it needs a log-only path first: decision 1.
  - An automation runs after the app has opened. It can't block anything.
- **Focus** (a "Study" or "Reading" Focus, on a schedule or set by a Shortcut) silences apps' notifications and can hide home-screen pages. It doesn't block apps. A Focus filter (`SetFocusFilterIntent`) would let the app tell midna which Focus is on. Not built.
- **Screen Time's own app limits** (Settings, with a passcode someone else keeps) are the bluntest option, with no midna in the loop.

## What's built

**midna's side** (tested: `packages/daemon/test/push.test.ts`, "Screen Time"):
- `packages/protocol/src/focus.ts` defines the rules (`FocusRules`: a hold, optionally until a time, daily windows, the offer, the latest lift), a lift (`FocusLiftAsk`: minutes and a reason, optionally ending the hold) and the phone's report (`FocusReport`: two weeks of minutes and shields met, and how Screen Time stands).
- Storage is `packages/core/src/focus.ts`, with migration 19: `focus_days`, plus `focus_lifts` with every reason. The rules live in settings.
- Routes in `packages/daemon/src/server.ts`:
  - `GET /v1/focus` and `PATCH /v1/focus/rules` are for his own devices. Letting go of a hold there is refused (409): that is a lift.
  - `POST /v1/focus/lift` is the phone only.
  - `POST /v1/focus/report` takes the phone's own token, or its location-only token while locked.
- Every change goes to the phone in a silent push that carries the rules (`midna: "focus"`, `focusPayload` in `push.ts`), and asks the phone for its numbers.
- midna's tools (`packages/agent/src/tools.ts`):
  - `screen_time`: days, lifts and rules. With `fresh`, it asks the phone and waits 20 s.
  - `screen_time_rules`: puts the shield up (now, until a time, or in windows) and sets the offer. No reason is needed.
  - `screen_time_lift`: needs minutes and Justin's reason in his own words.
- The morning brief and evening review call `screen_time`. A phone that never reported is never asked.

**The phone** (Swift type-checked, never built):
- `modules/midna-focus/ios/`: `MidnaFocusModule.swift` is the app's side. `Focus.swift` is the shared state in the app group `group.sh.midna.mobile`; each extension compiles its own copy (`scripts/focus-copies.sh` makes them, and a test fails while one differs). It applies midna's rules: a hold that ends by itself (a DeviceActivity interval), windows, the offer, and each lift once, by its id. It keeps two weeks of minutes and shields met for the report.
- `targets/` (through `@bacons/apple-targets`):
  - `focus-monitor` opens and closes windows, ends holds and lifts, and records minutes.
  - `focus-shield` draws the shield: "Instagram can wait · Justice is waiting. 45 min in these today", with **Open Justice** and **Ask midna** buttons.
  - `focus-shield-action` leaves a notification for each button.
- `src/focus.ts` syncs on launch and on each return: it fetches the rules, applies them and reports. A background task does the same on midna's silent push, and reports with the location-only token.
- Settings → Screen Time (`src/screens/Focus.tsx`): choosing the apps stays on the phone. A hold, a window or the offer goes to midna first and is applied as midna answers. A lift or "Let go of the hold" needs a reason, and midna keeps it.
- `app.config.js` adds the entitlements, the app group and the targets only with `MIDNA_FOCUS=1`. Without it, `scripts/testflight.sh` leaves the module out of the build altogether, and the app shows nothing of Screen Time.

## Not checked on a phone yet

- **What was checked, on a Mac without Xcode:** every Swift file type-checks, in Swift 5 and Swift 6 modes, against Apple's own FamilyControls, ManagedSettings, ManagedSettingsUI and DeviceActivity interfaces from the macOS 26.5 SDK (the Mac Catalyst copies, with their "unavailable on Catalyst" marks worked around) and against stand-ins for Expo's function builders. `MIDNA_FOCUS=1 expo prebuild` generates the project with the entitlements and the three extension targets.
- **What the first build must show:**
  1. It builds and signs, with the four profiles.
  2. Settings → Screen Time appears; allowing it and picking apps works.
  3. A hold from midna (`screen_time_rules`, held) puts the shield up within seconds, with the app open and with it closed.
  4. The shield shows the offer; **Open …** and **Ask midna** each leave a notification that opens the right thing.
  5. A lift with a reason lowers the shield and it comes back after the minutes; a daily window raises and lowers it by itself.
  6. After a quarter hour in a held app, `screen_time` shows 15 minutes for today.
- **A dev build needs no approval.** Family Controls (Development) comes with the team, so `MIDNA_FOCUS=1 bunx expo run:ios --device` from the Air puts it on his phone today, replacing the TestFlight app until the next TestFlight build is installed. Justin chose to wait for TestFlight; this is the way to try it sooner.

## Decided (Justin, 2026-11-18)

1. **Usage:** coarse minutes go to midna, for the morning and evening check-ins.
2. **Control:** midna holds the rules and the phone fetches them. Shields go up any time; a lift needs his stated reason.
3. **Getting it onto the phone:** build 8 shipped the notification fix without Screen Time. Huiyun Lee asks Apple for Family Controls (above). Until then, the Shortcuts automation.
4. **Notifications:** replies to what was said on the Mac don't ring the phone for now.
