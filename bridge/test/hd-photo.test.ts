import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { proto } from 'baileys';
import type { downloadMediaMessage, WASocket } from 'baileys';
import { hdChild } from '../src/hd.ts';
import { Store } from '../src/store.ts';
import { WhatsApp } from '../src/wa.ts';

const PEER = '919800000011@s.whatsapp.net';
const OTHER = '919800000012@s.whatsapp.net';
const GROUP = '12345@g.us';
const ME = '919800000009@s.whatsapp.net';
const TS = 1000;

const A = proto.MessageAssociation.AssociationType;
const P = proto.ContextInfo.PairedMediaType;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dak-hd-'));
  const db = join(dir, 'fixture.db');
  const attach = () => {
    const store = new Store(db);
    const wa = new WhatsApp(dir, store, () => {}, () => {});
    const ev = new EventEmitter();
    wa.attach({
      user: { id: ME }, ev, ws: new EventEmitter(), getStatus: () => 'open', destroy: async () => {},
      authState: { creds: { me: { id: ME } } },
      async groupFetchAllParticipating() { return {}; },
      async fetchPrivacySettings() { return { last: 'all', readreceipts: 'none' }; },
    } as unknown as WASocket, async () => {});
    return { store, wa, ev };
  };
  let state = attach();
  const close = async () => { await state.wa.close(); state.store.close(); };
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    dir,
    get store() { return state.store; },
    get wa() { return state.wa; },
    async reopen() { await close(); state = attach(); },
    receive(...messages: unknown[]) { state.ev.emit('messages.upsert', { messages, type: 'notify' }); },
    receiveOffline(...messages: unknown[]) { state.ev.emit('messages.upsert', { messages, type: 'append' }); },
    history(...messages: unknown[]) {
      state.ev.emit('messaging-history.set', { chats: [], contacts: [], messages, isLatest: true });
    },
    open() { state.ev.emit('connection.update', { connection: 'open' }); },
    drain() {
      const page = state.store.pending(0);
      if (page.length) state.store.ack(page[page.length - 1]!.seq);
      return page.map(({ seq, ...event }) => event as any);
    },
  };
}

const key = (id: string, participant = PEER, remoteJid = PEER) => ({ id, participant, remoteJid, fromMe: false });

const image = (fields: Record<string, unknown> = {}) => ({
  mimetype: 'image/jpeg', width: 800, height: 600, fileLength: 1200, caption: 'Holiday',
  mediaKey: new Uint8Array(32).fill(1), url: 'https://example.invalid/std', directPath: '/std',
  jpegThumbnail: new Uint8Array([1, 2, 3]), ...fields,
});

const photo = (id: string, ts = TS, extra: Record<string, unknown> = {}) => ({
  key: key(id), messageTimestamp: ts,
  message: { imageMessage: image(), ...extra },
});

const hdImage = (fields: Record<string, unknown> = {}) => image({
  width: 3200, height: 2400, fileLength: 4096, mediaKey: new Uint8Array(32).fill(2),
  url: 'https://example.invalid/hd', directPath: '/hd', jpegThumbnail: new Uint8Array([9, 9, 9]),
  ...fields,
});

const wrappedChild = (
  id: string,
  parent: string,
  ts = TS + 60,
  {
    association = A.HD_IMAGE_DUAL_UPLOAD as number | null,
    paired = P.HD_IMAGE_CHILD as number | null,
    childAssociation = null as number | null,
    media = { imageMessage: hdImage() },
  }: Record<string, any> = {},
) => {
  const withPaired = (value: any) => {
    if (paired == null) return value;
    if (value.imageMessage) return { imageMessage: hdImage({
      ...value.imageMessage, contextInfo: { ...(value.imageMessage.contextInfo ?? {}), pairedMediaType: paired },
    }) };
    if (value.videoMessage) return { videoMessage: {
      ...value.videoMessage, contextInfo: { ...(value.videoMessage.contextInfo ?? {}), pairedMediaType: paired },
    } };
    return value;
  };
  return {
    key: key(id), messageTimestamp: ts,
    message: {
      associatedChildMessage: { message: {
        ...withPaired(media),
        ...(childAssociation != null ? { messageContextInfo: { messageAssociation: {
          associationType: childAssociation, parentMessageKey: key(parent),
        } } } : {}),
      } },
      ...(association != null ? { messageContextInfo: { messageAssociation: {
        associationType: association, parentMessageKey: key(parent),
      } } } : {}),
    },
  };
};

const unwrappedChild = (id: string, parent: string, ts = TS + 60, fields: Record<string, unknown> = {}) => ({
  key: key(id), messageTimestamp: ts,
  message: {
    imageMessage: hdImage(fields),
    messageContextInfo: { messageAssociation: { associationType: A.HD_IMAGE_DUAL_UPLOAD, parentMessageKey: key(parent) } },
  },
});

test('a standard photo and its HD child become one message with the parent identity and media', async t => {
  const f = fixture(t);
  const parent = {
    key: key('STD'), messageTimestamp: TS,
    message: {
      imageMessage: image(),
      messageContextInfo: { messageAssociation: {
        associationType: A.MEDIA_ALBUM, parentMessageKey: key('ALBUM'),
      } },
    },
  };
  f.receive(parent, wrappedChild('HD', 'STD', TS + 60));
  const events = f.drain();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].messages.map((m: any) => m.id), ['STD']);
  const row = events[0].messages[0];
  assert.equal(row.ts, TS);
  assert.equal(row.text, 'Holiday');
  assert.equal(row.album, 'ALBUM');
  assert.deepEqual(row.media, { mime: 'image/jpeg', size: 1200, width: 800, height: 600 });
  assert.ok(f.store.getRaw(PEER, 'STD'));
  assert.equal(f.store.getRaw(PEER, 'HD'), undefined);

  const transfer = (async (m: Parameters<typeof downloadMediaMessage>[0]) => {
    assert.equal(m.key.id, 'STD');
    assert.equal(m.message?.imageMessage?.mediaKey?.[0], 1);
    assert.equal(m.message?.imageMessage?.width, 800);
    return Readable.from([Buffer.from('standard')]);
  }) as unknown as typeof downloadMediaMessage;
  const dir = join(f.dir, 'downloads');
  const downloaded = await f.wa.download({ chat: PEER, id: 'STD', dir }, transfer);
  assert.equal(readFileSync(downloaded.path, 'utf8'), 'standard');
  const noTransfer = (async () => { assert.fail('hidden child bytes were opened'); }) as unknown as typeof downloadMediaMessage;
  await assert.rejects(f.wa.download({ chat: PEER, id: 'HD', dir }, noTransfer), /file not found/);
});

test('all HD child shapes are hidden while adjacent photos, albums, replies and ordinary children stay', t => {
  const f = fixture(t);
  // Wrapped and unwrapped dual-upload associations.
  f.receive(wrappedChild('HD_A', 'STD', TS + 60));
  f.receive(unwrappedChild('HD_B', 'STD', TS + 61));
  // Association on the inner child message instead of the envelope.
  f.receive(wrappedChild('HD_C', 'STD', TS + 62, { association: null, childAssociation: A.HD_IMAGE_DUAL_UPLOAD }));
  // Paired-media marker without a message association.
  f.receive(wrappedChild('HD_D', 'STD', TS + 63, { association: null }));
  // Video and original/AVIF copy associations.
  f.receive(wrappedChild('HD_VIDEO', 'STD', TS + 64, {
    association: A.HD_VIDEO_DUAL_UPLOAD, paired: null,
    media: { videoMessage: { mimetype: 'video/mp4', width: 1920, height: 1080, mediaKey: new Uint8Array(32).fill(4) } },
  }));
  f.receive(wrappedChild('HD_ORIGINAL', 'STD', TS + 65, { association: A.ORIGINAL_IMAGE_DUAL_UPLOAD }));
  f.receive(wrappedChild('HD_AVIF', 'STD', TS + 66, { association: A.AVIF_IMAGE_DUAL_UPLOAD }));
  assert.deepEqual(f.drain(), []);

  // Two ordinary photos one minute apart with the same caption are both shown.
  f.receive(photo('P1', TS), photo('P2', TS + 60));
  let rows = f.drain().flatMap(event => event.event === 'messages' ? event.messages : []);
  assert.deepEqual(rows.map((row: any) => row.id), ['P1', 'P2']);
  assert.equal(rows[0].text, 'Holiday');
  assert.equal(rows[1].ts, TS + 60);

  // Album members keep their album association.
  const albumLink = (parent: string) => ({ messageContextInfo: { messageAssociation: {
    associationType: A.MEDIA_ALBUM, parentMessageKey: key(parent),
  } } });
  f.receive(
    { key: key('A1'), messageTimestamp: TS + 120, message: { imageMessage: image(), ...albumLink('ALBUM') } },
    { key: key('A2'), messageTimestamp: TS + 121, message: { imageMessage: image(), ...albumLink('ALBUM') } },
  );
  rows = f.drain().flatMap(event => event.event === 'messages' ? event.messages : []);
  assert.deepEqual(rows.map((row: any) => [row.id, row.album]), [['A1', 'ALBUM'], ['A2', 'ALBUM']]);

  // A quoted photo reply keeps its quote and media.
  f.receive({
    key: key('REPLY'), messageTimestamp: TS + 180,
    message: { imageMessage: image({
      caption: 'Reply photo',
      contextInfo: { stanzaId: 'P1', participant: PEER, quotedMessage: { imageMessage: image() } },
    }) },
  });
  rows = f.drain().flatMap(event => event.event === 'messages' ? event.messages : []);
  assert.deepEqual(rows.map((row: any) => row.id), ['REPLY']);
  assert.equal(rows[0].quote?.id, 'P1');
  assert.equal(rows[0].text, 'Reply photo');

  // A generic associated child without HD markers keeps existing conversion.
  f.receive(wrappedChild('ORDINARY', 'P1', TS + 240, {
    association: null, paired: null,
    media: { imageMessage: image({ caption: 'Ordinary child' }) },
  }));
  rows = f.drain().flatMap(event => event.event === 'messages' ? event.messages : []);
  assert.deepEqual(rows.map((row: any) => row.id), ['ORDINARY']);

  // View-once media is never classified as a hidden HD copy.
  assert.equal(hdChild({
    viewOnceMessageV2: { message: wrappedChild('ONCE', 'STD').message },
  }), false);
});

test('live, offline and history paths all keep the parent and drop the HD child', t => {
  const f = fixture(t);
  // Child before parent in the same live batch.
  f.receive(wrappedChild('LIVE_HD', 'LIVE_STD', TS + 60), photo('LIVE_STD', TS));
  assert.deepEqual(
    f.drain().flatMap(event => event.event === 'messages' ? event.messages : []).map((row: any) => row.id),
    ['LIVE_STD'],
  );

  f.receiveOffline(photo('OFF_STD', TS + 120), wrappedChild('OFF_HD', 'OFF_STD', TS + 180));
  assert.deepEqual(
    f.drain().flatMap(event => event.event === 'messages' ? event.messages : []).map((row: any) => row.id),
    ['OFF_STD'],
  );

  // Child before parent in history sync.
  f.history(wrappedChild('HIST_HD', 'HIST_STD', TS + 240), photo('HIST_STD', TS + 180));
  const history = f.drain().filter(event => event.event === 'messages');
  assert.equal(history.length, 1);
  assert.equal(history[0].origin, 'history');
  assert.deepEqual(history[0].messages.map((row: any) => row.id), ['HIST_STD']);
  assert.ok(f.store.getRaw(PEER, 'HIST_STD'));
  assert.equal(f.store.getRaw(PEER, 'HIST_HD'), undefined);
});

test('history backfill removes HD child duplicates stored by earlier versions once', async t => {
  const f = fixture(t);
  const encode = (message: any) => proto.WebMessageInfo.encode(proto.WebMessageInfo.fromObject(message)).finish();
  const parent = photo('OLD_STD', TS);
  const child = wrappedChild('OLD_HD', 'OLD_STD', TS + 60);
  const album = {
    key: key('ALBUM_PHOTO'), messageTimestamp: TS + 120,
    message: {
      imageMessage: image(),
      messageContextInfo: { messageAssociation: {
        associationType: A.MEDIA_ALBUM, parentMessageKey: key('ALBUM'),
      } },
    },
  };
  f.store.putRaw(PEER, 'OLD_STD', TS, encode(parent));
  f.store.putRaw(PEER, 'OLD_HD', TS + 60, encode(child));
  f.store.putRaw(PEER, 'ALBUM_PHOTO', TS + 120, encode(album));

  f.open();
  await new Promise(resolve => setTimeout(resolve, 80));
  const events = f.drain();
  assert.deepEqual(events.filter(event => event.event === 'delete'), [{ event: 'delete', chat: PEER, id: 'OLD_HD' }]);
  assert.ok(f.store.getRaw(PEER, 'OLD_STD'));
  assert.equal(f.store.getRaw(PEER, 'OLD_HD'), undefined);
  assert.ok(f.store.getRaw(PEER, 'ALBUM_PHOTO'));

  // The one-time task does not replay deletions on later opens.
  f.open();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(f.drain().filter(event => event.event === 'delete').length, 0);
});

test('motion photo children stay with the motion handler rather than the HD filter', t => {
  const f = fixture(t);
  const parent = {
    key: key('PHOTO'), messageTimestamp: TS,
    message: { imageMessage: image({
      contextInfo: { pairedMediaType: P.MOTION_PHOTO_PARENT },
    }) },
  };
  const clip = wrappedChild('VIDEO', 'PHOTO', TS + 1, {
    association: A.MOTION_PHOTO, paired: P.MOTION_PHOTO_CHILD,
    media: { videoMessage: {
      mimetype: 'video/mp4', viewOnce: false, mediaKey: new Uint8Array(32).fill(7),
      url: 'https://example.invalid/clip', fileLength: 3,
    } },
  });
  f.receive(clip, parent);
  const rows = f.drain().flatMap(event => event.event === 'messages' ? event.messages : []);
  assert.deepEqual(rows.map((row: any) => [row.id, row.media?.motionPhoto]), [['PHOTO', true]]);
  assert.equal(f.store.motionChildren(PEER, 'PHOTO').length, 1);
  assert.equal(f.store.getRaw(PEER, 'VIDEO'), undefined);
});

test('group HD children are hidden only for valid chats and do not affect other senders', t => {
  const f = fixture(t);
  const groupParent = {
    key: key('G_STD', PEER, GROUP), messageTimestamp: TS,
    message: { imageMessage: image() },
  };
  const groupChild = {
    ...wrappedChild('G_HD', 'G_STD', TS + 60),
    key: key('G_HD', PEER, GROUP),
  };
  const otherSender = {
    ...wrappedChild('G_OTHER', 'G_STD', TS + 61),
    key: key('G_OTHER', OTHER, GROUP),
  };
  f.receive(groupParent, groupChild, otherSender);
  const rows = f.drain().flatMap(event => event.event === 'messages' ? event.messages : []);
  // The child copy is hidden regardless of which participant delivered it;
  // it never becomes a second message. The parent stays attributed to PEER.
  assert.deepEqual(rows.map((row: any) => row.id), ['G_STD']);
  assert.equal(rows[0].sender, PEER);
});
