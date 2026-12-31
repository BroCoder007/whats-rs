import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  cancelledScheduledMessageCacheKey, decryptConditionalRevealMessage, encryptScheduledMessage,
  orphanRevealKeyCacheKey, pendingScheduledMessageCacheKey, proto, SCHEDULED_MESSAGE_RETENTION_SECONDS,
  sentScheduledMessageCacheKey,
} from 'baileys';
import type { WAMessage, WASocket } from 'baileys';
import { body, preview } from '../src/convert.ts';
import {
  createScheduledMessageCache, MAX_SCHEDULED_CACHE_ENTRIES, MAX_SCHEDULED_CACHE_KEY_BYTES,
  MAX_SCHEDULED_CACHE_VALUE_BYTES,
} from '../src/scheduled-cache.ts';
import { Store } from '../src/store.ts';
import { WhatsApp } from '../src/wa.ts';

const ME = '919800000009@s.whatsapp.net';
const CHAT = '919800000011@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';
const OTHER = '919800000012@s.whatsapp.net';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dak-scheduled-'));
  const db = join(dir, 'bridge.db');
  const socketFor = (ev: EventEmitter, account = ME) => ({
    user: { id: account }, ev, ws: new EventEmitter(), getStatus: () => 'open',
    destroy: async () => {}, logout: async () => {},
    authState: { creds: { me: { id: account } } },
    async groupFetchAllParticipating() { return {}; },
    async fetchPrivacySettings() { return { last: 'all', readreceipts: 'none' }; },
    async getUsername() { return { username: 'fixture' }; },
    async resyncAppState() {},
  });
  const attach = () => {
    const store = new Store(db);
    const wa = new WhatsApp(dir, store, () => {}, () => {});
    const ev = new EventEmitter();
    const sock = socketFor(ev);
    wa.attach(sock as unknown as WASocket, async () => {});
    return { store, wa, ev, sock };
  };
  let state = attach();
  const close = async () => { await state.wa.close(); state.store.close(); };
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get store() { return state.store; },
    get wa() { return state.wa; },
    get ev() { return state.ev; },
    async reopen() { await close(); state = attach(); },
    relink(account = ME) {
      const ev = new EventEmitter();
      const sock = socketFor(ev, account);
      state.wa.attach(sock as unknown as WASocket, async () => {});
      state.ev = ev;
      state.sock = sock;
    },
    receive(...messages: unknown[]) {
      state.ev.emit('messages.upsert', { messages, type: 'notify' });
    },
    update(list: unknown[]) { state.ev.emit('messages.update', list); },
    chats(...chats: unknown[]) { state.ev.emit('chats.update', chats); },
    open() { state.ev.emit('connection.update', { connection: 'open' }); },
    drain() {
      const page = state.store.pending(0);
      if (page.length) state.store.ack(page[page.length - 1]!.seq);
      return page.map(({ seq, ...event }) => event as any);
    },
    storeCache() { return createScheduledMessageCache(state.store); },
  };
}

const message = (id: string, content: proto.IMessage, at = 1700, chat = CHAT, fromMe = false) => ({
  key: { remoteJid: chat, id, fromMe },
  message: content,
  messageTimestamp: at,
  pushName: 'Fixture',
});

function scheduled(content: proto.IMessage) {
  const encrypted = encryptScheduledMessage(content);
  const inner = decryptConditionalRevealMessage(
    encrypted.wrapped.conditionalRevealMessage!,
    encrypted.revealKey,
    encrypted.messageSecret,
  );
  return { encrypted, inner };
}

test('the scheduled message cache persists Baileys state, expires it, and clears on wipe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dak-scheduled-cache-'));
  const path = join(dir, 'bridge.db');
  let clock = 10_000;
  let store = new Store(path);
  try {
    const pendingKey = pendingScheduledMessageCacheKey('reveal-1');
    const orphanKey = orphanRevealKeyCacheKey('reveal-2');
    const sentKey = sentScheduledMessageCacheKey(GROUP, 'S1');
    const cancelledKey = cancelledScheduledMessageCacheKey('reveal-3');
    const { encrypted } = scheduled({ conversation: 'fixture' });
    const pending = {
      key: { remoteJid: CHAT, id: 'S1', fromMe: false },
      pushName: 'Fixture',
      encIv: Buffer.from(encrypted.encIv).toString('base64'),
      encPayload: Buffer.from(encrypted.encPayload).toString('base64'),
      outerMessageSecret: Buffer.from(encrypted.messageSecret).toString('base64'),
      scheduledTimestamp: 11_000,
    };
    const cache = createScheduledMessageCache(store, () => clock);
    await cache.set(pendingKey, pending);
    await cache.set(orphanKey, Buffer.from(encrypted.revealKey).toString('base64'));
    await cache.set(sentKey, encrypted.revealKeyId);
    await cache.set(cancelledKey, true);

    store.close();
    store = new Store(path);
    const reopened = createScheduledMessageCache(store, () => clock);
    assert.deepEqual(await reopened.get(pendingKey), pending);
    assert.equal(await reopened.get(orphanKey), Buffer.from(encrypted.revealKey).toString('base64'));
    assert.equal(await reopened.get(sentKey), encrypted.revealKeyId);
    assert.equal(await reopened.get(cancelledKey), true);

    // Oversized and malformed entries never break the cache or get stored.
    await reopened.set('oversized', 'x'.repeat(MAX_SCHEDULED_CACHE_VALUE_BYTES + 1));
    assert.equal(await reopened.get('oversized'), undefined);
    await reopened.set('k'.repeat(MAX_SCHEDULED_CACHE_KEY_BYTES + 1), true);
    assert.equal(await reopened.get('k'.repeat(MAX_SCHEDULED_CACHE_KEY_BYTES + 1)), undefined);
    store.setScheduledCache('corrupt', '{not json', clock + 100, clock, MAX_SCHEDULED_CACHE_ENTRIES);
    assert.equal(await reopened.get('corrupt'), undefined);
    assert.equal(store.getScheduledCache('corrupt', clock), undefined);

    await reopened.del(sentKey);
    assert.equal(await reopened.get(sentKey), undefined);
    clock += SCHEDULED_MESSAGE_RETENTION_SECONDS - 1;
    assert.ok(await reopened.get(pendingKey));
    clock += 1;
    assert.equal(await reopened.get(pendingKey), undefined);
    assert.equal(await reopened.get(orphanKey), undefined);

    await reopened.set(pendingKey, pending);
    store.wipe();
    assert.equal(await reopened.get(pendingKey), undefined);
    assert.equal(await reopened.get(cancelledKey), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the scheduled cache evicts old entries at its fixed bound', async () => {
  const store = new Store(':memory:');
  try {
    let clock = 1000;
    const cache = createScheduledMessageCache(store, () => clock);
    for (let i = 0; i < MAX_SCHEDULED_CACHE_ENTRIES + 5; i++) {
      clock = 1000 + i;
      await cache.set(`pending:${i}`, i);
    }
    assert.equal(await cache.get('pending:0'), undefined);
    assert.equal(await cache.get(`pending:${MAX_SCHEDULED_CACHE_ENTRIES + 4}`), MAX_SCHEDULED_CACHE_ENTRIES + 4);
  } finally {
    store.close();
  }
});

test('conditional reveal placeholders are hidden from messages, previews and chat updates', async t => {
  const f = fixture(t);
  const { encrypted } = scheduled({ conversation: 'hidden until reveal' });
  const placeholder = message('HIDDEN', encrypted.wrapped, 1500);
  assert.equal(body(encrypted.wrapped), undefined);
  assert.deepEqual(preview(encrypted.wrapped), {});
  assert.equal(body({ ephemeralMessage: { message: encrypted.wrapped } }), undefined);

  f.receive(placeholder);
  assert.deepEqual(f.drain(), []);
  assert.equal(f.store.getRaw(CHAT, 'HIDDEN'), undefined);

  // Baileys also emits the placeholder's chat update; it must not create or move a visible chat.
  f.chats({ id: CHAT, conversationTimestamp: 1500, unreadCount: 1, messages: [{ message: encrypted.wrapped }] });
  assert.deepEqual(f.drain(), []);
});

test('revealed text, image and video messages keep their original id, time and chat across restarts', async t => {
  const f = fixture(t);
  const text = scheduled({ conversation: 'Scheduled text' });
  const photo = scheduled({
    imageMessage: {
      caption: 'Scheduled photo', mimetype: 'image/jpeg', width: 640, height: 480,
      fileLength: 4321, mediaKey: new Uint8Array(32).fill(3),
      url: 'https://example.invalid/photo', directPath: '/photo',
    },
  });
  const video = scheduled({
    videoMessage: {
      caption: 'Scheduled video', mimetype: 'video/mp4', width: 1280, height: 720,
      seconds: 12, fileLength: 9876, mediaKey: new Uint8Array(32).fill(4),
      url: 'https://example.invalid/video', directPath: '/video',
    },
  });

  for (const [id, chat, item] of [
    ['TEXT', CHAT, text],
    ['PHOTO', GROUP, photo],
    ['VIDEO', OTHER, video],
  ] as const) {
    f.receive(message(id, item.encrypted.wrapped, 1500, chat));
    assert.deepEqual(f.drain(), [], `${id} placeholder stayed hidden`);
    assert.equal(f.store.getRaw(chat, id), undefined);
  }
  f.chats(
    { id: CHAT, conversationTimestamp: 1500, unreadCount: 1, messages: [{ message: text.encrypted.wrapped }] },
    { id: GROUP, conversationTimestamp: 1500, unreadCount: 1, messages: [{ message: photo.encrypted.wrapped }] },
  );
  assert.deepEqual(f.drain(), []);

  // Simulate a bridge restart while the encrypted pending records and reveal keys are in bridge.db.
  const cache = f.storeCache();
  await cache.set(pendingScheduledMessageCacheKey(text.encrypted.revealKeyId), {
    key: { remoteJid: CHAT, id: 'TEXT', fromMe: false },
    encIv: Buffer.from(text.encrypted.encIv).toString('base64'),
    encPayload: Buffer.from(text.encrypted.encPayload).toString('base64'),
    outerMessageSecret: Buffer.from(text.encrypted.messageSecret).toString('base64'),
    scheduledTimestamp: 2100,
  });
  await cache.set(orphanRevealKeyCacheKey(photo.encrypted.revealKeyId),
    Buffer.from(photo.encrypted.revealKey).toString('base64'));
  await f.reopen();
  const reopened = f.storeCache();
  const pending = await reopened.get<any>(pendingScheduledMessageCacheKey(text.encrypted.revealKeyId));
  assert.equal(pending.key.id, 'TEXT');
  const orphan = await reopened.get<string>(orphanRevealKeyCacheKey(photo.encrypted.revealKeyId));
  assert.equal(orphan, Buffer.from(photo.encrypted.revealKey).toString('base64'));

  for (const [id, chat, item, at] of [
    ['TEXT', CHAT, text, 2100],
    ['PHOTO', GROUP, photo, 2200],
    ['VIDEO', OTHER, video, 2300],
  ] as const) {
    f.receive(message(id, item.inner, at, chat));
  }
  const rows = f.drain().flatMap(event => event.event === 'messages' ? event.messages : []);
  assert.deepEqual(rows.map((row: any) => [row.id, row.chat, row.ts, row.kind, row.text]), [
    ['TEXT', CHAT, 2100, 'text', 'Scheduled text'],
    ['PHOTO', GROUP, 2200, 'image', 'Scheduled photo'],
    ['VIDEO', OTHER, 2300, 'video', 'Scheduled video'],
  ]);
  assert.deepEqual(rows[1].media, { mime: 'image/jpeg', size: 4321, width: 640, height: 480 });
  assert.equal(rows[2].media.mime, 'video/mp4');
  assert.equal(rows[2].media.seconds, 12);
  assert.equal(f.store.getRaw(CHAT, 'TEXT')?.length! > 0, true);
  const raw = proto.WebMessageInfo.decode(f.store.getRaw(CHAT, 'TEXT')!);
  assert.equal(raw.message?.conversation, 'Scheduled text');
  assert.equal(raw.key?.id, 'TEXT');
  assert.equal(f.store.getRaw(GROUP, 'PHOTO')?.length! > 0, true);
  assert.equal(f.store.getRaw(OTHER, 'VIDEO')?.length! > 0, true);
});

test('a reveal key that arrives before its message survives restart and reveals the later message', async t => {
  const f = fixture(t);
  const { encrypted } = scheduled({ conversation: 'Key first' });
  const orphanKey = orphanRevealKeyCacheKey(encrypted.revealKeyId);
  await f.storeCache().set(orphanKey, Buffer.from(encrypted.revealKey).toString('base64'));
  await f.reopen();

  // Baileys decrypts in place when the placeholder arrives after its key.
  const cache = f.storeCache();
  const key = await cache.get<string>(orphanKey);
  assert.ok(key);
  await cache.del(orphanKey);
  const inner = decryptConditionalRevealMessage(
    encrypted.wrapped.conditionalRevealMessage!, Buffer.from(key, 'base64'), encrypted.messageSecret,
  );
  f.receive(message('KEY_FIRST', inner, 2400));
  const rows = f.drain().flatMap(event => event.event === 'messages' ? event.messages : []);
  assert.deepEqual(rows.map((row: any) => [row.id, row.chat, row.ts, row.kind, row.text]), [
    ['KEY_FIRST', CHAT, 2400, 'text', 'Key first'],
  ]);
  assert.equal(await cache.get(orphanKey), undefined);
});

test('an unscheduled or cancelled scheduled message never leaves a row or delete frame', async t => {
  const f = fixture(t);
  const { encrypted } = scheduled({ conversation: 'never appears' });
  const key = { remoteJid: CHAT, id: 'CANCELLED', fromMe: false };
  f.receive(message('CANCELLED', encrypted.wrapped, 1500));
  assert.deepEqual(f.drain(), []);

  // The unschedule stanza arrives first, then Baileys translates it into a revoke update.
  f.receive(message('UNSCHEDULE_PROTOCOL', {
    protocolMessage: {
      type: proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE,
      key,
    },
  }, 1600));
  assert.deepEqual(f.drain(), []);
  f.update([{
    key,
    update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE },
  }]);
  assert.deepEqual(f.drain(), []);
  assert.equal(f.store.getRaw(CHAT, 'CANCELLED'), undefined);

  // A placeholder cancelled without a protocol frame also leaves no delete frame.
  const direct = { remoteJid: CHAT, id: 'DIRECT_CANCEL', fromMe: false };
  f.receive(message('DIRECT_CANCEL', encrypted.wrapped, 1500));
  f.update([{
    key: direct,
    update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE },
  }]);
  assert.deepEqual(f.drain(), []);

  // An ordinary revoke still reaches the app.
  f.receive(message('ORDINARY', { conversation: 'visible' }, 1700));
  f.drain();
  f.update([{
    key: { remoteJid: CHAT, id: 'ORDINARY', fromMe: false },
    update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE },
  }]);
  assert.deepEqual(f.drain(), [{ event: 'delete', chat: CHAT, id: 'ORDINARY', reason: 'revoke' }]);

  // Cancelled markers and orphan reveal keys survive a restart in the same cache.
  const cache = f.storeCache();
  const cancelled = cancelledScheduledMessageCacheKey(encrypted.revealKeyId);
  const orphan = orphanRevealKeyCacheKey(encrypted.revealKeyId);
  await cache.set(cancelled, true);
  await cache.set(orphan, Buffer.from(encrypted.revealKey).toString('base64'));
  await f.reopen();
  const reopened = f.storeCache();
  assert.equal(await reopened.get(cancelled), true);
  assert.equal(await reopened.get(orphan), Buffer.from(encrypted.revealKey).toString('base64'));
});

test('opening removes scheduled placeholders stored by earlier versions once', async t => {
  const f = fixture(t);
  const { encrypted, inner } = scheduled({ conversation: 'old placeholder' });
  const encode = (value: WAMessage) => proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject(value)).finish();
  f.store.putRaw(CHAT, 'OLD_PLACEHOLDER', 1500, encode(message('OLD_PLACEHOLDER', encrypted.wrapped, 1500) as WAMessage));
  f.store.putRaw(CHAT, 'REAL', 1501, encode(message('REAL', { conversation: 'real' }, 1501) as WAMessage));

  f.open();
  await new Promise(resolve => setTimeout(resolve, 80));
  const events = f.drain();
  assert.deepEqual(events.filter(event => event.event === 'delete'), [
    { event: 'delete', chat: CHAT, id: 'OLD_PLACEHOLDER', reason: 'placeholder' },
  ]);
  assert.equal(f.store.getRaw(CHAT, 'OLD_PLACEHOLDER'), undefined);
  assert.ok(f.store.getRaw(CHAT, 'REAL'));

  f.receive(message('OLD_PLACEHOLDER', inner, 2200));
  const reveal = f.drain().filter(event => event.event === 'messages');
  assert.deepEqual(reveal.flatMap(event => event.messages).map((row: any) => [row.id, row.ts, row.text]), [
    ['OLD_PLACEHOLDER', 2200, 'old placeholder'],
  ]);

  f.open();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(f.drain().filter(event => event.event === 'delete').length, 0);
});

test('logout clears hidden scheduled placeholders before a relink', async t => {
  const f = fixture(t);
  const { encrypted } = scheduled({ conversation: 'hidden' });
  f.receive(message('SAME_ID', encrypted.wrapped, 1500));
  assert.deepEqual(f.drain(), []);

  await f.wa.logout();
  f.relink();
  f.update([{
    key: { remoteJid: CHAT, id: 'SAME_ID', fromMe: false },
    update: { message: null },
  }]);
  assert.deepEqual(f.drain(), [{ event: 'delete', chat: CHAT, id: 'SAME_ID' }]);
});

test('a privacy-id merge rekeys hidden scheduled placeholders', async t => {
  const f = fixture(t);
  const lid = '123456789012345@lid';
  const { encrypted } = scheduled({ conversation: 'hidden on lid' });
  f.receive(message('ALIASED', encrypted.wrapped, 1500, lid));
  assert.deepEqual(f.drain(), []);

  f.ev.emit('lid-mapping.update', { lid, pn: CHAT });
  assert.deepEqual(f.drain(), [{ event: 'merge', from: lid, to: CHAT }]);
  f.update([{
    key: { remoteJid: CHAT, id: 'ALIASED', fromMe: false },
    update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE },
  }]);
  assert.deepEqual(f.drain(), []);
});
