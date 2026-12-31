import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { DurableEvent } from './protocol.ts';

interface PollVote {
  sender: string;
  ts: number;
  voteId: string;
  selected: number[];
}

export interface SendAttempt {
  account: string;
  chat: string;
  clientId: string;
  id: string;
  fingerprint: string;
  ts: number;
  state: 'pending' | 'confirmed' | 'refused';
  error: string | null;
  /** Poll message secret / other opaque per-attempt data, never resent as content. */
  secret: string | null;
  /** Non-resendable delivery metadata (for example a Status Story snapshot). */
  result: string | null;
}

/**
 * Bridge-side state: events the app has not confirmed yet, and the original
 * encoded messages, which replies, downloads and WhatsApp's retry requests need.
 */
export class Store {
  /** Names this numbering of events. A new file means a new numbering. */
  readonly id: string;
  #db: DatabaseSync;
  #push; #ack; #pending; #putRaw; #getRaw; #getRawAny; #putAlias; #getAlias; #last; #putVote; #votes;
  #deadline; #expired;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    // The reservation must reach disk before a send can leave the process.
    this.#db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -1024;
      CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS raw (chat TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (chat, id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS raw_id ON raw (id);
      CREATE INDEX IF NOT EXISTS raw_ts ON raw (chat, ts);
      CREATE TABLE IF NOT EXISTS raw_stars (chat TEXT NOT NULL, id TEXT NOT NULL, starred INTEGER NOT NULL, PRIMARY KEY(chat,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS cleared_messages (chat TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(chat,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS deadlines (chat TEXT NOT NULL, id TEXT NOT NULL, due INTEGER NOT NULL, PRIMARY KEY(chat,id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS deadlines_due ON deadlines(due);
      CREATE TABLE IF NOT EXISTS expired_messages (chat TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(chat,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS identity (id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS done (task TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS expiry (chat TEXT PRIMARY KEY, seconds INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS members (chat TEXT PRIMARY KEY, digest TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS alias (lid TEXT PRIMARY KEY, pn TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS blocked_quotes (chat TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (chat, id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS chat_locks (chat TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS favorite_chats (
        account TEXT PRIMARY KEY, ids TEXT NOT NULL, usable INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS motion_children (
        chat TEXT NOT NULL, child TEXT NOT NULL, parent TEXT NOT NULL, body BLOB NOT NULL,
        PRIMARY KEY (chat, child)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS motion_parent ON motion_children(chat, parent);
      CREATE TABLE IF NOT EXISTS motion_removed (chat TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(chat,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS poll_votes (
        chat TEXT NOT NULL, id TEXT NOT NULL, sender TEXT NOT NULL,
        ts INTEGER NOT NULL, vote_id TEXT NOT NULL, selected TEXT NOT NULL,
        PRIMARY KEY (chat, id, sender)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS send_attempts (
        account TEXT NOT NULL, chat TEXT NOT NULL, client_id TEXT NOT NULL, wire_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL, ts INTEGER NOT NULL, state TEXT NOT NULL, error TEXT,
        secret TEXT, result TEXT,
        PRIMARY KEY (account, chat, client_id), UNIQUE (account, chat, wire_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS scheduled_cache (
        cache_key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS scheduled_cache_expiry ON scheduled_cache(expires_at);`);
    // Existing stores opened by an earlier bridge keep their attempts.
    const attemptColumns = new Set((this.#db.prepare('PRAGMA table_info(send_attempts)').all() as { name: string }[]).map(row => row.name));
    if (!attemptColumns.has('secret')) this.#db.exec('ALTER TABLE send_attempts ADD COLUMN secret TEXT');
    if (!attemptColumns.has('result')) this.#db.exec('ALTER TABLE send_attempts ADD COLUMN result TEXT');
    if (!this.#db.prepare('SELECT id FROM identity').get()) this.#db.prepare('INSERT INTO identity VALUES (?)').run(randomUUID());
    this.id = (this.#db.prepare('SELECT id FROM identity').get() as { id: string }).id;
    const p = (sql: string) => this.#db.prepare(sql);
    this.#push = p('INSERT INTO outbox (body) VALUES (?)');
    this.#ack = p('DELETE FROM outbox WHERE seq <= ?');
    this.#pending = p('SELECT seq, body FROM outbox WHERE seq > ? ORDER BY seq LIMIT 50');
    this.#deadline = p('SELECT due FROM deadlines WHERE chat=? AND id=?');
    this.#expired = p('SELECT 1 FROM expired_messages WHERE chat=? AND id=?');
    this.#putRaw = p('INSERT INTO raw (chat, id, ts, body) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET body = excluded.body, ts = excluded.ts');
    this.#getRaw = p('SELECT body FROM raw WHERE chat = ? AND id = ?');
    // A retry may use a phone JID for an earlier LID. Never cross chat
    // boundaries simply because another sender supplied the same message ID.
    this.#getRawAny = p('SELECT r.body FROM raw r JOIN alias a ON a.lid=r.chat WHERE r.id=? AND a.pn=? LIMIT 1');
    this.#putAlias = p('INSERT INTO alias VALUES (?, ?) ON CONFLICT DO UPDATE SET pn = excluded.pn WHERE pn <> excluded.pn');
    this.#getAlias = p('SELECT pn FROM alias WHERE lid = ?');
    this.#last = p('SELECT body FROM raw WHERE chat = ? ORDER BY ts DESC LIMIT 50');
    this.#putVote = p(`INSERT INTO poll_votes VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET ts = excluded.ts, vote_id = excluded.vote_id, selected = excluded.selected
      WHERE (excluded.ts, excluded.vote_id) > (poll_votes.ts, poll_votes.vote_id)`);
    this.#votes = p('SELECT sender, selected FROM poll_votes WHERE chat = ? AND id = ? ORDER BY ts DESC, vote_id DESC');
  }

  #tx = 0;
  transaction<T>(run: () => T): T {
    if (this.#tx > 0) {
      const savepoint = `sp_${this.#tx}`;
      this.#db.exec(`SAVEPOINT ${savepoint}`);
      this.#tx++;
      try {
        const out = run();
        this.#db.exec(`RELEASE ${savepoint}`);
        return out;
      } catch (e) {
        this.#db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
        throw e;
      } finally {
        this.#tx--;
      }
    }
    this.#db.exec('BEGIN IMMEDIATE');
    this.#tx++;
    try {
      const out = run();
      this.#db.exec('COMMIT');
      return out;
    } catch (e) {
      this.#db.exec('ROLLBACK');
      throw e;
    } finally {
      this.#tx--;
    }
  }

  push(event: DurableEvent): number { return Number(this.#push.run(JSON.stringify(event)).lastInsertRowid) }
  ack(seq: number) { this.#ack.run(seq) }

  /** Keep only the identity, request digest and delivery evidence, never a resendable payload. */
  sendAttempt(account: string, chat: string, value: string, key: 'client_id' | 'wire_id' = 'client_id'): SendAttempt | undefined {
    const query = this.#db.prepare(`SELECT account, chat, client_id AS clientId, wire_id AS id, fingerprint, ts, state, error, secret, result
      FROM send_attempts WHERE (account = ? OR account IN (SELECT lid FROM alias WHERE pn = ?) OR account IN (SELECT pn FROM alias WHERE lid = ?))
      AND (chat = ? OR chat IN (SELECT lid FROM alias WHERE pn = ?) OR chat IN (SELECT pn FROM alias WHERE lid = ?)) AND ${key} = ?
      ORDER BY (account = ?) DESC, (chat = ?) DESC LIMIT 1`);
    return query.get(account, account, account, chat, chat, chat, value, account, chat) as SendAttempt | undefined;
  }

  /** Commit before the socket can write. An interrupted pending attempt is never sent again. */
  beginSend(
    account: string,
    chat: string,
    clientId: string,
    id: string,
    fingerprint: string,
    ts: number,
    extra: { secret?: string | null; result?: string | null } = {},
  ): { attempt: SendAttempt; started: boolean } {
    return this.transaction(() => {
      const existing = this.sendAttempt(account, chat, clientId) ?? this.sendAttempt(account, chat, id, 'wire_id');
      if (existing) {
        if (existing.clientId !== clientId || existing.fingerprint !== fingerprint) throw new Error('Client message ID already used');
        return { attempt: existing, started: false };
      }
      const secret = extra.secret ?? null;
      const result = extra.result ?? null;
      this.#db.prepare(`INSERT INTO send_attempts
        (account, chat, client_id, wire_id, fingerprint, ts, state, error, secret, result)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`)
        .run(account, chat, clientId, id, fingerprint, ts, secret, result);
      return {
        attempt: { account, chat, clientId, id, fingerprint, ts, state: 'pending', error: null, secret, result },
        started: true,
      };
    });
  }

  decideSend(attempt: SendAttempt, error?: string, ts?: number): boolean {
    // Positive evidence wins over a late negative update.
    return !!this.#db.prepare(`UPDATE send_attempts SET state = ?, error = ?, ts = COALESCE(?, ts)
      WHERE account = ? AND chat = ? AND client_id = ? AND (state = 'pending' OR (state = 'refused' AND ? IS NULL))`)
      .run(error === undefined ? 'confirmed' : 'refused', error ?? null, ts ?? null,
        attempt.account, attempt.chat, attempt.clientId, error ?? null).changes;
  }

  setSendTimestamp(attempt: SendAttempt, ts: number) {
    this.#db.prepare('UPDATE send_attempts SET ts = ? WHERE account = ? AND chat = ? AND client_id = ?')
      .run(ts, attempt.account, attempt.chat, attempt.clientId);
  }

  /** Keep lock evidence independently of the outbox acknowledgement. */
  rememberChatLock(chat: string): boolean {
    return Number(this.#db.prepare('INSERT OR IGNORE INTO chat_locks VALUES (?)').run(chat).changes) > 0;
  }

  hasChatLock(chat: string): boolean {
    return !!this.#db.prepare('SELECT 1 FROM chat_locks WHERE chat = ?').get(chat);
  }

  lockedChats(): string[] {
    const rows = this.#db.prepare(`
      SELECT chat FROM chat_locks
      UNION SELECT pn FROM alias JOIN chat_locks ON lid = chat
      UNION SELECT lid FROM alias JOIN chat_locks ON pn = chat
      ORDER BY 1
    `).all() as { chat: string }[];
    return rows.map(row => row.chat);
  }

  /** An interrupted bridge may have advanced app-state before saving the corresponding event. */
  beginFavoriteSession() {
    this.transaction(() => {
      if (this.isDone('favorites-session-open')) {
        this.#db.exec('UPDATE favorite_chats SET usable = 0');
      }
      this.setDone('favorites-session-open');
    });
  }

  endFavoriteSession() {
    this.#db.prepare('DELETE FROM done WHERE task = ?').run('favorites-session-open');
  }

  hasFavoriteSnapshots(): boolean {
    return !!this.#db.prepare('SELECT 1 FROM favorite_chats LIMIT 1').get();
  }

  chatFavorites(account: string): string[] | undefined {
    const row = this.#db.prepare('SELECT ids FROM favorite_chats WHERE account = ? AND usable = 1')
      .get(account) as { ids: string } | undefined;
    return row && JSON.parse(row.ids);
  }

  invalidateChatFavorites(account: string) {
    this.#db.prepare('UPDATE favorite_chats SET usable = 0 WHERE account = ?').run(account);
  }

  saveChatFavorites(account: string, ids: string[]) {
    this.transaction(() => {
      this.#db.prepare(`INSERT INTO favorite_chats VALUES (?, ?, 1)
        ON CONFLICT(account) DO UPDATE SET ids = excluded.ids, usable = 1`)
        .run(account, JSON.stringify(ids));
      this.push({ event: 'favoriteChats', account, ids });
    });
  }

  /** Check for prior account data without reading any message bodies. */
  hasHistory(): boolean {
    return !!this.#db.prepare('SELECT 1 FROM outbox UNION ALL SELECT 1 FROM raw LIMIT 1').get();
  }

  pending(after: number): (DurableEvent & { seq: number })[] {
    return Array.from(this.pendingEvents(after));
  }

  /** Decode one unconfirmed event at a time, even for pages full of thumbnails. */
  *pendingEvents(after: number): Generator<DurableEvent & { seq: number }> {
    const now = Math.floor(Date.now() / 1000);
    for (const { seq, body } of this.#pending.iterate(after) as Iterable<{ seq: number; body: string }>) {
      const event: DurableEvent = JSON.parse(body);
      if (event.event === 'messages') {
        event.messages = event.messages.filter(row => !this.isExpired(row.chat, row.id, now));
        for (const row of event.messages) {
          if (row.quote && this.isExpired(row.chat, row.quote.id, now)) row.quote.text = 'Message';
        }
      } else if (event.event === 'edit' && this.isExpired(event.chat, event.id, now)) {
        yield { event: 'delete', chat: event.chat, id: event.id, seq };
        continue;
      }
      yield { ...event, seq };
    }
  }

  putRaw(chat: string, id: string, ts: number, body: Uint8Array) { this.#putRaw.run(chat, id, ts, body) }
  /** Seed verified imported history without overwriting existing raw or changing any other table. */
  seedRaw(rows: readonly { chat: string; id: string; ts: number; body: Uint8Array }[]): { inserted: number; skipped: number } {
    if (!rows.length) return { inserted: 0, skipped: 0 };
    const insert = this.#db.prepare('INSERT OR IGNORE INTO raw (chat, id, ts, body) VALUES (?, ?, ?, ?)');
    return this.transaction(() => {
      let inserted = 0;
      for (const row of rows) inserted += Number(insert.run(row.chat, row.id, row.ts, row.body).changes);
      return { inserted, skipped: rows.length - inserted };
    });
  }
  setRawStar(chat: string, id: string, starred: boolean) {
    this.#db.prepare('INSERT INTO raw_stars VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET starred = excluded.starred')
      .run(chat, id, Number(starred));
  }
  rawStar(chat: string, id: string): boolean | undefined {
    const row = this.#db.prepare('SELECT starred FROM raw_stars WHERE chat=? AND id=?').get(chat, id);
    return row && row.starred === 1;
  }
  isCleared(chat: string, id: string): boolean {
    return !!this.#db.prepare('SELECT 1 FROM cleared_messages WHERE chat=? AND id=?').get(chat, id);
  }
  clearMessage(chat: string, id: string) {
    this.#db.prepare('INSERT OR IGNORE INTO cleared_messages VALUES (?, ?)').run(chat, id);
    this.#db.prepare('DELETE FROM raw_stars WHERE chat=? AND id=?').run(chat, id);
    this.dropMessage(chat, id);
  }
  scheduleExpiry(chat: string, id: string, due: number) {
    this.#db.prepare('INSERT INTO deadlines VALUES (?,?,?) ON CONFLICT DO UPDATE SET due=min(due,excluded.due)').run(chat,id,due);
  }
  deadline(chat: string, id: string): number | undefined {
    const row = this.#deadline.get(chat, id) as { due: number } | undefined;
    return row?.due;
  }
  cancelExpiry(chat: string, id: string) {
    this.#db.prepare('DELETE FROM deadlines WHERE chat=? AND id=?').run(chat, id);
  }
  isExpired(chat: string, id: string, now: number): boolean {
    const canonical = this.alias(chat) ?? chat;
    if ((this.deadline(canonical, id) ?? Infinity) <= now) return true;
    return !!this.#expired.get(canonical, id);
  }
  expireMessage(chat: string, id: string) {
    this.transaction(() => {
      const marked = this.#db.prepare('INSERT OR IGNORE INTO expired_messages VALUES (?,?)').run(chat, id).changes;
      this.dropMessage(chat, id);
      if (marked) this.push({ event: 'delete', chat, id });
    });
  }
  expire(now: number, resolve: (chat: string) => string) {
    const due = this.#db.prepare('SELECT chat,id FROM deadlines WHERE due<=? LIMIT 500').all(now) as {chat:string;id:string}[];
    if (!due.length) return false;
    this.transaction(() => {
      for (const {chat,id} of due) {
        const canonical = resolve(chat);
        if (chat !== canonical) this.dropMessage(chat, id);
        this.expireMessage(canonical, id);
      }
    });
    return true;
  }
  getRaw(chat: string, id: string): Uint8Array | undefined {
    const row = (this.#getRaw.get(chat, id) ?? this.#getRawAny.get(id, chat)) as { body: Uint8Array } | undefined;
    return row?.body;
  }
  /** Keep a quote blocked even if the original is still cached or replayed in history. */
  blockQuote(chat: string, id: string) {
    this.#db.prepare('INSERT OR IGNORE INTO blocked_quotes VALUES (?, ?)').run(chat, id);
  }
  isQuoteBlocked(chat: string, id: string): boolean {
    return !!this.#db.prepare('SELECT 1 FROM blocked_quotes WHERE chat = ? AND id = ?').get(chat, id);
  }
  isMotionRemoved(chat: string, id: string): boolean {
    return !!this.#db.prepare('SELECT 1 FROM motion_removed WHERE chat=? AND id=?').get(chat, id);
  }
  /** Hidden children never enter the ordinary raw store. Replays cannot
   * replace an association or undo a known removal. */
  putMotionChild(chat: string, parent: string, child: string, body: Uint8Array): boolean {
    if (this.isMotionRemoved(chat, parent) || this.isMotionRemoved(chat, child)) return false;
    return !!this.#db.prepare('INSERT OR IGNORE INTO motion_children VALUES (?,?,?,?)').run(chat, child, parent, body).changes;
  }
  motionChildren(chat: string, parent: string): { child: string; body: Uint8Array }[] {
    return this.#db.prepare('SELECT child, body FROM motion_children WHERE chat=? AND parent=? ORDER BY child LIMIT 17')
      .all(chat, parent) as { child: string; body: Uint8Array }[];
  }
  /** Migration only: hide a previously exposed child without discarding its deadline. */
  hideMotionRaw(chat: string, child: string) {
    this.#db.prepare('DELETE FROM raw WHERE chat=? AND id=?').run(chat, child);
  }
  dropMotion(chat: string, id: string) {
    const tombstone = this.#db.prepare('INSERT OR IGNORE INTO motion_removed VALUES (?,?)');
    tombstone.run(chat, id);
    const rows = this.#db.prepare('SELECT child,parent FROM motion_children WHERE chat=? AND (child=? OR parent=?)')
      .all(chat, id, id) as { child: string; parent: string }[];
    this.#db.prepare('DELETE FROM motion_children WHERE chat=? AND (child=? OR parent=?)').run(chat, id, id);
    for (const row of rows) tombstone.run(chat, row.child);
    for (const parent of new Set(rows.map(row => row.parent))) this.push({ event: 'motionChanged', chat, id: parent });
  }
  putPollVote(chat: string, id: string, { sender, ts, voteId, selected }: PollVote): boolean {
    return !!this.#putVote.run(chat, id, sender, ts, voteId, JSON.stringify(selected)).changes;
  }
  /** Newest first, so the caller can collapse voters whose identities have since merged. */
  pollVotes(chat: string, id: string): { sender: string; selected: number[] }[] {
    const rows = this.#votes.all(chat, id) as { sender: string; selected: string }[];
    return rows.map(({ sender, selected }) => ({ sender, selected: JSON.parse(selected) as number[] }));
  }
  dropMessage(chat: string, id: string) {
    this.dropMotion(chat, id);
    this.#db.prepare('DELETE FROM poll_votes WHERE chat=? AND id=?').run(chat, id);
    this.#db.prepare('DELETE FROM deadlines WHERE chat=? AND id=?').run(chat, id);
    this.#db.prepare('DELETE FROM raw WHERE chat=? AND id=?').run(chat, id);
  }
  /** The newest messages of a chat, newest first. */
  lastRaw(chat: string): Uint8Array[] { return (this.#last.all(chat) as { body: Uint8Array }[]).map(r => r.body) }

  /** One-time work already finished for this account. */
  isDone(task: string): boolean { return !!this.#db.prepare('SELECT 1 FROM done WHERE task = ?').get(task) }
  setDone(task: string) { this.#db.prepare('INSERT OR IGNORE INTO done VALUES (?)').run(task) }
  /** Stored messages of every one-to-one chat. */
  *directRaw(): Generator<{ chat: string; body: Uint8Array }> {
    yield* this.#db.prepare("SELECT chat, body FROM raw WHERE chat NOT LIKE '%@g.us' ORDER BY ts").iterate() as Iterable<{ chat: string; body: Uint8Array }>;
  }

  /** Every stored message, a page at a time so that other work gets a turn. */
  rawAfter(chat: string, id: string, limit: number): { chat: string; id: string; ts: number; body: Uint8Array }[] {
    return this.#db.prepare('SELECT chat, id, ts, body FROM raw WHERE (chat, id) > (?, ?) ORDER BY chat, id LIMIT ?').all(chat, id, limit) as { chat: string; id: string; ts: number; body: Uint8Array }[];
  }
  dropRaw(chat: string) {
    this.#db.prepare('INSERT OR IGNORE INTO motion_removed SELECT chat,id FROM raw WHERE chat=?').run(chat);
    this.#db.prepare('INSERT OR IGNORE INTO motion_removed SELECT chat,child FROM motion_children WHERE chat=?').run(chat);
    this.#db.prepare('INSERT OR IGNORE INTO motion_removed SELECT chat,parent FROM motion_children WHERE chat=?').run(chat);
    const parents = this.#db.prepare('SELECT DISTINCT parent FROM motion_children WHERE chat=?').all(chat) as { parent: string }[];
    this.#db.prepare('DELETE FROM motion_children WHERE chat=?').run(chat);
    for (const { parent } of parents) this.push({ event: 'motionChanged', chat, id: parent });
    this.#db.prepare('DELETE FROM blocked_quotes WHERE chat = ?').run(chat);
    this.#db.prepare('DELETE FROM poll_votes WHERE chat = ?').run(chat);
    this.#db.prepare('DELETE FROM deadlines WHERE chat = ?').run(chat);
    this.#db.prepare('DELETE FROM raw_stars WHERE chat = ?').run(chat);
    this.#db.prepare('DELETE FROM raw WHERE chat = ?').run(chat);
  }

  /** How long messages last in a chat. What we send there has to say so too. */
  expiry(chat: string): number { return (this.#db.prepare('SELECT seconds FROM expiry WHERE chat = ?').get(chat) as { seconds: number } | undefined)?.seconds ?? 0 }
  /** Returns true when that changed. */
  setExpiry(chat: string, seconds: number): boolean {
    if (this.expiry(chat) === seconds) return false;
    this.#db.prepare('INSERT INTO expiry VALUES (?, ?) ON CONFLICT DO UPDATE SET seconds = excluded.seconds').run(chat, seconds);
    return true;
  }

  /** Returns true when the group's members are not the ones the app was told. */
  setMembers(chat: string, digest: string): boolean {
    const sql = 'INSERT INTO members VALUES (?, ?) ON CONFLICT DO UPDATE SET digest = excluded.digest WHERE digest <> excluded.digest';
    return Number(this.#db.prepare(sql).run(chat, digest).changes) > 0;
  }

  /** Returns true when this mapping is new. */
  putAlias(lid: string, pn: string): boolean {
    return this.transaction(() => {
      const moved = Number(this.#putAlias.run(lid, pn).changes) > 0;
      if (moved) {
        for (const table of ['raw', 'expiry', 'blocked_quotes']) this.#db.prepare(`UPDATE OR REPLACE ${table} SET chat = ? WHERE chat = ?`).run(pn, lid);
        this.#db.prepare(`INSERT INTO raw_stars SELECT ?,id,starred FROM raw_stars WHERE chat=?
          ON CONFLICT DO UPDATE SET starred=max(starred,excluded.starred)`).run(pn, lid);
        this.#db.prepare('DELETE FROM raw_stars WHERE chat=?').run(lid);
        this.#db.prepare('INSERT OR IGNORE INTO cleared_messages SELECT ?,id FROM cleared_messages WHERE chat=?').run(pn, lid);
        this.#db.prepare('DELETE FROM cleared_messages WHERE chat=?').run(lid);
        this.#db.prepare('DELETE FROM raw WHERE chat=? AND id IN (SELECT id FROM cleared_messages WHERE chat=?)').run(pn, pn);
        this.#db.prepare(`INSERT INTO deadlines SELECT ?, id, due FROM deadlines WHERE chat=?
          ON CONFLICT DO UPDATE SET due=min(due,excluded.due)`).run(pn, lid);
        this.#db.prepare('DELETE FROM deadlines WHERE chat=?').run(lid);
        this.#db.prepare('INSERT OR IGNORE INTO expired_messages SELECT ?, id FROM expired_messages WHERE chat=?').run(pn, lid);
        this.#db.prepare('DELETE FROM expired_messages WHERE chat=?').run(lid);
        this.#db.prepare('INSERT OR IGNORE INTO motion_removed SELECT ?,id FROM motion_removed WHERE chat=?').run(pn, lid);
        this.#db.prepare('DELETE FROM motion_removed WHERE chat=?').run(lid);
        this.#db.prepare('INSERT OR IGNORE INTO motion_children SELECT ?,child,parent,body FROM motion_children WHERE chat=?').run(pn, lid);
        this.#db.prepare('DELETE FROM motion_children WHERE chat=?').run(lid);
        this.#db.prepare(`DELETE FROM motion_children WHERE chat=? AND EXISTS
          (SELECT 1 FROM motion_removed WHERE chat=motion_children.chat AND id IN (motion_children.child,motion_children.parent))`).run(pn);
        // A fresh alias may connect old raw rows to a tombstone filed under
        // the other identity. Remove those rows as well as blocking delivery.
        this.#db.prepare('DELETE FROM raw WHERE chat=? AND id IN (SELECT id FROM expired_messages WHERE chat=?)').run(pn, pn);
        this.#db.prepare(`INSERT INTO poll_votes SELECT ?, id, sender, ts, vote_id, selected FROM poll_votes WHERE chat = ?
          ON CONFLICT DO UPDATE SET ts = excluded.ts, vote_id = excluded.vote_id, selected = excluded.selected
          WHERE (excluded.ts, excluded.vote_id) > (poll_votes.ts, poll_votes.vote_id)`).run(pn, lid);
        this.#db.prepare('DELETE FROM poll_votes WHERE chat = ?').run(lid);
      }
      return moved;
    });
  }
  alias(lid: string): string | undefined { return (this.#getAlias.get(lid) as { pn: string } | undefined)?.pn }

  /** Persisted Baileys scheduled-message state, kept out of plain logs and raw content. */
  getScheduledCache(key: string, now: number): string | undefined {
    const row = this.#db.prepare('SELECT value, expires_at FROM scheduled_cache WHERE cache_key = ?')
      .get(key) as { value: string; expires_at: number } | undefined;
    if (!row) return undefined;
    if (row.expires_at <= now) {
      this.deleteScheduledCache(key);
      return undefined;
    }
    return row.value;
  }
  setScheduledCache(key: string, value: string, expiresAt: number, now: number, maxRows: number) {
    this.transaction(() => {
      this.#db.prepare('DELETE FROM scheduled_cache WHERE expires_at <= ?').run(now);
      this.#db.prepare(`INSERT INTO scheduled_cache VALUES (?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
        .run(key, value, expiresAt);
      const { count } = this.#db.prepare('SELECT count(*) AS count FROM scheduled_cache').get() as { count: number };
      if (count > maxRows) {
        this.#db.prepare(`DELETE FROM scheduled_cache WHERE cache_key IN
          (SELECT cache_key FROM scheduled_cache ORDER BY expires_at ASC, cache_key ASC LIMIT ?)`)
          .run(count - maxRows);
      }
    });
  }
  deleteScheduledCache(key: string) {
    this.#db.prepare('DELETE FROM scheduled_cache WHERE cache_key = ?').run(key);
  }
  clearScheduledCache() { this.#db.exec('DELETE FROM scheduled_cache'); }

  wipe() { this.#db.exec("DELETE FROM outbox; DELETE FROM deadlines; DELETE FROM expired_messages; DELETE FROM blocked_quotes; DELETE FROM poll_votes; DELETE FROM raw; DELETE FROM raw_stars; DELETE FROM cleared_messages; DELETE FROM alias; DELETE FROM expiry; DELETE FROM members; DELETE FROM done WHERE task <> 'favorites-session-open'; DELETE FROM chat_locks; DELETE FROM favorite_chats; DELETE FROM send_attempts; DELETE FROM motion_children; DELETE FROM motion_removed; DELETE FROM scheduled_cache;") }
  close() { this.#db.close() }
}
