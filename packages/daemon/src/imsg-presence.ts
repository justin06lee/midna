/**
 * iMessage presence (docs/imsg.md): the typing bubble while midna works on
 * an answer to a text, and Read on the user's texts. No private API: the
 * Mac's midna app types into Messages' message box through System Events
 * (Accessibility), on a Mac that does nothing else.
 *
 * Every step is one AppleScript run by the app's hands `script` capability
 * (the app itself holds Accessibility; an `osascript` started by its shell
 * doesn't, and macOS drops its keys without a word). The daemon paces the
 * steps (imsg.ts); each one is PRESENCE_APPLESCRIPT with a `run` handler that
 * calls `main` with its arguments as AppleScript strings (presenceScript):
 *
 *   peek     brings the conversation to the front (Read), on a Mac that
 *            counts as in use: a bare Shift tap first when it doesn't
 *   type     the marker into its empty box (unless someone is at the Mac)
 *   untype   deletes the markers, only them
 *   clear    empties the box
 *
 * Every step acts only on the one-to-one conversation with <handle>: opened
 * with `open imessage://<handle>`, then checked — Messages in front, its
 * front window named as that handle's participant, no other participant or
 * group of that name, and the focused element a text box in that window.
 * When any check fails, the step does nothing. Return is never pressed:
 * the only keys are the marker character, Delete, and ⌘A in the box, and
 * peek's bare Shift, which types nothing wherever it lands.
 *
 * Read needs that Shift. Messages marks a text Read when its conversation
 * gains focus (or as the text lands in a front one), but only while the Mac
 * is in use: ChatKit's CKApplicationState isIdle refuses once the last key
 * or mouse event is over 30 s old ("MarkAsRead - isSafe NO … isActive NO" in
 * Messages' log), and nothing asks again when a key comes later. A Mac that
 * is midna's alone is always that idle when a first text arrives.
 */

/** A string as an AppleScript literal. */
export const asString = (s: string) => `"${s.replace(/\r\n?/g, "\n").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export type PresenceAction = "peek" | "type" | "untype" | "clear";

/**
 * The AppleScript one step runs, for `handle`. `same`: the user's other
 * handles (a conversation with one of them may share the name: one contact,
 * two chats). `quiet` (type only): no key while the Mac's last input event
 * is fewer seconds ago than this — someone is at it; 0 checks nothing.
 */
export function presenceScript(action: PresenceAction, handle: string, same: string[] = [], quiet = 0): string {
  const others = same.filter((x) => x && x !== handle && !x.includes(",")).join(",");
  const q = Math.max(0, Math.floor(quiet)) || 0;
  return `${PRESENCE_APPLESCRIPT}
on run
	return my main(${asString(action)}, ${asString(handle)}, ${asString(others)}, ${q})
end run
`;
}

/**
 * The handlers every step is made of: `main(act, h, same, quiet)`.
 * Actions: peek (the conversation in front: "shown", "woke" when it took a
 * Shift tap to make the Mac count as in use, "idle" when the tap didn't and
 * Messages won't mark Read), type (the marker into an empty
 * box; "busy" when someone used the Mac fewer than quiet seconds ago), untype
 * (delete the markers, only them), clear (empty the box).
 */
export const PRESENCE_APPLESCRIPT = String.raw`on main(act, h, same, quiet)
	set marker to "."
	if act is "type" and quiet > 0 then
		if my idleSeconds() < quiet then return "busy"
	end if
	set n to my convName(h, same)
	set woke to "awake"
	-- Before the focus gain: Messages asks whether the Mac is in use at that moment.
	if act is "peek" then set woke to my nudge()
	set wasFront to my inFront(n)
	if not wasFront then
		if act is "untype" then error "midna's conversation isn't in front; left it"
		my openChat(h)
		if not my waitFront(n, 5) then error "couldn't bring the conversation with " & h & " to the front; did nothing"
	end if
	if act is "peek" then
		-- Messages marks texts Read only when its window gains focus: a text that lands
		-- while the conversation already sits in front stays unread. Bounce focus.
		if wasFront then
			tell application "Finder" to activate
			delay 0.3
			tell application "Messages" to activate
			if not my waitFront(n, 5) then error "couldn't bring the conversation with " & h & " back to the front"
		end if
		if woke is "awake" then return "shown"
		return woke
	end if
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
end main

-- Seconds since the Mac's last keyboard or mouse event, real or not; a large number when it can't tell.
on idleSeconds()
	try
		return (do shell script "/usr/sbin/ioreg -c IOHIDSystem | /usr/bin/awk '/HIDIdleTime/ { print int($NF / 1000000000); exit }'") as integer
	on error
		return 1000000
	end try
end idleSeconds

-- Messages marks texts Read only on a Mac in use: its last key or mouse event under 30 s ago. A bare Shift tap is one, and types nothing. "awake" when none was needed (someone, or midna's typing, was just there), "woke" when the tap counted, "idle" when it didn't.
on nudge()
	if my idleSeconds() < 20 then return "awake"
	tell application "System Events" to key code 56
	-- The idle clock Messages reads takes the tap about half a second later.
	delay 1
	set i to my idleSeconds()
	if i >= 20 and i < 1000000 then return "idle"
	return "woke"
end nudge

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
