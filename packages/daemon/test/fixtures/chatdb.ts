import { Database } from "bun:sqlite";

/**
 * A stand-in for the Mac's ~/Library/Messages/chat.db: the tables and
 * columns midna reads, as macOS 27 has them, and messages of every kind it
 * must keep or skip.
 */

/**
 * The start of a real attributedBody (macOS 27.2, read from charizard's
 * chat.db): typedstream's header, NSAttributedString, NSObject, NSString,
 * then 01 94 84 01 and the '+' before the text's length. Everything after
 * the length is the user's words, so none of it was copied.
 */
export const BODY_HEAD_HEX = "040B73747265616D747970656481E803840140848484124E5341747472696275746564537472696E67008484084E534F626A656374008592848484084E53537472696E67019484012B";
/** What follows a string in a typedstream: its attributes' dictionary (enough of it to make the blob look real). */
const BODY_TAIL_HEX = "86840269490105928484840C4E5344696374696F6E617279009484016901928496961D5F5F6B494D4D657373616765506172744174747269627574654E616D658692848484084E534E756D626572008484074E5356616C7565009484012A84999900868686";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex").toUpperCase();
const bytes = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));

/** An attributedBody carrying `text`, its length written as typedstream writes it: one byte, or 0x81 and two, or 0x82 and four. */
export function attributedBody(text: string): Uint8Array {
  const t = new TextEncoder().encode(text);
  const n = t.length;
  const len = n < 0x80 ? [n] : n <= 0xffff ? [0x81, n & 0xff, n >> 8] : [0x82, n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24];
  return bytes(BODY_HEAD_HEX + hex(Uint8Array.from(len)) + hex(t) + BODY_TAIL_HEX);
}

/** A whole blob, written out once by hand, so a mistake in attributedBody() can't hide one in the decoder: "hello". */
export const HELLO_BODY_HEX = BODY_HEAD_HEX + "05" + "68656C6C6F" + BODY_TAIL_HEX;

/** Nanoseconds since 2001-01-01: 2026-11-29 12:00:00 UTC. */
export const AT = (Date.UTC(2026, 10, 29, 12) - 978_307_200_000) * 1_000_000;

export const JUSTIN_PHONE = "+821012345678";
export const JUSTIN_EMAIL = "justin@example.com";
export const LONG = "This one is long enough that typedstream writes its length in two bytes: ".repeat(3).trim();

/** The fixture database, in memory. Message ROWIDs 1–11; the user's own, in order: 1, 2, 3, 8, 9, 11. */
export function chatDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE, id TEXT NOT NULL, country TEXT, service TEXT NOT NULL, uncanonicalized_id TEXT, person_centric_id TEXT, UNIQUE (id, service));
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, handle_id INTEGER DEFAULT 0, attributedBody BLOB,
      service TEXT, account TEXT, date INTEGER, is_from_me INTEGER DEFAULT 0, cache_has_attachments INTEGER DEFAULT 0, cache_roomnames TEXT,
      item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, associated_message_guid TEXT, destination_caller_id TEXT);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER DEFAULT 0);
    CREATE TABLE message_attachment_join (message_id INTEGER REFERENCES message (ROWID) ON DELETE CASCADE, attachment_id INTEGER REFERENCES attachment (ROWID) ON DELETE CASCADE, UNIQUE(message_id, attachment_id));
    INSERT INTO handle (ROWID, id, service) VALUES (1, '${JUSTIN_PHONE}', 'iMessage'), (2, 'someone@else.com', 'iMessage'), (3, '${JUSTIN_EMAIL}', 'iMessage'), (4, '${JUSTIN_PHONE}', 'SMS');
  `);
  const add = db.query(
    `INSERT INTO message (ROWID, guid, text, handle_id, attributedBody, service, date, is_from_me, cache_has_attachments, cache_roomnames, item_type, associated_message_type)
     VALUES ($id, $guid, $text, $handle, $body, 'iMessage', $date, $me, $files, $room, $item, $assoc)`,
  );
  const m = (id: number, o: { text?: string | null; body?: Uint8Array | null; handle?: number; me?: 0 | 1; files?: 0 | 1; room?: string | null; item?: number; assoc?: number }) =>
    add.run({ id, guid: `G-${id}`, text: o.text ?? null, handle: o.handle ?? 1, body: o.body ?? null, date: AT + id * 1_000_000_000, me: o.me ?? 0, files: o.files ?? 0, room: o.room ?? null, item: o.item ?? 0, assoc: o.assoc ?? 0 });
  m(1, { text: "hey midna", body: attributedBody("hey midna") });
  m(2, { text: null, body: bytes(HELLO_BODY_HEX) });
  m(3, { text: "", body: attributedBody(LONG) });
  m(4, { text: "not the user", handle: 2 });
  m(5, { text: "midna's own send", me: 1 });
  m(6, { text: "Loved “hey midna”", assoc: 2000 });
  m(7, { text: "in a group", room: "chat9876" });
  m(8, { text: null, body: attributedBody("2 🙂 한국어도"), handle: 3 });
  m(9, { text: "￼", files: 1 });
  m(10, { text: "a group renamed", item: 2 });
  m(11, { text: "by SMS from another handle row", handle: 4 });
  db.exec(`
    INSERT INTO attachment (ROWID, guid, filename, mime_type, transfer_name) VALUES (1, 'A-1', '~/Library/Messages/Attachments/ab/11/A-1/IMG_0001.jpeg', 'image/jpeg', 'IMG_0001.jpeg');
    INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (9, 1);
  `);
  return db;
}
