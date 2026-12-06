# Memory: provenance, one source of truth, and the nightly dream

Status: design note, Dec 6 2026. Slice 1 (provenance + the dream over the facts table) is built; slice 2 (Claude Code's auto-memory) waits on a look at the host's files.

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

Taken: status lives in its table, not in memory (Hermes' routing rule); never delete, archive with a reason; pins are never changed automatically, only flagged; deterministic first, a bounded model pass second; revise rather than append; every fact says where it came from and when it was last checked.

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

Ranking keeps text match first and nudges fresh, verified facts up and old unverified ones down. The context shows each unpinned fact's month and whether it was checked (`#12 (preference, Nov, checked)`). Pinned facts, in the byte-stable system prompt, are unchanged.

## The dream (slice 1)

A `system` wakeup, `memory dream`, at 02:00 in the user's timezone. It replaces the 03:30 `memory maintenance` and does its fading too. It runs whatever the brain, Hermes included.

1. **Deterministic, free:**
   - fade weak facts (as before);
   - exact and near-duplicate unpinned facts (same words after normalizing, or token overlap ≥ 0.85 within a kind): the newest stays and the rest are archived "duplicate of #N".
2. **Pick tonight's batch, capped at 40 facts:**
   - facts linked to something now finished (a task done or cancelled, a commitment kept or dropped, a goal closed, a decision reviewed);
   - facts that read like status or a date ("pending", "tomorrow", "until", a date already past) older than two days;
   - clusters of similar facts (possible contradictions);
   - then the least recently reviewed, so the whole store is covered over the weeks.
3. **One model turn** (Claude Sonnet by default; `memory.dreamModel` overrides). It gets the batch, and for each fact its links with their current rows, the open tasks, commitments, goals and the next two weeks of calendar, and the latest messages that mention it. It sees only read-only tools (recall, history_search, tasks_list, notes_search and the like): the mutating ones aren't served to it. It answers in JSON: for each fact `keep`, `verify` (a source confirms it, cited), `revise` (new wording), `merge` (into another fact), `archive` (stale, done, contradicted) or `flag`, each with a reason and the evidence.
4. **Code applies it, with guards:**
   - a pinned fact is never revised or archived, only flagged;
   - every change keeps the old fact (superseded or archived, with the reason);
   - `verify` needs evidence that names a source;
   - at most 15 archives a night;
   - an unknown id, or an answer that isn't JSON, changes nothing.
5. **Report** to a `dreams` table: counts, each change and why, cost, and whether anything is worth saying. It is notable when a fact of importance 7 or more changed, a pin was flagged, or there were contradictions. The morning brief reads it only then; `memory_dream_report` gives the latest to midna any time.

**Cost:** one model turn on a capped batch, about $0.10–0.25 a night on Sonnet. If a dream costs more than `memory.dreamMaxUsd` (0.50), the next batch is halved. With every model at its limit, only the deterministic part runs.

## Measuring fewer hallucinations

- **Error rate on what the dream checks:** archived or revised as wrong, stale or contradicted, divided by reviewed. Each night's batch includes the oldest-reviewed facts, so this samples the whole store. It should fall night over night.
- **Freshness:** the share of live facts verified in the last 30 days, and of the facts recall returned.
- **Corrections by the user:** `memory_revise` and `memory_forget` calls in chat turns over the last 7 days (midna fixing memory after being told it was wrong).

Each dream report carries all three.

## Slice 2 and later

- Look at the host's auto-memory directories (both accounts), import what isn't already a fact through the dream (as unverified, with `evidence: auto-memory <file>`), then turn auto-memory off for brain runs. Ask midna before turning it off.
- Notes: the dream checks facts that copy a note against it, and points to the note.
- The morning brief's line on the dream: tune what counts as notable from a week of reports.
