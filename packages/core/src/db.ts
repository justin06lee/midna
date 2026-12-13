import { Database } from "bun:sqlite";

/**
 * Migrations run in order, once each; `user_version` records how far a
 * database has come. Append — never edit — so an existing midna.db upgrades
 * cleanly.
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  -- The objective tree. Everything midna does should trace up to one of these.
  CREATE TABLE goals (
    id INTEGER PRIMARY KEY,
    parent_id INTEGER REFERENCES goals(id),
    title TEXT NOT NULL,
    why TEXT,
    horizon TEXT NOT NULL CHECK (horizon IN ('life','years','year','quarter','month','week')),
    success TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','done','abandoned')),
    target_at INTEGER,
    review_every_days INTEGER,
    last_reviewed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- Goals change by renegotiation, never silently: every change has a reason.
  CREATE TABLE goal_changes (
    id INTEGER PRIMARY KEY,
    goal_id INTEGER NOT NULL REFERENCES goals(id),
    change TEXT NOT NULL,
    reason TEXT NOT NULL,
    at INTEGER NOT NULL
  );

  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY,
    goal_id INTEGER REFERENCES goals(id),
    title TEXT NOT NULL,
    notes TEXT,
    status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','doing','waiting','done','dropped')),
    owner TEXT NOT NULL DEFAULT 'user' CHECK (owner IN ('user','midna')),
    priority INTEGER NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 4),
    due_at INTEGER,
    estimate_min INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    done_at INTEGER
  );

  CREATE TABLE people (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    relation TEXT,
    notes TEXT,
    birthday TEXT,
    contact_every_days INTEGER,
    last_contact_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  -- Promises: 'mine' = the user owes someone, 'theirs' = someone owes the user.
  CREATE TABLE commitments (
    id INTEGER PRIMARY KEY,
    direction TEXT NOT NULL CHECK (direction IN ('mine','theirs')),
    person_id INTEGER REFERENCES people(id),
    counterparty TEXT,
    what TEXT NOT NULL,
    due_at INTEGER,
    goal_id INTEGER REFERENCES goals(id),
    source TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dropped')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  );

  -- One merged calendar: midna's own events plus every connected source.
  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    starts_at INTEGER NOT NULL,
    ends_at INTEGER,
    all_day INTEGER NOT NULL DEFAULT 0,
    location TEXT,
    notes TEXT,
    source TEXT NOT NULL DEFAULT 'midna',
    external_id TEXT,
    goal_id INTEGER REFERENCES goals(id),
    status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('tentative','confirmed','cancelled')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (source, external_id)
  );
  CREATE INDEX events_starts ON events(starts_at);

  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    context TEXT,
    options TEXT,
    choice TEXT,
    reasoning TEXT,
    expected TEXT,
    confidence REAL,
    goal_id INTEGER REFERENCES goals(id),
    review_at INTEGER,
    outcome TEXT,
    lesson TEXT,
    decided_at INTEGER,
    reviewed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE notes (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    tags TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tags, content='notes', content_rowid='id');
  CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
    INSERT INTO notes_fts(rowid, title, body, tags) VALUES (new.id, new.title, new.body, new.tags);
  END;
  CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
    INSERT INTO notes_fts(notes_fts, rowid, title, body, tags) VALUES ('delete', old.id, old.title, old.body, old.tags);
  END;
  CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
    INSERT INTO notes_fts(notes_fts, rowid, title, body, tags) VALUES ('delete', old.id, old.title, old.body, old.tags);
    INSERT INTO notes_fts(rowid, title, body, tags) VALUES (new.id, new.title, new.body, new.tags);
  END;

  -- Semantic memory: small claims that decay unless they stay useful.
  CREATE TABLE facts (
    id INTEGER PRIMARY KEY,
    content TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('identity','preference','relationship','pattern','context','procedure','world')),
    importance INTEGER NOT NULL DEFAULT 5 CHECK (importance BETWEEN 1 AND 10),
    pinned INTEGER NOT NULL DEFAULT 0,
    source TEXT,
    superseded_by INTEGER REFERENCES facts(id),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    use_count INTEGER NOT NULL DEFAULT 0,
    archived_at INTEGER,
    archive_reason TEXT
  );
  CREATE VIRTUAL TABLE facts_fts USING fts5(content, content='facts', content_rowid='id');
  CREATE TRIGGER facts_ai AFTER INSERT ON facts BEGIN
    INSERT INTO facts_fts(rowid, content) VALUES (new.id, new.content);
  END;
  CREATE TRIGGER facts_ad AFTER DELETE ON facts BEGIN
    INSERT INTO facts_fts(facts_fts, rowid, content) VALUES ('delete', old.id, old.content);
  END;
  CREATE TRIGGER facts_au AFTER UPDATE OF content ON facts BEGIN
    INSERT INTO facts_fts(facts_fts, rowid, content) VALUES ('delete', old.id, old.content);
    INSERT INTO facts_fts(rowid, content) VALUES (new.id, new.content);
  END;
  -- What a fact is about. A fact tied to something still alive keeps its strength.
  CREATE TABLE fact_links (
    fact_id INTEGER NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
    entity TEXT NOT NULL CHECK (entity IN ('goal','person','task','commitment','decision')),
    entity_id INTEGER NOT NULL,
    PRIMARY KEY (fact_id, entity, entity_id)
  );

  CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    title TEXT,
    brain_model TEXT,
    brain_session TEXT,
    brain_started_at INTEGER,
    brain_turns INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL
  );
  -- The episodic log: every word exchanged, kept, searchable, never loaded whole.
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    role TEXT NOT NULL CHECK (role IN ('user','midna')),
    text TEXT NOT NULL,
    client TEXT,
    seen_by_brain INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX messages_conv ON messages(conversation_id, id);
  CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='id');
  CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
  END;

  CREATE TABLE episodes (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('chat','wakeup')),
    conversation_id TEXT,
    wakeup_id INTEGER,
    model TEXT,
    brain_session TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    cost_usd REAL,
    error TEXT
  );

  -- The audit log: every tool midna ran, always on, in every mode.
  CREATE TABLE actions (
    id INTEGER PRIMARY KEY,
    episode_id INTEGER REFERENCES episodes(id),
    tool TEXT NOT NULL,
    input TEXT,
    at INTEGER NOT NULL
  );

  -- midna's own future: follow-ups it scheduled, rituals, plain reminders.
  CREATE TABLE wakeups (
    id INTEGER PRIMARY KEY,
    due_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    cron TEXT,
    kind TEXT NOT NULL DEFAULT 'followup' CHECK (kind IN ('followup','ritual','reminder','system')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','cancelled','failed')),
    created_by TEXT NOT NULL DEFAULT 'midna',
    created_at INTEGER NOT NULL,
    fired_at INTEGER
  );
  CREATE INDEX wakeups_due ON wakeups(status, due_at);

  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY,
    seq INTEGER UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('message','notification','question')),
    conversation_id TEXT,
    text TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','normal','fyi')),
    options TEXT,
    deliver_after INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    answered_at INTEGER
  );

  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE pairing_codes (code TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
  `,
  // Messages point at what they were delivered as, and at the question they answer,
  // so a client can redraw history with its questions and buttons intact.
  `
  ALTER TABLE messages ADD COLUMN outbox_id INTEGER REFERENCES outbox(id);
  ALTER TABLE messages ADD COLUMN reply_to INTEGER REFERENCES outbox(id);
  `,
  // Images and files sent with messages, kept with the conversation. An
  // attachment belongs to an outbox item (midna said it) or a message (the
  // user said it); a chat episode stages its reply's before the reply exists.
  `
  CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    data BLOB NOT NULL,
    source TEXT,
    episode_id INTEGER REFERENCES episodes(id),
    outbox_id INTEGER REFERENCES outbox(id),
    message_id INTEGER REFERENCES messages(id),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX attachments_outbox ON attachments(outbox_id);
  CREATE INDEX attachments_message ON attachments(message_id);
  CREATE INDEX attachments_episode ON attachments(episode_id);
  `,
  // The sender decides: where each attachment comes in its message, a caption
  // of its own, and whether an image goes as a file.
  `
  ALTER TABLE attachments ADD COLUMN position INTEGER;
  ALTER TABLE attachments ADD COLUMN caption TEXT;
  ALTER TABLE attachments ADD COLUMN kind TEXT CHECK (kind IN ('image','file'));
  `,
  // Events from other programs (ruri, a CI job, …) for midna to hear in the
  // background. Each is delivered by a wakeup; ext_id is the sender's id, so
  // the same event sent twice counts once; subject is what the rate limit
  // counts by within a source (ruri: the project).
  `
  CREATE TABLE inbound_events (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    ext_id TEXT,
    subject TEXT NOT NULL DEFAULT '',
    kind TEXT,
    title TEXT NOT NULL,
    data TEXT,
    wakeup_id INTEGER NOT NULL REFERENCES wakeups(id),
    received_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX inbound_events_ext ON inbound_events(source, ext_id) WHERE ext_id IS NOT NULL;
  CREATE INDEX inbound_events_subject ON inbound_events(source, subject);
  CREATE INDEX inbound_events_wakeup ON inbound_events(wakeup_id);
  `,
  // Device hands: the last hello of each device that offers its hands (state
  // updates folded in), and every command midna had one do — how it was
  // decided, and how it ended. Approvals come with fork 1.
  `
  CREATE TABLE hands_devices (
    device_id TEXT PRIMARY KEY REFERENCES devices(id),
    hello TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL
  );
  CREATE TABLE device_commands (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    episode_id INTEGER REFERENCES episodes(id),
    op TEXT NOT NULL,
    args TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('allowed','approved','denied','refused')),
    decided_by TEXT,
    reason TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    outcome TEXT CHECK (outcome IN ('ok','error','timeout','cancelled','disconnected')),
    summary TEXT,
    error_code TEXT,
    attachments TEXT
  );
  CREATE INDEX device_commands_device ON device_commands(device_id, started_at);
  `,
  // Device hands' approvals: what waited for the user's yes, who answered
  // and where — the first answer wins. "Allow for 10 min" is an answer
  // too: while it is fresh, that device and capability need no yes.
  `
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    capability TEXT NOT NULL,
    op TEXT NOT NULL,
    summary TEXT NOT NULL,
    command_id TEXT NOT NULL,
    episode_id INTEGER REFERENCES episodes(id),
    outbox_id INTEGER REFERENCES outbox(id),
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','allowed','denied','expired','cancelled')),
    answer TEXT CHECK (answer IN ('allow','allow_10_min','deny')),
    answered_by TEXT,
    answered_via TEXT,
    answered_at INTEGER
  );
  CREATE INDEX approvals_grant ON approvals(device_id, capability, answer, answered_at);
  CREATE INDEX approvals_outbox ON approvals(outbox_id);
  ALTER TABLE device_commands ADD COLUMN approval_id TEXT;
  `,
  // Jobs: long work midna started from a turn, run detached so it outlives
  // the turn's process and the daemon's restarts. A wakeup reports how each
  // one ended (none when midna stopped it itself).
  `
  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    label TEXT NOT NULL,
    command TEXT NOT NULL,
    cwd TEXT NOT NULL,
    dir TEXT NOT NULL,
    log_path TEXT NOT NULL,
    result_path TEXT,
    when_done TEXT,
    unit TEXT,
    pid INTEGER,
    pid_started TEXT,
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','done','failed','stopped','timeout')),
    exit_code INTEGER,
    reason TEXT,
    timeout_ms INTEGER NOT NULL,
    episode_id INTEGER REFERENCES episodes(id),
    wakeup_id INTEGER REFERENCES wakeups(id),
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  );
  CREATE INDEX jobs_status ON jobs(status);
  CREATE INDEX jobs_wakeup ON jobs(wakeup_id);
  `,
  // Native replies (a client's "reply to this"): the earlier line a user's message
  // points at, the part of it they highlighted, and what the client knew of
  // a line it couldn't name (JSON). Separate from reply_to, which answers a
  // question.
  `
  ALTER TABLE messages ADD COLUMN in_reply_to INTEGER REFERENCES messages(id);
  ALTER TABLE messages ADD COLUMN reply_quote TEXT;
  ALTER TABLE messages ADD COLUMN reply_fallback TEXT;
  `,
  // What a turn cost. Claude Code (and an ACP agent) reports what its session
  // has cost so far, carried across resumed turns, not the turn's own cost:
  // that running total is kept apart, and cost_usd becomes the turn's own —
  // rows already there too — so sums are true. Plus the turn's tokens.
  `
  ALTER TABLE episodes ADD COLUMN session_cost_usd REAL;
  ALTER TABLE episodes ADD COLUMN input_tokens INTEGER;
  ALTER TABLE episodes ADD COLUMN cache_read_tokens INTEGER;
  ALTER TABLE episodes ADD COLUMN cache_write_tokens INTEGER;
  ALTER TABLE episodes ADD COLUMN output_tokens INTEGER;
  CREATE INDEX episodes_session ON episodes(brain_session, id);
  CREATE INDEX episodes_started ON episodes(started_at);
  UPDATE episodes SET session_cost_usd = cost_usd WHERE cost_usd IS NOT NULL;
  UPDATE episodes SET cost_usd = session_cost_usd - COALESCE(
    (SELECT p.session_cost_usd FROM episodes p
     WHERE p.brain_session = episodes.brain_session AND p.id < episodes.id AND p.session_cost_usd IS NOT NULL
     ORDER BY p.id DESC LIMIT 1), 0)
  WHERE session_cost_usd IS NOT NULL AND brain_session IS NOT NULL;
  -- A total that went down started counting afresh: the turn cost all of it.
  UPDATE episodes SET cost_usd = session_cost_usd WHERE cost_usd < 0;
  `,
  // Follow-ups due within minutes of each other run as one turn: each one that
  // ran in another's turn names it.
  `
  ALTER TABLE wakeups ADD COLUMN joined_to INTEGER REFERENCES wakeups(id);
  `,
  // Push notifications: each phone's Apple push token, kept with the pairing
  // that sent it, and what became of each alert's push.
  `
  CREATE TABLE push_tokens (
    token TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    environment TEXT NOT NULL CHECK (environment IN ('production','development')),
    created_at INTEGER NOT NULL,
    last_ok_at INTEGER,
    last_error TEXT
  );
  CREATE TABLE push_sends (
    outbox_id INTEGER PRIMARY KEY REFERENCES outbox(id),
    state TEXT NOT NULL CHECK (state IN ('pending','sent','failed','none')),
    detail TEXT,
    at INTEGER NOT NULL
  );
  `,
  // Two Claude accounts: the one a Claude turn ran on, so spend is told per
  // account. NULL for other harnesses, and for turns before it was kept.
  `
  ALTER TABLE episodes ADD COLUMN account TEXT;
  `,
  // Where the user is: every fix the phone sends, kept forever, and the saved
  // places it watches. A deleted place is kept (deleted_at) so the fixes taken
  // there keep its name. A phone's location-only token is a device of its
  // own, retired with the phone's pairing (parent_id).
  `
  CREATE TABLE places (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    radius_m REAL NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE UNIQUE INDEX places_name ON places(lower(name)) WHERE deleted_at IS NULL;
  CREATE TABLE location_points (
    id INTEGER PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    at INTEGER NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    accuracy_m REAL,
    altitude_m REAL,
    speed_mps REAL,
    source TEXT NOT NULL CHECK (source IN ('significant','arrive','leave','app')),
    place_id INTEGER REFERENCES places(id),
    received_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX location_points_once ON location_points(device_id, at, source);
  CREATE INDEX location_points_at ON location_points(at);
  ALTER TABLE devices ADD COLUMN parent_id TEXT REFERENCES devices(id);
  `,
  // How many restarts cut a wakeup's turn short, so one whose turn restarts
  // midna can't run again forever.
  `
  ALTER TABLE wakeups ADD COLUMN recoveries INTEGER NOT NULL DEFAULT 0;
  `,
  // Precise location: the phone's background fixes while it moves ("precise")
  // and the one it takes when midna asks ("requested"). SQLite can't change a
  // CHECK, so the table is made again with every fix in it.
  `
  CREATE TABLE location_points_next (
    id INTEGER PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    at INTEGER NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    accuracy_m REAL,
    altitude_m REAL,
    speed_mps REAL,
    source TEXT NOT NULL CHECK (source IN ('precise','significant','arrive','leave','app','requested')),
    place_id INTEGER REFERENCES places(id),
    received_at INTEGER NOT NULL
  );
  INSERT INTO location_points_next SELECT id, device_id, at, lat, lon, accuracy_m, altitude_m, speed_mps, source, place_id, received_at FROM location_points;
  DROP TABLE location_points;
  ALTER TABLE location_points_next RENAME TO location_points;
  CREATE UNIQUE INDEX location_points_once ON location_points(device_id, at, source);
  CREATE INDEX location_points_at ON location_points(at);
  CREATE INDEX location_points_received ON location_points(received_at);
  `,
  // Asks for midna's permission from programs the user runs (ghostly's broker),
  // and what became of each. An approval "for N minutes" is approved_until.
  `
  CREATE TABLE permissions (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    scope TEXT NOT NULL,
    reason TEXT,
    data TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
    decided_by TEXT CHECK (decided_by IN ('midna','user','grant')),
    decision_reason TEXT,
    approved_until INTEGER,
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE INDEX permissions_grant ON permissions(device_id, scope, approved_until);
  `,
  // Alarms midna sets on the user's phone: one-off (at) or recurring (time on
  // the phone's clock, days as a JSON array of ISO weekdays), and what each
  // phone last said iOS holds.
  `
  CREATE TABLE alarms (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    at INTEGER,
    time TEXT,
    days TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((at IS NULL) <> (time IS NULL))
  );
  CREATE TABLE alarm_phones (
    device_id TEXT PRIMARY KEY REFERENCES devices(id),
    authorization TEXT NOT NULL,
    scheduled TEXT NOT NULL,
    problems TEXT NOT NULL,
    reported_at INTEGER NOT NULL
  );
  `,
  // Screen Time: each day the phone reported (minutes in the held apps, shields
  // met) and every lift with its reason. The rules are kept in settings.
  `
  CREATE TABLE focus_days (
    day TEXT PRIMARY KEY,
    minutes INTEGER NOT NULL,
    hits INTEGER NOT NULL,
    reported_at INTEGER NOT NULL
  );
  CREATE TABLE focus_lifts (
    id TEXT PRIMARY KEY,
    minutes INTEGER NOT NULL,
    reason TEXT NOT NULL,
    by TEXT NOT NULL CHECK (by IN ('phone','midna')),
    at INTEGER NOT NULL
  );
  CREATE INDEX focus_lifts_at ON focus_lifts(at);
  `,
  // iMessage delivery: what each outbox item became by iMessage — sent, or
  // failed and handed to the app — and the options a question went with, so
  // a reply of "2" answers it.
  `
  CREATE TABLE imsg_sends (
    outbox_id INTEGER PRIMARY KEY REFERENCES outbox(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('sent','failed')),
    error TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX imsg_sends_at ON imsg_sends(at);
  `,
  // Memory provenance and the nightly dream (docs/memory.md): where a fact
  // came from in words, when a source last confirmed it and which, when the
  // dream last looked at it, and why a pinned one needs the user's eyes.
  // Each dream's run: its counts, every change and why, and its report.
  `
  ALTER TABLE facts ADD COLUMN evidence TEXT;
  ALTER TABLE facts ADD COLUMN verified_at INTEGER;
  ALTER TABLE facts ADD COLUMN verified_by TEXT;
  ALTER TABLE facts ADD COLUMN reviewed_at INTEGER;
  ALTER TABLE facts ADD COLUMN flag TEXT;
  CREATE TABLE dreams (
    id INTEGER PRIMARY KEY,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    episode_id INTEGER REFERENCES episodes(id),
    model TEXT,
    cost_usd REAL,
    stats TEXT,
    changes TEXT,
    report TEXT,
    notable INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );
  CREATE INDEX dreams_started ON dreams(started_at);
  `,
  // The friction log (docs/memory.md): each place the dream found the user
  // had to repeat, correct or re-explain — its messages, the root cause, the
  // fix and what was done about it — and whether it came back since.
  `
  CREATE TABLE friction (
    id INTEGER PRIMARY KEY,
    dream_id INTEGER REFERENCES dreams(id),
    found_at INTEGER NOT NULL,
    message_ids TEXT NOT NULL,
    what TEXT NOT NULL,
    cause TEXT NOT NULL,
    fix_kind TEXT NOT NULL CHECK (fix_kind IN ('memory','playbook','prompt','feature','none')),
    fix TEXT,
    applied TEXT,
    status TEXT NOT NULL CHECK (status IN ('applied','filed','done','declined','noted')),
    recurs_of INTEGER REFERENCES friction(id),
    recurred INTEGER NOT NULL DEFAULT 0,
    last_recurred_at INTEGER
  );
  CREATE INDEX friction_found ON friction(found_at);
  `,
  // The map (docs/location.md): a place gets its kind, notes, who saved it,
  // hours, address, where a search found it, an errand to mention near it,
  // and whether the phone watches it (bookmarks don't count toward iOS's
  // 20). The suggestions midna made from where the user was, and the
  // occasions it was woken for, so the limits hold and nothing repeats.
  `
  ALTER TABLE places ADD COLUMN category TEXT;
  ALTER TABLE places ADD COLUMN notes TEXT;
  ALTER TABLE places ADD COLUMN added_by TEXT NOT NULL DEFAULT 'user';
  ALTER TABLE places ADD COLUMN hours TEXT;
  ALTER TABLE places ADD COLUMN address TEXT;
  ALTER TABLE places ADD COLUMN ext_ref TEXT;
  ALTER TABLE places ADD COLUMN remind TEXT;
  ALTER TABLE places ADD COLUMN watched INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE suggestions (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    ref TEXT,
    text TEXT,
    at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('woke','sent')),
    outbox_id INTEGER
  );
  CREATE INDEX suggestions_at ON suggestions(at);
  `,
  // The day's task list (docs/tasks.md): the day a task is on, and its place
  // in that day's order.
  `
  ALTER TABLE tasks ADD COLUMN day TEXT;
  ALTER TABLE tasks ADD COLUMN position INTEGER;
  CREATE INDEX tasks_day ON tasks(day, position);
  `,
  // Evidence and turn-downs (docs/memory.md, after gusteau): each time the
  // user says a fact in their own words, or says the opposite, kept with the
  // quote, so how strongly a fact holds is counted, not guessed. And what
  // midna offered that they turned down, what they said, and what they went
  // with instead, so it isn't offered again.
  `
  CREATE TABLE fact_evidence (
    id INTEGER PRIMARY KEY,
    fact_id INTEGER NOT NULL REFERENCES facts(id),
    quote TEXT NOT NULL,
    against INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL
  );
  CREATE INDEX fact_evidence_fact ON fact_evidence(fact_id);
  CREATE TABLE turned_down (
    id INTEGER PRIMARY KEY,
    tried TEXT NOT NULL,
    said TEXT NOT NULL,
    instead TEXT,
    at INTEGER NOT NULL,
    retired_at INTEGER,
    retired_why TEXT
  );
  CREATE INDEX turned_down_at ON turned_down(at);
  `,
  // Every ask reviewed (docs/memory.md): each of the user's asks since the
  // last dream, labelled by whether one reply did it — and if not, why —
  // so the share answered in one go can be counted night by night. The
  // friction log takes a fifth fix, a check: a follow-up midna runs later
  // to see that something landed. SQLite can't change a CHECK, so the
  // friction table is made again with every entry in it; its own
  // reference is renamed with it.
  `
  CREATE TABLE friction_next (
    id INTEGER PRIMARY KEY,
    dream_id INTEGER REFERENCES dreams(id),
    found_at INTEGER NOT NULL,
    message_ids TEXT NOT NULL,
    what TEXT NOT NULL,
    cause TEXT NOT NULL,
    fix_kind TEXT NOT NULL CHECK (fix_kind IN ('memory','playbook','check','prompt','feature','none')),
    fix TEXT,
    applied TEXT,
    status TEXT NOT NULL CHECK (status IN ('applied','filed','done','declined','noted')),
    recurs_of INTEGER REFERENCES friction_next(id),
    recurred INTEGER NOT NULL DEFAULT 0,
    last_recurred_at INTEGER
  );
  INSERT INTO friction_next SELECT id, dream_id, found_at, message_ids, what, cause, fix_kind, fix, applied, status, recurs_of, recurred, last_recurred_at FROM friction;
  DROP TABLE friction;
  ALTER TABLE friction_next RENAME TO friction;
  CREATE INDEX friction_found ON friction(found_at);
  CREATE TABLE exchanges (
    id INTEGER PRIMARY KEY,
    first_message INTEGER NOT NULL UNIQUE REFERENCES messages(id),
    last_message INTEGER NOT NULL,
    at INTEGER NOT NULL,
    dream_id INTEGER REFERENCES dreams(id),
    label TEXT NOT NULL CHECK (label IN ('one_go','aside','clarified','redo','prompted','failed')),
    cause TEXT,
    what TEXT,
    hard INTEGER NOT NULL DEFAULT 0,
    friction_id INTEGER REFERENCES friction(id)
  );
  CREATE INDEX exchanges_at ON exchanges(at);
  `,
  // Pin discipline (docs/memory.md): when the dream flagged a fact, so a
  // pinned one left unanswered past its grace is unpinned. A flag already
  // standing starts its grace now.
  `
  ALTER TABLE facts ADD COLUMN flagged_at INTEGER;
  UPDATE facts SET flagged_at = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE flag IS NOT NULL;
  `,
];

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

function migrate(db: Database): void {
  const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}
