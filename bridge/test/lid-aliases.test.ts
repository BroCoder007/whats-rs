import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import makeWASocket, { useSqliteAuthState } from 'baileys';
import type { WASocket } from 'baileys';
import { lidAliasesFromKeys, lidAliasPairs, readLidAliasesFromSqlite } from '../src/lid-aliases.ts';
import { waLogger } from '../src/log.ts';
import { Store } from '../src/store.ts';
import { WhatsApp } from '../src/wa.ts';

const ME = '919800000009@s.whatsapp.net';
const PN = '919800000001@s.whatsapp.net';
const PN_USER = '919800000001';
const LID_USER = '12345678901234';
const LID = `${LID_USER}@lid`;
const TS = 1_700_000_000;
const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const out = (store: Store) => store.pending(0).map(({ seq, ...event }) => event as any);
const drain = (store: Store) => {
  const page = store.pending(0);
  if (page.length) store.ack(page[page.length - 1]!.seq);
  return page.map(({ seq, ...event }) => event as any);
};
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function sqliteFixture(mappings: Record<string, unknown>) {
  const dir = tempDir('dak-lid-');
  const store = new Store(join(dir, 'bridge.db'));
  const auth = await useSqliteAuthState({ dbPath: join(dir, 'session.db'), driver: 'node:sqlite' });
  if (Object.keys(mappings).length) {
    await auth.state.keys.set({ 'lid-mapping': mappings } as any);
  }
  const sock = makeWASocket({ auth: auth.state, autoConnect: false, logger: waLogger });
  const wa = new WhatsApp(dir, store, () => {}, () => {});
  // No lid-mapping.update event is emitted anywhere in this fixture.
  wa.attach(sock, auth.saveCreds);
  return {
    dir, store, auth, sock, wa,
    async clean() {
      await wa.close().catch(() => {});
      try { auth.close(); } catch { /* already closed */ }
      try { store.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('lidAliasPairs reads both row directions and skips malformed or conflicting components', () => {
  assert.deepEqual(lidAliasPairs([
    ['111', '222'],
    ['333_reverse', '444'],
    ['555', '666'],
    ['666_reverse', '777'],
    ['888', '999'],
    ['999_reverse', '888'],
    ['1010', '1011'],
    ['1012', '1011'],
    ['bad', '1013'],
    [1014, '1015'],
    ['1016', 'abc'],
    ['1017_reverse', 1018],
    ['1018_reverse', 'not-digits'],
    ['1019_reverse'],
    [`${'1'.repeat(65)}_reverse`, '1020'],
  ] as [unknown, unknown][]), [
    { lid: '222@lid', pn: '111@s.whatsapp.net' },
    { lid: '333@lid', pn: '444@s.whatsapp.net' },
    { lid: '999@lid', pn: '888@s.whatsapp.net' },
  ]);
});

test('the SQLite reader handles missing, corrupt and malformed auth state safely', () => {
  const dir = tempDir('dak-lid-db-');
  try {
    assert.deepEqual(readLidAliasesFromSqlite(dir), []);

    const db = new DatabaseSync(join(dir, 'session.db'));
    db.exec('CREATE TABLE signal_keys (type TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (type, id))');
    const insert = db.prepare('INSERT INTO signal_keys VALUES (?, ?, ?)');
    insert.run('lid-mapping', '111', JSON.stringify('222'));
    insert.run('lid-mapping', 'broken', '{not json');
    insert.run('lid-mapping', '333', JSON.stringify(444));
    insert.run('other-type', '444', JSON.stringify('555'));
    db.close();
    assert.deepEqual(readLidAliasesFromSqlite(dir), [{ lid: '222@lid', pn: '111@s.whatsapp.net' }]);

    writeFileSync(join(dir, 'session.db'), 'not a sqlite database');
    assert.deepEqual(readLidAliasesFromSqlite(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite auth-state LID pairs backfill before history, quotes, reactions and chats', async t => {
  const f = await sqliteFixture({
    [PN_USER]: LID_USER,
    [`${LID_USER}_reverse`]: PN_USER,
  });
  t.after(() => f.clean());
  const { store, sock, auth, wa } = f;

  // The pair was learned from session.db during attach, before any socket event.
  assert.deepEqual(drain(store), [{ event: 'merge', from: LID, to: PN }]);
  assert.equal(store.alias(LID), PN);
  assert.deepEqual(await lidAliasesFromKeys(auth.state.keys as any), [{ lid: LID, pn: PN }]);

  sock.ev.emit('messaging-history.set', {
    chats: [{ id: LID, unreadCount: 2, conversationTimestamp: TS }],
    contacts: [{ id: LID, name: 'Meera' }],
    messages: [
      {
        key: { remoteJid: LID, id: 'H1', fromMe: false },
        message: { conversation: 'hello' },
        messageTimestamp: TS,
        pushName: 'Meera',
      },
      {
        key: { remoteJid: LID, id: 'H2', fromMe: false },
        message: {
          extendedTextMessage: {
            text: 'replying',
            contextInfo: {
              stanzaId: 'H1',
              participant: LID,
              quotedMessage: { conversation: 'hello' },
            },
          },
        },
        messageTimestamp: TS + 1,
        pushName: 'Meera',
      },
    ],
    isLatest: true,
  });

  const history = drain(store);
  const chats = history.filter(event => event.event === 'chats').flatMap(event => event.chats);
  assert.ok(chats.some(chat => chat.id === PN), 'history chat is keyed by the PN alias');
  assert.equal(chats.some(chat => chat.id === LID), false, 'no duplicate LID chat is emitted');
  const historyMessages = history.find(event => event.event === 'messages').messages;
  assert.deepEqual(historyMessages.map((message: any) => message.chat), [PN, PN]);
  assert.deepEqual(historyMessages[1].quote, { id: 'H1', text: 'hello', sender: PN });
  assert.ok(store.getRaw(PN, 'H1'));
  assert.equal(store.getRaw(LID, 'H1'), undefined);

  sock.ev.emit('messages.reaction', [{
    key: { remoteJid: LID, id: 'H1', fromMe: false },
    reaction: { key: { remoteJid: LID, fromMe: false, id: 'HR1' }, text: '👍' },
  }]);
  assert.deepEqual(drain(store), [{ event: 'reaction', chat: PN, id: 'H1', sender: PN, emoji: '👍' }]);
  assert.equal(wa.id(LID), PN);
});

class FakeSocket extends EventEmitter {
  status = 'open';
  user = { id: ME };
  ev = this;
  authState = { creds: { me: { id: ME } }, keys: {} };
  known: Record<string, string> = {};
  signalRepository = {
    lidMapping: {
      getPNsForLIDs: async (lids: string[]) => lids
        .filter(lid => this.known[lid])
        .map(lid => ({ lid, pn: this.known[lid]! })),
    },
  };
  getStatus() { return this.status; }
  async destroy() {}
}

const incoming = (id: string, message: any, remoteJid = LID) => ({
  key: { remoteJid, id, fromMe: false },
  message,
  messageTimestamp: TS,
  pushName: 'Meera',
});

test('unresolved LIDs keep a stable @lid identity, quote safely, and merge when Baileys resolves them', async t => {
  const dir = tempDir('dak-lid-unresolved-');
  const store = new Store(join(dir, 'bridge.db'));
  const sock = new FakeSocket();
  const wa = new WhatsApp(dir, store, () => {}, () => {});
  wa.attach(sock as unknown as WASocket, async () => {});
  t.after(async () => {
    await wa.close().catch(() => {});
    try { store.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  sock.emit('messages.upsert', {
    messages: [incoming('U1', { conversation: 'from an unresolved lid' })],
    type: 'notify',
  });
  await tick();
  assert.deepEqual(drain(store), [{
    event: 'messages',
    origin: 'live',
    messages: [{
      id: 'U1', chat: LID, sender: LID, senderName: 'Meera', fromMe: false,
      ts: TS, kind: 'text', text: 'from an unresolved lid', status: 3,
    }],
  }]);

  sock.emit('messages.upsert', {
    messages: [incoming('U2', {
      extendedTextMessage: {
        text: 'still unresolved',
        contextInfo: { stanzaId: 'U1', participant: LID, quotedMessage: { conversation: 'from an unresolved lid' } },
      },
    })],
    type: 'notify',
  });
  await tick();
  const quoted = drain(store);
  assert.equal(quoted.length, 1);
  assert.equal(quoted[0].messages[0].chat, LID);
  assert.deepEqual(quoted[0].messages[0].quote, {
    id: 'U1', text: 'from an unresolved lid', sender: LID,
  });
  assert.equal(store.alias(LID), undefined, 'no phone number is invented');

  sock.emit('messages.reaction', [{
    key: { remoteJid: LID, id: 'U1', fromMe: false },
    reaction: { key: { remoteJid: LID, fromMe: false, id: 'UR1' }, text: '👍' },
  }]);
  await tick();
  assert.deepEqual(drain(store), [{ event: 'reaction', chat: LID, id: 'U1', sender: LID, emoji: '👍' }]);

  // Baileys can now resolve the LID (for example after it stored a new pair from a message).
  sock.known[LID] = PN;
  sock.emit('messages.upsert', {
    messages: [incoming('U3', { conversation: 'resolved now' })],
    type: 'notify',
  });
  await tick();
  const resolving = drain(store);
  assert.equal(resolving[0].event, 'messages');
  assert.equal(resolving[0].messages[0].chat, LID);
  assert.deepEqual(resolving.slice(1), [{ event: 'merge', from: LID, to: PN }]);
  assert.ok(store.getRaw(PN, 'U1'), 'earlier unresolved messages move to the resolved chat');
  assert.ok(store.getRaw(PN, 'U2'));
  assert.ok(store.getRaw(PN, 'U3'));

  sock.emit('messages.upsert', {
    messages: [incoming('U4', { conversation: 'now phone keyed' })],
    type: 'notify',
  });
  await tick();
  const merged = drain(store);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].messages[0].chat, PN);
  assert.equal(merged[0].messages[0].sender, PN);
  assert.deepEqual(out(store), []);
});
