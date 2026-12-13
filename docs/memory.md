# Memory: provenance, one source of truth, and the nightly dream

Status: design note, Dec 6 2026. Built: provenance, the dream over the facts table, the friction review (self-improvement), on-demand runs, and (Dec 13) memory discipline: the write guard, decay by kind, pins held to a cap. Slice 2 (Claude Code's auto-memory) waits on a look at the host's files.

North star, Justin's words: "you know exactly what I'm saying at all times and we're always super in sync."

## The problem

midna remembers in five places that don't know about each other:

| Store | Written by | Read by |
|---|---|---|
| `facts` (remember / recall / memory_revise / memory_forget / memory_pin) | midna's tools | recall; the strongest 40 in every turn's context; pinned ones in the system prompt |
| planning tables: tasks, commitments, goals, calendar, decisions, people | midna's tools | the context, the tools |
| `notes` | note_save | notes_search |
| Claude Code's auto-memory, `~/.claude-personal/projects/<workspace>/memory/*.md` (and `~/.claude/…` for the work account) | Claude Code itself, on its own | Claude Code's system prompt, every turn |
| the message log | every turn | history_search |

What goes wrong:

- **Status in facts.** "Justin still has to file the visa form" is remembered as a fact; the task is closed a week later; the fact stays and is stated as current.
- **No age.** A fact from three weeks ago and one confirmed this morning look the same in recall and in the context.
- **Drift between stores.** The same thing lives in a fact, an auto-memory file and a note, and they change separately. Two accounts mean two auto-memory directories for one midna.
- **Piling on.** A new fact is added beside the old one instead of revising it: near-duplicates, and contradictions where both survive.

## Prior art, and what we take

- **Hermes agent** (NousResearch/hermes-agent, read Dec 6):
  - Its memory is two small bounded files (`USER.md`, `MEMORY.md`), injected as a frozen snapshot per session. The tool description routes what goes where. Task progress, completed-work logs and TODO state are explicitly *not* memory: they live in `session_search` over the real transcripts, which returns actual messages and makes no LLM calls.
  - A post-turn background review forks the agent to decide what to save. Unattended, it may only *add*. Patch and remove are staged for approval (fail closed).
  - The skill **curator** runs when idle. It never deletes, only archives (recoverable). Pinned items bypass every automatic change, and its LLM consolidation is opt-in next to an always-on deterministic prune.
  - Write-origin provenance separates "the user asked for this" from "a background review wrote this".
- **Sleep-time compute** (Letta, 2025): a second agent rewrites memory between conversations, so the next turn starts from a cleaner state instead of re-deriving it.
- **Mem0's update step**: compare a new memory with its nearest neighbours and choose ADD, UPDATE, DELETE or NOOP, instead of always appending.
- **Graphiti/Zep**: facts carry when they became true and when they stopped, so "was true" and "is true" stay apart.
- **Claude Code's own `autoDream`**: it consolidates its auto-memory files on its own, but only among those files. It can't see midna's tables.

Taken: status lives in its table, not in memory (Hermes' routing rule); never delete, archive with a reason; a pin's wording is never changed automatically, only flagged (since Dec 13 a pin can be *unpinned* in three narrow cases, below); deterministic first, a bounded model pass second; revise rather than append; every fact says where it came from and when it was last checked.

## Sources of truth

| Kind of thing | Source of truth | Everything else |
|---|---|---|
| Status of work: open/done, dates, who owes what | the planning tables | A fact may not restate a status. The dream archives such a fact, with "status lives in task #N" |
| Durable claims about the user and their world (identity, preferences, relationships, patterns, procedures) | `facts` | Notes and auto-memory may hold copies; the fact wins |
| Long reference material (plans, research, lists) | `notes` | A fact can point to the note ("see note #4") instead of copying it |
| What was said, and when | the message log | Evidence the dream cites; never rewritten |
| Claude Code's auto-memory files | nothing: a cache | Slice 2: imported once into facts by the dream, then turned off for midna's brain runs (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`), so one store holds what midna knows |

## Provenance (slice 1)

New columns on `facts` (migration, nothing rewritten):

- `evidence`: where it came from, in words ("the user said so in chat", "task #12", "calendar event #40", "inferred"). `source` keeps the episode (`chat:123`).
- `verified_at`, `verified_by`: the last time a source confirmed it, and which one: the user saying it, a row, a message. Another memory never counts.
- `reviewed_at`: the last time the dream looked at it, whether or not anything could confirm it.
- `flag`: why a pinned fact needs the user's eyes. It is set by the dream and cleared when the fact is revised, unpinned or confirmed.

A fact remembered in a chat turn whose evidence is the user counts as verified then. Recall answers each fact with its `age`, `source` (the episode's kind and date), `verified` (when and by what, or `never`) and a `confidence`:

- high: verified in the last 30 days, or pinned
- medium: verified within 90 days, or recent and unverified
- low: older and never verified

Ranking keeps text match first and nudges fresh, verified facts up and old unverified ones down; since Dec 13 the always-on profile (`strongest()`) is ranked by strength times the same freshness. The context shows each unpinned fact's month and whether it was checked (`#12 (preference, Nov, checked)`): at most 25 facts in 2,500 characters, and old unconfirmed `context` stays out unless it was used in the last week (recall still finds it). Facts the dream flagged for the user have their own section, "Memories waiting on the user's word", with the flag and when it was raised. Pinned facts, in the byte-stable system prompt, are at most 20 (pins over the cap from before it are named as left out, not cut mid-line).

## The dream (slice 1)

A `system` wakeup, `memory dream`, at 02:00 in the user's timezone (and on demand, below). It replaces the 03:30 `memory maintenance` and does its fading too. It runs whatever the brain, Hermes included.

1. **Deterministic, free:**
   - fade weak facts, and unconfirmed ones unused past their kind's TTL (below);
   - exact and near-duplicate unpinned facts (same words after normalizing, or token overlap ≥ 0.85 within a kind, ≥ 0.9 across kinds): the pinned, else the more important, else the newer stays and the rest are archived "duplicate of #N";
   - unpin what shouldn't be pinned (below, "Pins").
2. **Pick tonight's batch, 40 facts (60 with a backlog, below):**
   - facts linked to something now finished (a task done or cancelled, a commitment kept or dropped, a goal closed, a decision reviewed);
   - facts that read like status or a date ("pending", "tomorrow", "until", a date already past) older than two days;
   - pins not looked at in 30 days, at most 8 a night, the longest unconfirmed first ("pinned, never confirmed: still true?");
   - clusters of similar facts (possible contradictions);
   - then the least recently reviewed, so the whole store is covered over the weeks.
3. **One model turn** (Claude Sonnet by default; `memory.dreamModel` overrides). It gets the batch, and for each fact its links with their current rows, up to two notes on the same thing (two shared words, or the fact names the note), the open tasks, commitments, goals and the next two weeks of calendar, and the latest messages that mention it. It sees only read-only tools (recall, history_search, tasks_list, notes_search and the like): the mutating ones aren't served to it. It answers in JSON: for each fact `keep`, `verify` (a source confirms it, cited), `revise` (new wording), `merge` (into another fact), `archive` (stale, done, contradicted) or `flag`, each with a reason and the evidence.
4. **Code applies it, with guards:**
   - a pinned fact is never revised or archived, only flagged;
   - every change keeps the old fact (superseded or archived, with the reason);
   - `verify` needs evidence that names a source;
   - at most 15 archives a night (35 with a backlog, 40 past 300 live facts);
   - an unknown id, or an answer that isn't JSON, changes nothing.
5. **Report** to a `dreams` table: counts, each change and why, cost, and whether anything is worth saying. It is notable when a fact of importance 7 or more changed, a pin was flagged, or there were contradictions. The morning brief reads it only then; `memory_dream_report` gives the latest to midna any time.

**Cost:** one model turn on a capped batch, about $0.10–0.25 a night on Sonnet (somewhat more on a 60-fact backlog night). If a dream costs more than $0.50, the next batch shrinks in proportion to the overrun (0.6 → 5/6 of it), never below half; it used to halve whatever the overrun. The day's $1.50 for all dreams still bounds it. With every model at its limit, only the deterministic part runs.

**A backlog** (`dreamLimits`): more than 200 live unpinned facts, or 50 or more of which over 60% were never confirmed. Then a night takes 60 facts and may archive 35 (40 past 300 live facts), so a store that grew faster than 15 archives a night can catch up.

## Memory discipline (Dec 13)

Midna's own numbers on Dec 13: 376 live facts, 105 `context` (96 never confirmed), 156 `procedure` (127 never confirmed), 45 pinned so the system prompt cut 37 of them off at 3,500 characters; nightly dreams looked at 20–40 facts and changed 0–2. Memory grew faster than it was checked. Five changes:

**1. The write guard** (`Memory.screen`, the `remember` tool). Before anything is stored:
- a `context` fact that reads like status or a date (`readsLikeStatus`, the dream's own test, now in `similar.ts`) is refused, pointing to tasks, commitments, the calendar and notes. `durable=true` stores it anyway, for a standing arrangement rather than progress. Other kinds aren't checked: "Birthday is Mar 3" is identity;
- a live fact that says it word for word is confirmed instead (verified if the user said it, their quote added, the new links added), and the tool answers "already remembered as #N";
- a live fact of any kind with ≥ 80% the same words is a refusal naming it, to `memory_revise` or `memory_verify` / `memory_said`; `distinct=true` stores it anyway.
The dream's own memory fixes and `memory_revise` go round the guard.

**2. Decay by kind.** The half-life by importance is multiplied by the kind's:

| identity | relationship, preference | pattern | procedure | world | context |
|---|---|---|---|---|---|
| ×2 | ×1.5 | ×1 | ×0.75 | ×0.5 | ×0.25 |

Importance 7 `context` halves in about three weeks and fades out in about three months unless used; it used to take over a year.
- **Unconfirmed and unused:** a fact never confirmed, never said by the user (`fact_evidence`), and not recalled within its kind's TTL is archived "unconfirmed and unused for N days", whatever its strength: context 30 days, world 60, procedure 90, pattern 120, preference and relationship 180, identity 365.
- **Alive:** a link to an active life, years or year goal keeps only lasting kinds (identity, preference, relationship, pattern) alive. Context tied to "get fit this year" fades like any other context. Quarter, month and week goals, open tasks and commitments, people and open decisions still hold any kind.

**3. Pins.** At most 20, never `context` (`Memory.assertPinnable`, from `remember` and `memory_pin`). A pinned fact revised keeps its pin outside the cap. Each dream then unpins, at most 15 a night:
- a pinned `context` fact;
- a pin the dream flagged that nobody answered in 14 days (`facts.flagged_at`, the migration to user_version 27; a flag standing at the upgrade starts its grace then);
- while over the cap, the stale pins (not confirmed in 90 days), least important first, until the cap holds.
Unpinning changes nothing else: the fact stays live, fades like any other from then on, the report lists it ("unpinned #N … memory_pin puts it back"), and the change is in the dream's record. A pin confirmed by the user is never unpinned for being over the cap.

**4. Throughput.** The backlog limits, the proportional shrink, stale pins in the batch, notes in the packet, and cross-kind duplicates, as above.

**5. The profile.** Fewer, surer facts, ranked with freshness, and the flagged ones in their own section, as above.

## Friction: the self-improvement loop

**What each dream reads.** Besides the facts, each dream reads the conversation since the last run. A cursor in the state table holds the last message read; a run reads at most the newest 200 messages after it. It looks for friction:

- Justin repeating or re-explaining himself, or saying "no, I meant…";
- a fact he corrected;
- frustration;
- midna answering a different question;
- midna stating something without checking the source;
- the wrong account, inbox or tool;
- a reply far longer than the question needed.

**What it records.** For each friction point: the messages, what happened, the root cause, and a fix. The causes are `missing_context`, `wrong_memory`, `bad_assumption`, `misread_question`, `unverified`, `wrong_tool_or_account`, `too_long` and `other`. The model picks the fix in this order:

1. **memory**: one fact or preference, new, or revising an existing one;
2. **playbook**: a rule in the form "When …, …", kept as a `procedure` fact of importance 8. The context shows these in their own section, "Your playbook", every turn;
3. **prompt**: a change to midna's instructions;
4. **feature**: a tool or capability midna lacks.

**What the dream applies itself.** Memory and playbook fixes only:
- each counts as confirmed by the user's message;
- a pinned target is flagged instead;
- at most 8 a run.

Prompt and feature fixes are **filed** as work for midna's developer: `midna dream`, `GET /v1/dream`, and `memory_dream_report`'s `work` list.

**The `friction` log.** Every entry is kept: found when, its cause and fix, what was done, and its status (`applied`, `filed`, `done`, `declined`, `noted`). A finding that repeats an earlier entry names it (`recurs`). The earlier entry's `recurred` count goes up, the model is asked for a stronger fix, and the report becomes notable for the morning brief.

**Success measure.** Friction per 100 of Justin's messages, this week against the week before. Repeats should fall to zero. Since Dec 8 the headline number is the share of asks done in one go (below).

## Every ask: one prompt, one answer

Justin's order (Dec 8): the dream looks at **every** ask since the last run, not only the ones that went badly, toward "one prompt gets one answer, no clarifications, midna super automatic and super correctly active". Code: `packages/core/src/review.ts`; the two passes in `Assistant.dreamOnce`.

**Asks.** The conversation since the cursor is cut into asks: one of his messages (or a burst of them within 5 minutes, before midna answers) and everything midna said until he wrote again. Code notes what it can see without a model: midna's last word asks him a question; he wrote again within 10 minutes; midna never replied. The ask judged last time comes again at the top of the next run, because only what follows an ask (him asking again) shows it wasn't done; its label is replaced, never counted twice, and its own friction isn't logged twice.

**Labels.** Every ask gets one, kept in `exchanges`:
- `one_go`: midna's reply did it, nothing more was needed from him;
- `aside`: not a request ("ok", thanks): left out of the measure;
- `clarified`: midna asked something back first;
- `redo`: he repeated, rephrased or corrected it;
- `prompted`: he had to ask about something midna should have brought up itself;
- `failed`: the work failed, or no reply came.

Misses get a cause: the friction causes, plus `needless_question`, `incomplete`, `not_proactive` and `silent_failure`.

**Work that failed unsaid.** Code, no model: one-off wakeups that failed, and jobs that failed, timed out, or exited 0 with a log that says otherwise ("Not logged in", "Error: …") since the last run. One counts as told if midna said something about failing within half an hour, or named the work within a day. The rest are listed for the triage; each becomes friction by its ref (`job #12`), with no message needed.

**Two passes, cost-capped.**
1. **Triage** (Sonnet, the same turn as the fact check): labels every ask, logs friction with a fix for each miss it can explain, and marks the ones it can't as `hard`.
2. **The careful look** (Opus, read-only tools, the same 15 tool calls / 10 minutes bound): at most 4 hard asks a run, each in full with the messages before and after, the playbook and the friction log. Its findings replace the triage's for those asks. It runs only while the day's $1.50 (all dreams together) has room; if it can't run or fails, the triage's findings stand and the report says so.

**Fixes.** The friction fixes, plus a fifth:
- **check**: a one-off follow-up wakeup ("Check (from the dream): see that tonight's study round ran; if it didn't, tell Justin why"), 1 hour to a week ahead (12 hours by default), at most 3 a run, created by `dream`.

So the order of preference is memory, playbook, check, prompt, feature. Prompt and feature fixes (a failure that should never be silent, say) are filed for midna's developer as before.

**The number.** The share of his asks done in one go: `one_go` over every label but `aside`. Each report has it for the run, the last 7 days and the 7 before, with the misses listed. The morning brief gets one line on it only when it's worth saying: work failed overnight and nobody told him; the week moved 10 points or more (10 asks or more each week); or the run went badly (under 60% on 5 asks or more).

## Evidence and turn-downs (after gusteau)

Borrowed from gusteau, Justin's taste layer: a preference's strength is counted from what he said, not guessed.

- **Evidence** (`fact_evidence`): each time he says a fact in his own words is one *for*; saying the opposite is one *against*.
  - Support is for minus against. Strength is `lean` at 1, `strong` at 2 (or at 1 with an "always", "never", "hate", "from now on", 항상 or 절대), and `hard` at 4 (`packages/core/src/evidence.ts`).
  - A hard fact is a rule: it shows in "Your playbook" every turn, whatever its kind or importance.
  - Said otherwise until nothing supports it, a fact is flagged with his words for midna to revise. Nothing is removed, and pinned facts are only flagged, as everywhere else.
- **Tools**: `remember` takes `quote`, his words, as the first saying. `memory_said` (id, quote, against?) records it said again or contradicted. `recall` shows "2× for, 1× against", the strength and the last thing he said. The strongest memories show "(said N×)".
- **Turn-downs** (`turned_down`): what midna offered that he turned down, what he said, and what he went with instead. They show every turn under "Tried and turned down", so midna doesn't offer them again. `turned_down retire` with a reason puts one back. This is gusteau's "tried X, said Y, went with Z".
- **The dream feeds both**:
  - A friction finding may carry `quote`, his exact words, and `declined` (`tried`, `instead`).
  - A quote counts only if it appears in one of the messages the finding names; the dream may not put words in his mouth.
  - It backs the fact the fix writes, and goes against the one it revises.
  - A decline with a quote becomes a turn-down.

What we left out of gusteau and mycelium:
- **Scopes and promotion between projects**: midna serves one person.
- **mycelium's re-resolution**: the dream already re-checks facts against the records they came from.

## Running it on demand

- **The command:** `midna dream` runs it now and prints the report and the open work. `midna dream last` shows the last run. Over HTTP it is `POST /v1/dream` and `GET /v1/dream`, for cli, desktop, mobile and host tokens.
- **The tool:** midna's `memory_dream` sets a one-off `memory dream (asked)` wakeup that runs right after the turn, and refuses to set a second while one waits.
- **Concurrency:** a dream already running is joined, never doubled.
- **Incremental:** facts looked at in the last 20 hours are skipped, facts the dream creates count as looked at, and messages before the cursor are never read again. A second run with nothing new makes no model call and costs nothing.
- **The budget:** all dreams in 24 hours may spend $1.50 together. Past it, only the free part runs.

## Measuring fewer hallucinations

- **Error rate on what the dream checks:** archived or revised as wrong, stale or contradicted, divided by reviewed. Each night's batch includes the oldest-reviewed facts, so this samples the whole store. It should fall night over night.
- **Freshness:** the share of live facts verified in the last 30 days, and of the facts recall returned.
- **Corrections by the user:** `memory_revise` and `memory_forget` calls in chat turns over the last 7 days (midna fixing memory after being told it was wrong).

Each dream report carries all three.

## Slice 2 and later

- Look at the host's auto-memory directories (both accounts), import what isn't already a fact through the dream (as unverified, with `evidence: auto-memory <file>`), then turn auto-memory off for brain runs. Ask midna before turning it off.
- Notes: the dream checks facts that copy a note against it, and points to the note.
- The morning brief's line on the dream: tune what counts as notable from a week of reports.
