# iMessage delivery

*Built 2026-11-29 (after 0.13.12); typing bubble and Read added 2026-12-02, paced by the daemon through `script` since 2026-12-03. Code: `packages/daemon/src/imsg.ts`, `packages/daemon/src/imsg-presence.ts`; tests: `packages/daemon/test/imsg.test.ts`.*

midna can reach the user by iMessage instead of through its apps. The user switches between the two **delivery modes**. Only delivery changes: tools, access, wakeups, rituals and the brain are the same in both.

## How it works

A Mac that stays on (charizard, the Mac mini) is signed into Messages with an Apple ID that belongs to midna alone. midna drives it through the midna app on that Mac, its [hands](device-hands.md). The Mac needs nothing new installed.

- **Out:** while delivery is `imsg`, everything the phone's push would carry goes by iMessage instead: reminders, `message_user`, `ask_user` questions, approvals, and replies to what the user said on the phone. Replies to a text always go back by iMessage. Each item is one AppleScript `send` to the user's handle. Markdown becomes plain text, and an urgent item starts with ❗. Files are written to `~/Pictures/midna` on the Mac (`file_write`), then sent as files.
- **Quiet hours and priorities** are the outbox's, so they behave as before. Non-urgent news waits until quiet hours end, urgent goes at once, and `fyi` is never texted. Replies to a desktop or CLI message stay there.
- **Cards:** a question's options are numbered under it, followed by "Reply with a number." A reply of `2`, `2.`, `#2`, `option 2` or the option's own words answers the latest open question that went by iMessage, within 24 h. For an approval, it answers the approval. Any other reply is an ordinary message.
- **In:** the user's messages are read from `~/Library/Messages/chat.db` on the Mac with `/usr/bin/sqlite3 -readonly -json`, run by the app's `shell`. Only one-to-one messages from a handle in `from` are read; tapbacks, groups and system items are skipped. Text comes from `text`, or is decoded from `attributedBody` (typedstream) when `text` is empty. Files are fetched with `file_read`. Each message becomes the user's chat message `via imsg`, on the same path as `POST /v1/messages`. A cursor (the last ROWID, in settings as `state:imsg:cursor`) starts at chat.db's end on the first run, so old history is never replayed.
- **Waiting:** one shell command checks chat.db every second and returns as soon as a message arrives, or after 9 minutes. That costs one hands command per batch of messages, or per 9 minutes when nothing comes, instead of one every second. It reads in both modes, so `/mode imsg` works by iMessage too.
- **Fallback:** if any step of a send fails (the Mac is offline, Messages isn't signed in, an error from AppleScript), the item goes to the phone as a push, whatever wantsPush says. It is kept in `imsg_sends` as `failed` with the reason and logged as `[midna] imsg: outbox #N didn't go by iMessage (…)`. iMessage itself can still fail silently after AppleScript accepted the message (for example, the recipient isn't on iMessage). midna doesn't see that.
- **Typing bubble and Read** (optional, off by default): see [Presence](#presence-the-typing-bubble-and-read) below.
- **Gating:** delivery's hands commands are `system` requests. They run where the capability (script, shell, files) is **On** in the Mac's app, in either permission mode, and never wait for a yes. A capability on Ask, or the global hands pause, stops iMessage, and everything falls back to the app. Each command goes in the hands audit log like any other, with the text sent or read.

## Switching

- `/mode imsg` or `/mode app`, typed in any chat (app, desktop, CLI, or by iMessage). `/mode` alone says which mode is on. The command isn't sent to the brain.
- The setting: `PATCH /v1/settings {"delivery":"imsg"|"app"}`; `GET /v1/status` shows `delivery` and `imsg: {configured, online}`. From a terminal: `midna delivery [app|imsg]`.
- It is stored in midna's database (`settings.delivery`, `app` by default). A switch is confirmed on the **new** channel. `imsg` is refused while config.json has no `imsg` section.

## Config (`config.json` on the host, in MIDNA_HOME)

```json
"imsg": {
  "device": "dev_6ce8179a217a",
  "to": "+8210XXXXXXXX",
  "from": ["+8210XXXXXXXX", "justin@…"],
  "account": "midna-…@icloud.com",
  "stage": "~/Pictures/midna",
  "typing": true,
  "readReceipts": true
}
```

| key | |
|---|---|
| `device` | the Mac's hands device id (or its name). charizard is `dev_6ce8179a217a` |
| `to` | where midna texts the user: a phone number in E.164, or their Apple ID's email |
| `from` | the user's handles whose messages count as theirs; `[to]` when left out |
| `account` | optional: midna's Apple ID. When set, Messages sends only from the iMessage account whose description is exactly this, and fails over to the app otherwise. Leave it out to use the Mac's only iMessage account |
| `stage` | optional: where outgoing files wait on the Mac |
| `typing` | optional, `false` by default: show the typing bubble while midna works on an answer to a text. Only on a Mac that is midna's alone (see Presence) |
| `readReceipts` | optional, `false` by default: bring the conversation to the front when the user's texts arrive, so Messages marks them Read |
| `typingMaxS` | optional: how long one bubble may last at most, in seconds (`600`, at most `3600`) |

The config is read at startup; restart midna after changing it.

## Setting up the Mac (charizard)

1. **Apple ID:** make a new Apple ID for midna (not done here). On charizard, open Messages → Settings → iMessage, sign out the account that's there now (Messages takes one iMessage account), and sign in with midna's. Under "You can be reached for iMessage at", tick its email, and set "Start new conversations from" to it. The Mac's own iCloud sign-in can stay as it is.
2. **Text it once from the phone:** send any message from the user's handle to midna's Apple ID, so the conversation exists and chat.db has the handle.
3. **Full Disk Access:** the reading process is `/usr/bin/sqlite3`, started by the login shell of **midna.app** (`~/Applications/midna.app`, binary `Contents/MacOS/midna-desktop`). macOS checks the app that is responsible for it, so it is **midna.app** that needs Full Disk Access (System Settings → Privacy & Security → Full Disk Access), not sqlite3, zsh or Terminal. charizard already reports it granted.
4. **Automation → Messages** for midna.app (asked the first time it sends; charizard already reports `com.apple.MobileSMS: granted`).
5. In the midna app on charizard, **Script, Shell and Files set to On** (they are now), and the app running and signed in to this midna.
6. Keep charizard awake and logged in (Energy: prevent automatic sleeping, and log in automatically), because Messages and the app run in the user session.

## Presence: the typing bubble and Read

Two touches that make the conversation feel alive. Both use only what macOS gives any app: System Events' synthetic keys (Accessibility) and Messages' own scripting. No SIP change, no private API, nothing injected into Messages.

- **Typing bubble** (`typing: true`). When a chat turn starts on something the user texted (the conversation's latest user message came `via imsg`) while delivery is `imsg`, the Mac opens midna's conversation with `to` and loops: type one `.` into the message box, hold it ~5 s, delete it, ~2 s, again. The user's phone shows midna typing. Before each iMessage midna sends while the bubble is up, the loop is stopped and the box emptied. If the turn goes on after a mid-turn `message_user`, the bubble comes back until the answer. The turn's end, whether answered, failed, or interrupted with nothing after it, stops it too. So does midna shutting down. The loop ends by itself after `typingMaxS` (10 min), leaving the box empty.
- **Read** (`readReceipts: true`). When the chat.db watch brings new texts from the user, the Mac brings their conversation to the front of Messages, which marks them Read (with "Send read receipts" on), a second or three after they land. It does so on every new text, while the bubble is up too.

**What Messages asks before it marks a text Read.** Two things, and `peek` gives it both:

1. *A focus gain.* Messages marks a conversation's texts Read when its window gains focus, or as a text lands in the front conversation. A text that was refused while the conversation sat in front stays unread until the next focus gain, so `peek` switches to Finder and back when the conversation is in front already.
2. *A Mac in use.* Messages refuses while the Mac's last key or mouse event is more than 30 s old (ChatKit's `+[CKApplicationState isIdle]`, the `isActive NO` in its log line below), and it doesn't ask again when a key comes later. A Mac that is midna's alone is always that idle when the first text of a turn arrives, so that text stayed unread until the next one landed. `peek` therefore taps Shift (key code 56, which types nothing) before the focus gain whenever the Mac has been idle 20 s or more, and waits a second, because the idle clock takes the tap about half a second later. It returns `woke` then, or `idle` if the Mac still reads idle afterwards, which the daemon logs once (`[midna] imsg: the Mac (…) still counts as idle after midna's key; Messages won't mark texts Read`). The bridge counts the tap as midna's own key, so the bubble's next round isn't skipped as "someone is at the Mac".

Messages logs each decision. On the Mac, within a few minutes of a text (these lines are kept in memory only):

```sh
/usr/bin/log show --last 5m --info --predicate 'process == "Messages" AND (eventMessage CONTAINS "MarkAsRead" OR eventMessage CONTAINS "isIdle")' --style compact
```

`MarkAsRead - isSafe YES appearing NO appeared YES isActive YES lastBalloonIsVisible YES` is a text being marked; `isActive NO` beside `isIdle: [YES], idle time: […]` is the idle refusal. `chat.db` keeps when each text was marked (`message.date_read`), and the host's `device_commands` table keeps every step it sent, so the two can be laid side by side.

**How it runs.** The daemon paces the bubble; the Mac only runs single steps. Each step is one AppleScript (`PRESENCE_APPLESCRIPT` in `imsg-presence.ts`) sent as a hands **`script`** command (`language: applescript`), the same capability that sends messages. It has to be `script`: the midna app itself holds Accessibility, and System Events keys from an `osascript` started by the app's `shell` are dropped without an error on macOS 26. A script can't take arguments, so each step is the shared handlers plus `on run` → `my main(<action>, <to>, <the user's other handles>, <quiet>)`, every argument an escaped AppleScript string. The actions:

| | |
|---|---|
| `type` | one `.` into the conversation's empty box. Returns `busy` without touching anything when the Mac's last input event (`ioreg -c IOHIDSystem` → `HIDIdleTime`, via `do shell script`) is fewer than `quiet` seconds ago |
| `untype` | deletes the box's `.`s, only if that's all it holds |
| `clear` | empties the box (⌘A, Delete), checked afterwards |
| `peek` | the conversation to the front (Read): a Shift tap first when the Mac has been idle 20 s, then a switch to Finder and back when the conversation is in front already. Returns `shown`, `woke` (it tapped) or `idle` (the tap didn't count) |

The loop is a timer in the daemon: `type`, hold 5 s, `untype`, gap 2 s, again, until the turn ends or `typingMaxS`. Steps go through the bridge's one queue with the sends, so two never overlap on the Mac: a send waits for a step in flight, then the bubble stops (its timers cut short) and, if midna may have left a `.` (a `dirty` flag), the box is emptied with `clear` before the message goes. `quiet` is 30 s, or less right after midna's own keys (seconds since its last key, minus 1), so its own keystrokes don't count as someone at the Mac. A failed step is logged once (`[midna] imsg: type on the Mac didn't work (…)`, again only when the reason changes) and never holds up or diverts a send; a round skipped for someone at the Mac is logged once per stretch. Nothing is installed on the Mac.

**Safety.** Every step acts on the one-to-one conversation with `to` and nothing else:

1. It finds the name Messages shows for that conversation: the `name` of the participant whose handle is `to`. It refuses if another participant, or a group, has the same name, because the window couldn't tell them apart.
2. It opens the conversation with `open imessage://<to>` only if it isn't in front already. Then it checks that Messages is frontmost and that its front window is that name (visible, not minimized).
3. It checks that the focused element is a text area (not the search field) whose window is that conversation's.
4. If any check fails, the step does nothing, and the script's error says why (midna's log).

The only keys ever sent are `.`, Delete (key code 51) and, to empty the box, ⌘A then Delete in that text area, plus `peek`'s bare Shift (key code 56), which types nothing wherever it lands. Return is never pressed, and nothing is ever sent by the script. A typing round types only into an empty box, and deletes only its own `.`s. Text someone else left there is not touched until the final empty-out. A round is skipped while someone uses the Mac: an input event less than 30 s ago (`HIDIdleTime`) that wasn't midna's own key. Such a round doesn't even open the conversation.

**Limits.** Synthetic keys go to the frontmost app, so Messages has to own the screen while the bubble is up. The Mac must be **dedicated** to midna: anyone using it would see Messages pulled to the front and a `.` typed. midna skips rounds while someone is active, but it can't share the screen. The bubble follows keystrokes, so it lags a second or two, and it drops between rounds for about as long as the gap. A conversation whose window title isn't the participant's name, for example after a rename in Contacts that Messages hasn't picked up, fails the check, and then nothing is typed (look in midna's log).

### The dedicated Mac (Justins-MacBook-Pro)

The Intel MacBook Pro `Justins-MacBook-Pro` (hands device `dev_dd3d29d16e54`) takes over from charizard as the Mac that does nothing but carry midna's iMessages. Set it up as in [Setting up the Mac](#setting-up-the-mac-charizard), with `"device": "dev_dd3d29d16e54"`, and also:

1. **Accessibility for midna.app:** System Settings → Privacy & Security → Accessibility → add `~/Applications/midna.app` and turn it on. The keys come from the app's own `script` capability (in-process AppleScript), so the app is what needs it. Script must be **On** in the app.
2. **Automation → System Events** for midna.app, besides Messages (asked the first time).
3. **Messages → Settings → iMessage → "Send read receipts" on**, or Read never shows on the phone.
4. **Sleep off:** Energy (Battery and Power Adapter) → prevent automatic sleeping when the display is off. Also `sudo pmset -a sleep 0 disksleep 0` and `sudo pmset -a displaysleep 10` (the display may sleep; the Mac may not). Log in automatically, and no screen lock (Lock Screen → require password: never), because synthetic keys don't reach a locked screen.
5. **Battery capped at 80%:** it lives on the charger, so cap the charge with [`bclm`](https://github.com/zackelia/bclm) (Intel): `sudo bclm write 80 && sudo bclm persist`. Check with `bclm read`.
6. Leave Messages open with midna's conversation selected. Don't use this Mac for anything else.

## Deploying

On the host: add the `imsg` section to `config.json`, then `make update` (it rebuilds, reinstalls and restarts the service). The desktop app on the Mac needs no update (presence steps are plain `script` commands). Check with `midna status` (the `delivery` line) and `midna delivery`, then type `/mode imsg` in the app. The confirmation should arrive as an iMessage. If it doesn't, the app gets it, and `journalctl --user -u midna` says why.
