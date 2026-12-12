# Location

midna knows where Justin is, from his iPhone, so it can help with what's around him and notice when he gets home or leaves work.

## What the phone sends, and when

Precise logging (Justin's call, 2026-11-16, replacing "significant changes only").

- **Precise fixes, with Always** (source `precise`): standard updates, `kCLLocationAccuracyBest`, a fix every 30 m of movement (`distanceFilter`), in the background too (`allowsBackgroundLocationUpdates`, `UIBackgroundModes: location`, no blue indicator with Always). `pausesLocationUpdatesAutomatically` lets iOS turn the GPS off once the phone sits still; on a pause the phone sends what waits and watches a 100 m region around where it stopped, and leaving it starts the updates again. On the phone, precise fixes are sent together at most once a minute (`sendNow` in `locationQueue.ts`); everything else goes at once.
- **Significant changes, always** (source `significant`): the safety net. When iOS ends the app, significant changes (about 500 m) relaunch it in the background; expo-task-manager restores the task, which starts the precise updates again.
  - Both live in `clients/mobile/modules/midna-location`, one task consumer (`MidnaSignificantChangesConsumer`, a name kept because expo-task-manager saves it with the task) with a manager each. With only "while using", the precise updates don't run.
- **The app opening** (source `app`): each launch and each return to the foreground takes one fix and sends it.
- **midna asking** (source `requested`): a silent push (`content-available`, `apns-push-type: background`, priority 5, expires in a minute, `{ midna: "locate" }`). `MidnaLocationAppDelegateSubscriber` takes one `requestLocation()` fix with a separate manager, hands it to the task, and tells iOS it's done once the JavaScript has sent it (at most 25 s). iOS may hold back background pushes in Low Power Mode or after the app was swiped away; then midna gets no answer and says so. Needs the phone registered for push (notifications allowed).
  - Geofences are expo-location's (`startGeofencingAsync`), one per saved place. iOS reports every region's state each time they're registered and sometimes reports a crossing twice. The phone keeps the last state of each place and sends only a change from it; the first state heard for a place is just noted (`locationQueue.ts`).
  - "Save here" on a place asks iOS for one fix, because Justin tapped it. That fix goes to midna too, as source `app`.
- **Where it goes:** straight to midna's host over the connection the chat uses, `POST /v1/location`, and nowhere else. No third-party service. Each fix waits in SQLite on the phone (`midna.location.queue`, up to 5,000) until midna has it, so nothing is lost offline. The same fix sent twice is kept once.
- **Permission:** "Always", and Precise Location on. iOS asks twice: while using the app first, then Always. Settings → Location explains this before iOS asks. With only "while using", significant changes run only while the app is open, there are no precise fixes, places aren't watched, and Settings says so and offers iPhone Settings. With Precise Location off, it says that too.
- **Battery:** the GPS runs only while the phone moves; sitting still, iOS pauses it. A day with an hour or two of travel costs a few percent; a long drive, more.

## The token used while the phone is locked

The pairing's token is readable only while the phone is unlocked (docs/mobile.md), and most fixes arrive while it's locked. So the phone asks for a second token, `POST /v1/location/token`, that can only report where the phone is (`POST /v1/location`) and read and report its alarms (`GET /v1/alarms`, `POST /v1/alarms/report`, docs/alarms.md). Every other route answers it 403. The phone keeps it in the Keychain readable after first unlock (`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`), never synced off the phone.

- On the host it's a device of kind `location`, named "<phone> · location", whose `parent_id` is the phone's pairing.
- Its fixes are kept under the phone's own pairing.
- Minting a new one retires the last.
- Unpairing the phone, or pairing again with `replaces`, retires it with the pairing.
- Turning location off in the app deletes it from the phone; the alarms make another the next time the app is opened.

## What midna keeps

Migration 14 (sources `precise` and `requested`: migration 16): `location_points` (every fix, forever: when the phone took it, where, accuracy, altitude, speed, why it was sent, the saved place it was in, when it arrived) and `places`. A deleted place is only hidden (`deleted_at`), so fixes taken there keep its name. Nothing deletes fixes.

## The track on the map

The fixes are kept exactly as the phone sent them. What the Map tab draws is cleaned on the server (`packages/core/src/track.ts`, `GET /v1/location/track?from=&to=`); `GET /v1/location/history` still returns the raw fixes.

1. **One fix per moment.** Fixes at the same instant (a geofence's arrive or leave beside the fix behind it) keep the most accurate.
2. **Poor fixes are left out:** accuracy worse than 50 m, or a fix that could only be reached faster than 45 m/s (about 160 km/h). The speed is measured from the last fix kept; when a fix is too fast from it but in step with the next one, the kept one was the wrong one and goes instead (a bad fix can claim to be accurate). A "significant change" fix can be off by more than a kilometre; on Dec 12 one drew a spike 800 m north of home and back.
3. **Spikes are left out.** A fix more than 30 m from both its neighbours, while they are close to each other within 10 minutes, is out and straight back.
4. **Stays become one point.** A watched place is a stay from the phone's arrive to its leave, five minutes or more, even with no fixes in between: indoors the phone sends almost nothing (Dec 8: two fixes in an hour and a half at the gym). Fixes during the visit within 100 m of the circle are part of it. Otherwise, five minutes or more inside a saved place's circle is the place: its centre, however the fixes wander inside it. Five minutes or more within 40 m of one spot elsewhere is that spot.
5. **Gaps are not drawn across.** Over 15 minutes without fixes, ending more than 100 m away, starts a new line.
6. **Jitter is smoothed.** A moving fix is averaged with two neighbours each side, the more accurate counting more, and points closer than 8 m to the last one are left out.

The answer has the lines (`segments`), the stays, the raw count, and how many fixes were left out and why. Against Dec 12's 220 fixes: 9 were left out (4 inaccurate, 3 spikes or jumps, 2 duplicates). Stays came out at home through the morning, the PC방 12:33–14:29, a five-minute stop at the gym at 14:39, and home from 14:46. The gym evenings of Dec 8, 9 and 11 come out as stays too: 17:54–19:20, 18:02–19:15 and 18:26–22:28. The drawn path is 1.5 km where the raw fixes zigzag 4.5 km. An app older than 0.13.24's falls back to drawing the raw fixes.

## Places

Two kinds (the map, 0.13.19):

- **Watched** places are where Justin goes often: home, the office, the gym, the masjid. The phone watches each as a geofence and says when he arrives or leaves. At most 19: iOS watches 20 regions for one app, and the phone keeps one for resuming the precise updates.
- **Bookmarks** (`watched` false) are pins: the PC bang midna found for him, a shop with an errand, a masjid in another city. No limit. The phone doesn't watch them, but midna judges "at" against them too, and the map shows them.

Every place has a radius: how near counts as being there. Keep it to the building, so the place next door isn't taken for it. A new place gets its category's (`CATEGORY_RADIUS`: PC bang and café 30 m, gym 50, home 60, park 250…), else 150. Bookmarks go down to 15 m. The phone's geofence for a watched place is never under 100 m (`fence()`): iOS is unreliable below that. So a 30 m PC bang can be watched; it's fenced at 100 m and "at" means 30 m.

Where places overlap, the smallest one around the fix is the one he's in. That's the fix for "at Gym" while he sat in the PC bang 450 m from home in 관평동: the gym's circle covered the PC bang, and nothing smaller did. Bookmark the PC bang (30 m), or shrink the gym to its building, and the fix lands right. An arrival is marked with the place its fix is in, else the place whose geofence it crossed.

A place also carries: `category`, `notes` (for midna's, why it saved it), `added_by` (`user` or `midna`), `hours` as written, `address`, `ext_ref` (where a search found it, `kakao:<id>`), and `remind`, an errand to mention when he's near it.

- The app suggests home, the office, the gym and the masjid, saved where the phone is when Justin taps "Save here".
- A name is one place, in any case: saving "home" again moves Home.
- The phone learns of a change midna made the next time it reports (every report's answer carries the watched places) or the app is opened.

## Looking up what's around

`places_nearby` asks Kakao's Local API (keyword or category search; `x` is longitude, `y` latitude; radius up to 20 km; 15 a page). It runs only in Korea. The free quota is 100,000 calls a day per search kind, for the first app a developer account turns the Kakao Map API on in.

The key is a REST API key: developers.kakao.com → create an app → 플랫폼 키 → REST API 키, and 카카오맵 → 사용 설정 ON. Put it in config.json as `places.kakaoKey`, or set `MIDNA_KAKAO_KEY`, then restart. Without a key, the tool says how to get one.

Only the search words and the point go to Kakao, for that call. Nothing else about Justin does, and no analytics. Outside Korea there's nothing yet; Apple Maps Server API is the likely next step.

## Suggestions from where he is

midna suggests through one tool, `suggest`, which holds the rules in code:

- Kinds: `prayer`, `errand`, `leave_now`, `nearby`, `other`. Each can be muted in the app (Settings → Suggestions; `GET/PUT /v1/suggestions`).
- It refuses a muted kind, anything in quiet hours, and anything during a confirmed calendar block (except `leave_now`, which is about the next block).
- At most 3 a day, 2 h apart per kind, and 30 min apart overall (`SUGGESTION_LIMITS`).

Waking midna costs a model turn, so a plain check decides when to wake it. Each minute, the scheduler looks for an occasion (`Suggestions.candidates`):

- **errand**: his latest fix (under 2 h old) is within 300 m of a place with a `remind`, or within that place's radius if larger. Once per place per 3 days.
- **leave_now**: a confirmed block in the next 3 h whose location names a saved place more than 500 m from him. It's raised when it's nearly time to go: distance at 20 km/h, plus 10 min. Once per block and start time.

An occasion is skipped while its kind would be refused. Then midna gets a wakeup (`created_by` `location`), and it decides whether saying something helps. At most twice the daily limit of wakeups a day, 30 min apart. Every occasion and every suggestion is kept in `suggestions`.

Prayer times aren't computed yet. `prayer` is there for midna's own wakeups; it can find the nearest masjid with `places_nearby`.

## In every prompt

The state's Now section, which every turn's prompt ends with, has a line under the clock saying where Justin is, read from the latest fix midna keeps (no push to the phone): the place he's in and since when, else the nearest place and how far, and always how old the fix is. Past 6 hours it's called stale. There is no reverse geocoding, so a fix away from every saved place gets no area name; the nearest place named may be a bookmark. `location_now` has the rest (coordinates, map link, accuracy, `fresh`).

```
location: at Home since 14:02 · fix 6 min ago
location: not at a saved place, 1.2 km from Office · fix 2 min ago
location: just left Home · fix 1 min ago
location: stale, last fix 9 h ago (was at Home since 22:10)
location: no fix from the phone yet
```

Now is never diffed: the clock and the fix's age change every turn, so every prompt carries it whole, and a session carrying on gets only the other sections that changed.

## midna's tools

- `location_now`: the latest fix, the saved place it's in and since when (or the nearest place and how far), how old the fix is, and a maps link. An old fix usually means he hasn't moved. `fresh: true` sends the silent push and waits up to 20 s for a fix that arrives after it (`receivedSince`); otherwise it gives the last fix with `fresh: false` and a note on why.
- `location_history`: fixes between two times (default: the last 24 hours), oldest first, each with its place and why it was sent.
- `places_list` (watched and bookmarks), `place_save` (a new one is a bookmark unless `watch: true`; category, notes, hours, address, ref, errand; without coordinates, a new place goes where the phone is now: it asks, as `fresh` does, and falls back to the last fix; `here: true` moves one there; `from_fix` says how old the fix was), `place_delete`.
- `places_nearby`: what's around him, a saved place or a point (Kakao, Korea), each hit with distance, address, phone, a Kakao Map link and a ref to save it by.
- `suggest`: the only way to send a location-based suggestion (above).

These are midna's own MCP tools, so every brain behind yagami has them. Hermes (`midna model hermes`) doesn't.

## API

| Route | Who | |
|---|---|---|
| `POST /v1/location` | the phone, or its location token | `{ fixes: [...] }` → `{ kept, places }` |
| `GET /v1/location` | desktop, phone, CLI, host | the latest fix, the place it's in, since when, how many are kept, the places |
| `POST /v1/location/token` | the phone | `{ deviceId, token }` |
| `GET /v1/location/history?from=&to=&limit=` | desktop, phone, CLI, host | the fixes of a span, oldest first (the map's trail) |
| `GET /v1/places` | desktop, phone, CLI, host | the watched places at their geofence size; `?all=1`: every place, as saved |
| `POST /v1/places`, `PATCH/DELETE /v1/places/:id` | desktop, phone, CLI, host | a new place from the API is watched unless `watched: false` |
| `GET/PUT /v1/suggestions` | desktop, phone, CLI, host | the kinds, which are muted, the limits, the latest; PUT `{ muted: [...] }` |

Bridges (Hermes) get 403 on every one of them.
