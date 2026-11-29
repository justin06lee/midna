import type { Database } from "bun:sqlite";

/** A question sent by iMessage stays answerable by number this long. */
export const CARD_OPEN_MS = 24 * 60 * 60_000;

/** A question midna sent by iMessage that nobody has answered yet. */
export interface ImsgCard {
  outboxId: number;
  options: string[];
  sentAt: number;
}

/**
 * iMessage delivery's records (sending is the daemon's): what each outbox
 * item became, and so which question a bare "2" answers. The cursor into the
 * Mac's chat.db is midna's bookkeeping, kept in settings (Store.state).
 */
export class Imsg {
  constructor(private readonly db: Database) {}

  record(outboxId: number, state: "sent" | "failed", error: string | null = null, now = Date.now()): void {
    this.db
      .query("INSERT INTO imsg_sends (outbox_id, state, error, at) VALUES ($id, $s, $e, $now) ON CONFLICT(outbox_id) DO UPDATE SET state = $s, error = $e, at = $now")
      .run({ id: outboxId, s: state, e: error, now });
  }

  outcome(outboxId: number): { state: "sent" | "failed"; error: string | null; at: number } | null {
    return this.db.query("SELECT state, error, at FROM imsg_sends WHERE outbox_id = $id").get({ id: outboxId }) as { state: "sent" | "failed"; error: string | null; at: number } | null;
  }

  /** The latest question that went by iMessage, is still unanswered and isn't older than CARD_OPEN_MS: the one a numbered reply answers. */
  openCard(now = Date.now()): ImsgCard | null {
    const r = this.db
      .query(
        `SELECT o.id, o.options, s.at FROM imsg_sends s JOIN outbox o ON o.id = s.outbox_id
         WHERE s.state = 'sent' AND o.kind = 'question' AND o.options IS NOT NULL AND o.answered_at IS NULL AND s.at >= $since
         ORDER BY s.at DESC, o.id DESC LIMIT 1`,
      )
      .get({ since: now - CARD_OPEN_MS }) as { id: number; options: string; at: number } | null;
    return r ? { outboxId: r.id, options: JSON.parse(r.options) as string[], sentAt: r.at } : null;
  }
}
