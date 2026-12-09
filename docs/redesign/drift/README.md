# Drift check, Dec 9

Both apps checked against `docs/redesign.md` (paper and ink, one ochre
accent, no outlines, ruri's type sizes). Most of what changed since the
redesign (Map, Money, the day's task list, Suggestions) was already drawn
the same way.

Fixed:
- **Money, both apps:** money coming in was green (`ok`, the status colour
  for running/granted/done), a second accent beside the ochre. It is ink
  now; its "+" already says which way it went.
- **Phone type sizes** that were off the redesign's sizes: the Map card's title (20 → 21,
  the title size) and Money's empty title (17 → 19, as Vault's and
  Approvals' are).

Not drift, left alone: the image viewer's black, the checkbox ring, the
dragged row's lift shadow (a state, not a card edge).

Pictures (web renders against the throwaway midna: `bun run preview`):
- `phone-today-money-settings.png`: the phone's web preview (before the two
  size fixes, which the picture doesn't show). Its tab bar is a stand-in:
  the real one is the system's.
- `mac-chat.png`, `mac-today.png`, `mac-money.png`, `mac-dark-today.png`,
  `mac-dark-money.png`: the Mac page through WebKit (`scripts/websnap.swift`).
