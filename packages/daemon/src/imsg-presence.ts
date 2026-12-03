/**
 * iMessage presence (docs/imsg.md): the typing bubble while midna works on
 * an answer to a text, and Read on the user's texts. No private API: the
 * Mac's midna app types into Messages' message box through System Events
 * (Accessibility), on a Mac that does nothing else.
 *
 * One script on the Mac does it, written there by the bridge (file_write)
 * and run by its hands' shell:
 *
 *   imsg-presence.sh start <handle> [maxS]   the bubble: a loop, detached, that types one
 *                                            character into the conversation's box, waits,
 *                                            deletes it, and again, until stopped or maxS
 *   imsg-presence.sh stop <handle>           ends the loop and leaves the box empty
 *   imsg-presence.sh peek <handle>           brings the conversation to the front (Read)
 *   imsg-presence.sh status                  whether the loop runs, and its log's tail
 *
 * Every step acts only on the one-to-one conversation with <handle>: opened
 * with `open imessage://<handle>`, then checked — Messages in front, its
 * front window named as that handle's participant, no other participant or
 * group of that name, and the focused element a text area in that window.
 * When any check fails, the step does nothing. Return is never pressed:
 * the only keys are the marker character, Delete, and ⌘A in the box.
 */

/** Where the script lives on the Mac. */
export const PRESENCE_PATH = "~/Library/Application Support/midna/imsg-presence.sh";

/** The script's version: a script on the Mac older than this is written again. */
export const PRESENCE_VERSION = 2;

/** A string as one shell word. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The shell command that runs one of the script's actions. */
export function presenceCommand(action: "start" | "stop" | "peek" | "status", handle: string, maxS?: number, same: string[] = []): string {
  const args = action === "status" ? "" : ` ${shq(handle)}${action === "start" && maxS ? ` ${Math.max(1, Math.floor(maxS))}` : ""}`;
  // The user's other handles: a conversation with one of them may share the name (one contact, two chats).
  const others = same.filter((x) => x && x !== handle && !x.includes(","));
  const env = others.length ? `MIDNA_IMSG_SAME=${shq(others.join(","))} ` : "";
  return `${env}/usr/bin/nice -n 5 /bin/sh "$HOME/Library/Application Support/midna/imsg-presence.sh" ${action}${args}`;
}

/**
 * The AppleScript every step is: `osascript - <action> <handle> [same]`.
 * Actions: peek (the conversation in front), type (the marker into an empty
 * box), untype (delete the markers, only them), clear (empty the box).
 */
export const PRESENCE_APPLESCRIPT = String.raw`on run argv
	set act to item 1 of argv
	set h to item 2 of argv
	set marker to "."
	set same to ""
	if (count of argv) > 2 then set same to item 3 of argv
	set n to my convName(h, same)
	if not my inFront(n) then
		if act is "untype" then error "midna's conversation isn't in front; left it"
		my openChat(h)
		if not my waitFront(n, 5) then error "couldn't bring the conversation with " & h & " to the front; did nothing"
	end if
	if act is "peek" then return "shown"
	set f to my composeBox(n)
	if f is missing value then error "the message box of the conversation with " & h & " isn't focused; did nothing"
	set v to my boxValue(f)
	if act is "type" then
		if v is not "" then error "the message box isn't empty; did nothing"
		tell application "System Events" to keystroke marker
		return "typed"
	else if act is "untype" then
		if v is "" then return "empty"
		if not my onlyMarkers(v, marker) then error "the message box holds other text; left it"
		repeat (length of v) times
			tell application "System Events" to key code 51
		end repeat
		return "untyped"
	else if act is "clear" then
		if v is "" then return "empty"
		tell application "System Events"
			keystroke "a" using command down
			key code 51
		end tell
		delay 0.3
		if my boxValue(f) is not "" then
			tell application "System Events" to set value of attribute "AXValue" of f to ""
			delay 0.3
		end if
		if my boxValue(f) is not "" then error "couldn't empty the message box"
		return "cleared"
	end if
	error "unknown action " & act
end run

-- The name Messages gives the one-to-one conversation with h, which its window shows; an error when another conversation could show it too, unless that one is with another of the user's own handles (same: comma-separated).
on convName(h, same)
	tell application "Messages"
		set p to missing value
		repeat with x in {h, "e:" & h, "p:" & h}
			try
				set p to 1st participant whose handle is (contents of x)
				exit repeat
			end try
		end repeat
		if p is missing value then error "Messages has no conversation with " & h
		set n to name of p
		if n is missing value or n is "" then error "the conversation with " & h & " has no name"
		-- Messages' own addresses can carry the user's name too: they are no other conversation.
		set ds to description of every account
		repeat with i from 1 to count of ds
			try
				set a to (item i of ds) as text
				if a starts with "E:" or a starts with "P:" then set a to text 3 thru -1 of a
				set same to same & "," & a
			end try
		end repeat
		set ns to name of every participant
		set hs to handle of every participant
		repeat with i from 1 to count of ns
			if item i of ns is n then
				set x to item i of hs
				if x starts with "e:" or x starts with "p:" then set x to text 3 thru -1 of x
				if x is not h and not ((("," & same & ",") as text) contains ("," & x & ",")) then error "another conversation is also called " & n & "; did nothing"
			end if
		end repeat
		if (name of every chat) contains {n} then error "a group is also called " & n & "; did nothing"
	end tell
	return n
end convName

-- Messages in front, its front window that conversation's.
on inFront(n)
	tell application "Messages"
		try
			if not frontmost then return false
			if (count of windows) is 0 then return false
			set w to window 1
			return (name of w is n) and (visible of w) and not (miniaturized of w)
		on error
			return false
		end try
	end tell
end inFront

on openChat(h)
	tell application "Messages" to activate
	do shell script "/usr/bin/open " & quoted form of ("imessage://" & h)
end openChat

on waitFront(n, secs)
	repeat (secs * 4) times
		if my inFront(n) then return true
		delay 0.25
	end repeat
	return my inFront(n)
end waitFront

-- The focused element, when it is the text box in that conversation's window: the message box. Missing value otherwise.
on composeBox(n)
	tell application "System Events" to tell process "Messages"
		try
			if not frontmost then return missing value
			set f to value of attribute "AXFocusedUIElement"
			-- A text area before macOS 26; a text field (described "Message") since.
			set r to value of attribute "AXRole" of f
			if r is not "AXTextArea" and r is not "AXTextField" then return missing value
			if r is "AXTextField" then
				try
					if value of attribute "AXDescription" of f contains "Search" then return missing value
				end try
			end if
			try
				if value of attribute "AXSubrole" of f is "AXSearchField" then return missing value
			end try
			if value of attribute "AXTitle" of (value of attribute "AXWindow" of f) is not n then return missing value
			return f
		on error
			return missing value
		end try
	end tell
end composeBox

on boxValue(f)
	tell application "System Events"
		try
			set v to value of attribute "AXValue" of f
		on error
			return ""
		end try
	end tell
	if v is missing value then return ""
	return v as text
end boxValue

on onlyMarkers(v, marker)
	repeat with c in characters of v
		if (contents of c) is not marker then return false
	end repeat
	return true
end onlyMarkers
`;

/** The script on the Mac: a POSIX sh, the AppleScript above inline. */
export const PRESENCE_SCRIPT = `#!/bin/sh
# midna: iMessage presence, version ${PRESENCE_VERSION}. Written here by midna (docs/imsg.md); edits are overwritten.
#   start <handle> [maxS] | stop <handle> | peek <handle> | status
set -u
VERSION=${PRESENCE_VERSION}
DIR="$HOME/Library/Application Support/midna/imsg-presence"
PIDF="$DIR/pid"
DEADLINE="$DIR/deadline"
LAST="$DIR/last-key"
LOG="$DIR/log"
# There while the box may hold midna's marker: only then is it emptied.
DIRTY="$DIR/dirty"
HOLD=\${MIDNA_TYPING_HOLD:-5}
GAP=\${MIDNA_TYPING_GAP:-2}
IDLE_MIN=\${MIDNA_TYPING_IDLE_MIN:-30}
MAX_DEFAULT=600
SELF="$0"

say() { printf '%s %s\\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG"; }

step() {
  /usr/bin/osascript - "$1" "$2" "\${MIDNA_IMSG_SAME:-}" <<'APPLESCRIPT'
${PRESENCE_APPLESCRIPT}APPLESCRIPT
}

# The loop's pid, when it runs.
running() {
  [ -f "$PIDF" ] || return 1
  p=$(cat "$PIDF" 2>/dev/null)
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && ps -p "$p" -o command= 2>/dev/null | grep -q ' loop ' && { echo "$p"; return 0; }
  return 1
}

# Seconds since the last keyboard or mouse event, real or not.
hid_idle() { /usr/sbin/ioreg -c IOHIDSystem | /usr/bin/awk '/HIDIdleTime/ { print int($NF / 1000000000); exit }'; }

# Someone at the Mac: an input event in the last IDLE_MIN seconds that came after midna's own last key.
user_active() {
  idle=$(hid_idle)
  [ -n "$idle" ] || return 1
  [ "$idle" -lt "$IDLE_MIN" ] || return 1
  ours=$(cat "$LAST" 2>/dev/null || echo 0)
  # Our own keys end by \$LAST; a second's slack for the rounding.
  [ $(( $(date +%s) - idle )) -gt $(( ours + 1 )) ]
}

mark() { date +%s >"$LAST"; }

# A pause the stop signal cuts short.
nap() { sleep "$1" & wait $! 2>/dev/null; }

# Empty the box, when midna may have left something in it.
clear_box() {
  [ -f "$DIRTY" ] || { echo "clean"; return 0; }
  if out=$(step clear "$1" 2>&1); then rm -f "$DIRTY"; mark; say "clear: $out"; echo "$out"; else mark; say "clear failed: $out"; echo "$out" >&2; return 1; fi
}

loop() {
  h=$1
  echo $$ >"$PIDF"
  stopping=0
  away=0
  trap 'stopping=1' TERM INT HUP
  say "typing in the conversation with $h"
  while [ "$stopping" -eq 0 ]; do
    [ "$(date +%s)" -lt "$(cat "$DEADLINE" 2>/dev/null || echo 0)" ] || { say "timed out"; break; }
    if user_active; then
      [ "$away" -eq 1 ] || say "someone is using the Mac: not typing while they are"
      away=1
    elif was=$([ -f "$DIRTY" ] && echo 1 || echo 0); touch "$DIRTY"; out=$(step type "$h" 2>&1); then
      away=0
      mark
      [ "$stopping" -eq 0 ] && nap "$HOLD"
      if out=$(step untype "$h" 2>&1); then rm -f "$DIRTY"; else say "untype: $out"; fi
      mark
    else
      # A type that failed stopped before its key: the box holds nothing of midna's.
      [ "$was" -eq 1 ] || rm -f "$DIRTY"
      say "type: $out"
    fi
    [ "$stopping" -eq 0 ] && nap "$GAP"
  done
  clear_box "$h" >/dev/null 2>&1
  rm -f "$PIDF"
  say "stopped"
}

[ $# -ge 1 ] || { echo "usage: $0 start <handle> [maxS] | stop <handle> | peek <handle> | status" >&2; exit 2; }
mkdir -p "$DIR"
# The log keeps its last few hundred lines.
[ -f "$LOG" ] && [ "$(wc -l <"$LOG")" -gt 2000 ] && { tail -n 300 "$LOG" >"$LOG.tmp" && mv "$LOG.tmp" "$LOG"; }

case "$1" in
  start)
    [ $# -ge 2 ] || { echo "start needs a handle" >&2; exit 2; }
    max=\${3:-$MAX_DEFAULT}
    echo $(( $(date +%s) + max )) >"$DEADLINE"
    if p=$(running); then echo "running $p"; exit 0; fi
    # Its own session: the hands' shell takes its process group with it when it ends.
    /usr/bin/perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' /bin/sh "$SELF" loop "$2" </dev/null >>"$LOG" 2>&1 &
    echo $! >"$PIDF"
    echo "started $!"
    ;;
  loop)
    loop "$2"
    ;;
  stop)
    [ $# -ge 2 ] || { echo "stop needs a handle" >&2; exit 2; }
    if p=$(running); then
      echo 0 >"$DEADLINE"
      kill -TERM "$p" 2>/dev/null
      i=0
      while kill -0 "$p" 2>/dev/null && [ $i -lt 75 ]; do sleep 0.2; i=$((i + 1)); done
      if kill -0 "$p" 2>/dev/null; then kill -KILL "$p" 2>/dev/null; rm -f "$PIDF"; say "killed"; fi
    fi
    # The loop empties the box as it ends; again here, so nothing is ever left in it.
    out=$(clear_box "$2") || exit 1
    echo "stopped ($out)"
    ;;
  peek)
    [ $# -ge 2 ] || { echo "peek needs a handle" >&2; exit 2; }
    out=$(step peek "$2" 2>&1) || { echo "$out" >&2; exit 1; }
    echo "$out"
    ;;
  status)
    if p=$(running); then echo "running $p"; else echo "stopped"; fi
    tail -n 20 "$LOG" 2>/dev/null
    ;;
  version)
    echo "$VERSION"
    ;;
  *)
    echo "unknown action $1" >&2
    exit 2
    ;;
esac
`;
