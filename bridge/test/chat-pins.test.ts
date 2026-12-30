/** Chats pinned in WhatsApp before linking, through Baileys' own event buffer and app-state codec. */
import assert from 'node:assert/strict';
import { createCipheriv, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { chatModificationToAppPatch, encodeSyncdPatch, getMediaKeys, makeEventBuffer, newLTHashState, processSyncAction, proto } from 'baileys';
import type { BinaryNode, ChatModification, WASocket } from 'baileys';
import { waLogger } from '../src/log.ts';
import { Store } from '../src/store.ts';
import { WhatsApp } from '../src/wa.ts';

const ME = '15550000000@s.whatsapp.net';
const PN = '15550000001@s.whatsapp.net';
const LID = '5550001@lid';
const GROUP = '120363000000000001@g.us';
const KEY_ID = Buffer.from('synthetic').toString('base64');
const KEY = proto.Message.AppStateSyncKeyData.create({ keyData: randomBytes(32) });
const realFetch = globalThis.fetch;

let dir: string, store: Store, wa: WhatsApp, ev: ReturnType<typeof makeEventBuffer>, creds: any, keys: Record<string, unknown>;
let queries: BinaryNode[], pages: (() => Promise<BinaryNode>)[], known: Record<string, string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dak-pins-'));
  store = new Store(join(dir, 'bridge.db'));
  store.setDone('names');
  ev = makeEventBuffer(waLogger);
  creds = { accountSyncCounter: 0 };
  keys = { [KEY_ID]: KEY };
  queries = [];
  pages = [];
  known = {};
  wa = new WhatsApp(dir, store, () => {}, () => {});
  wa.attach({
    ev, user: { id: ME, username: 'fixture' }, getStatus: () => 'open', destroy: async () => {},
    fetchBlocklist: async () => [], groupFetchAllParticipating: async () => ({}),
    authState: { creds, keys: { get: async (type: string, ids: string[]) =>
      Object.fromEntries(ids.filter(id => type === 'app-state-sync-key' && keys[id]).map(id => [id, keys[id]])), set: async () => {} } },
    query: async (node: BinaryNode) => {
      if (node.attrs.xmlns !== 'w:sync:app:state') return { tag: 'iq', attrs: {} };
      queries.push(node);
      return pages.shift()!();
    },
    fetchPrivacySettings: async () => ({}),
    signalRepository: { lidMapping: { getPNsForLIDs: async (lids: string[]) => lids.filter(l => known[l]).map(lid => ({ lid, pn: known[lid] })) } },
  } as unknown as WASocket, async () => {});
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  await wa.close();
  ev.destroy();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const conversation = (id: string, extra: object = {}) =>
  proto.Conversation.decode(proto.Conversation.encode({ id, conversationTimestamp: 1_700_000_000, ...extra }).finish());
const history = (...chats: proto.IConversation[]) => ev.emit('messaging-history.set', {
  chats, contacts: [], messages: [], isLatest: true, syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
} as any);
/** A pin action from the phone, handled the way Baileys does during (`first`) or after the initial sync. */
const pin = (id: string, pinned: boolean, first: boolean) => processSyncAction(
  { syncAction: { value: { timestamp: 1_700_000_000_000, pinAction: { pinned } } }, index: ['pin_v1', id] } as any,
  ev, { id: ME }, first ? { accountSettings: { unarchiveChats: false } } : undefined);
const chats = () => store.pending(0).flatMap(e => e.event === 'chats' ? e.chats : []);
/** The pin state the app ends up with. */
const shown = (id: string) => chats().filter(c => c.id === id && c.pinned !== undefined).at(-1)?.pinned;
const settle = () => new Promise(r => setTimeout(r, 50));
const synced = async () => { creds.accountSyncCounter = 1; ev.emit('creds.update', { accountSyncCounter: 1 }); await settle() };
const reopen = async () => { ev.emit('connection.update', { connection: 'open' }); await settle() };

async function patches(...changes: [ChatModification, string, number?][]) {
  let state = newLTHashState();
  const out: proto.ISyncdPatch[] = [];
  for (const [change, chat, at] of changes) {
    const patch = chatModificationToAppPatch(change, chat);
    if (at) patch.syncAction.timestamp = at;
    const encoded = await encodeSyncdPatch(patch, KEY_ID, state, async () => KEY);
    state = encoded.state;
    out.push({ ...encoded.patch, version: { version: state.version } });
  }
  return out;
}
const page = (body: { snapshot?: Uint8Array; patches?: proto.ISyncdPatch[]; more?: boolean }) => async (): Promise<BinaryNode> => ({
  tag: 'iq', attrs: {}, content: [{ tag: 'sync', attrs: {}, content: [{
    tag: 'collection', attrs: { name: 'regular_low', version: '0', has_more_patches: String(!!body.more) },
    content: [
      ...(body.snapshot ? [{ tag: 'snapshot', attrs: {}, content: body.snapshot }] : []),
      { tag: 'patches', attrs: {}, content: (body.patches ?? []).map(p => ({ tag: 'patch', attrs: {}, content: proto.SyncdPatch.encode(p).finish() })) },
    ],
  }] }],
});

/** WhatsApp keeps a snapshot as an encrypted file. This serves one without the network. */
async function snapshot(version: number, from: proto.ISyncdPatch[]) {
  const data = proto.SyncdSnapshot.encode({
    version: { version }, keyId: { id: Buffer.from(KEY_ID, 'base64') }, mac: Buffer.alloc(32),
    records: from.flatMap(p => p.mutations!.map(m => m.record!)),
  }).finish();
  const mediaKey = randomBytes(32);
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'md-app-state');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  const file = Buffer.concat([encrypted, createHmac('sha256', macKey!).update(iv).update(encrypted).digest().subarray(0, 10)]);
  globalThis.fetch = async () => new Response(file);
  return proto.ExternalBlobReference.encode({ mediaKey, directPath: '/synthetic', fileSizeBytes: file.length }).finish();
}

test('history that does not mention pins leaves a pinned chat pinned', () => {
  pin(GROUP, true, false);
  history(conversation(GROUP));
  assert.equal(shown(GROUP), true);
});

test('history that does not mention mute or the message timer leaves both on', () => {
  history(conversation(GROUP, { muteEndTime: 1_900_000_000, ephemeralExpiration: 86_400 }));
  history(conversation(GROUP));
  const last = (key: 'mutedUntil' | 'disappearing') => chats().filter(c => c.id === GROUP && c[key] !== undefined).at(-1)?.[key];
  assert.deepEqual([last('mutedUntil'), last('disappearing')], [1_900_000_000, 86_400]);

  ev.emit('chats.update', [{ id: GROUP, muteEndTime: null, ephemeralExpiration: null }] as any);
  assert.deepEqual([last('mutedUntil'), last('disappearing')], [0, 0], 'turning them off still works');
});

test('every way a pin arrives carries the time it was pinned, in milliseconds', async () => {
  const pinnedAt = (id: string) => chats().filter(c => c.id === id).at(-1)?.pinnedAt;
  history(conversation(GROUP, { pinned: 1_600_000_000 }));
  pin(PN, true, false);
  pages.push(page({ patches: await patches([{ pin: true }, '15550000002@s.whatsapp.net', 1_500_000_000_000]) }));
  await synced();
  assert.deepEqual([GROUP, PN, '15550000002@s.whatsapp.net'].map(pinnedAt), [1_600_000_000_000, 1_700_000_000_000, 1_500_000_000_000]);

  pin(PN, false, false);
  assert.equal(pinnedAt(PN), undefined);
});

test('an unpin still arrives, on its own, in history, and merged into a history row', () => {
  pin(GROUP, true, false);
  pin(GROUP, false, false);
  assert.equal(shown(GROUP), false);

  pin(GROUP, true, false);
  history(conversation(GROUP, { pinned: 0 }));
  assert.equal(shown(GROUP), false);

  pin(PN, true, false);
  ev.buffer();
  history(conversation(PN));
  pin(PN, false, true);
  ev.flush();
  assert.equal(shown(PN), false);
});

test('pins Baileys drops during the first sync are read once it ends', async () => {
  // The chats were delivered before their pins, and one pin uses the chat's other id.
  history(conversation(GROUP), conversation(PN, { lidJid: LID }));
  ev.buffer();
  pin(GROUP, true, true);
  pin(LID, true, true);
  ev.flush();
  assert.deepEqual([shown(GROUP), shown(PN)], [undefined, undefined], 'Baileys delivered neither pin');

  pages.push(page({ patches: await patches([{ pin: true }, GROUP], [{ pin: true }, PN]) }));
  await synced();
  assert.deepEqual([shown(GROUP), shown(PN)], [true, true]);
});

test('an account linked earlier gets its pins on the next connection, once', async () => {
  creds.accountSyncCounter = 3;
  pages.push(page({ patches: await patches([{ pin: true }, GROUP]) }));
  await reopen();
  assert.equal(shown(GROUP), true);
  await reopen();
  assert.equal(queries.length, 1);
});

test('nothing is read before the first sync ends, and a failure is retried', async () => {
  await reopen();
  assert.equal(queries.length, 0);

  const saved = await patches([{ pin: true }, GROUP]);
  delete keys[KEY_ID];
  pages.push(page({ patches: saved }));
  await synced();
  assert.equal(shown(GROUP), undefined, 'the key has not arrived');

  keys[KEY_ID] = KEY;
  pages.push(page({ patches: saved }));
  await reopen();
  assert.equal(shown(GROUP), true);
});

test('an error answer is not an empty list, and is retried', async () => {
  pages.push(async () => ({ tag: 'iq', attrs: {}, content: [{ tag: 'sync', attrs: {}, content: [
    { tag: 'collection', attrs: { name: 'regular_low', type: 'error' }, content: [{ tag: 'error', attrs: { code: '500' } }] }] }] }));
  await synced();
  pages.push(page({ patches: await patches([{ pin: true }, GROUP]) }));
  await reopen();
  assert.equal(shown(GROUP), true);
});

test('a pin under a hidden id finds its chat, and never adds a nameless one', async () => {
  const [unknown, hidden] = ['5550002@lid', '5550003@lid'];
  known[LID] = '15550000001:0@s.whatsapp.net';
  history(conversation(PN));
  store.putRaw(hidden, 'M1', 1_700_000_000, Buffer.from('x'));
  pages.push(page({ patches: await patches([{ pin: true }, LID], [{ pin: true }, unknown], [{ pin: true }, hidden]) }));
  await synced();
  assert.deepEqual([shown(PN), shown(LID), shown(unknown), shown(hidden)], [true, undefined, undefined, true]);
});

test('login updates during the read do not start a second one', async () => {
  creds.accountSyncCounter = 1;
  pages.push(page({ patches: await patches([{ pin: true }, GROUP]) }));
  ev.emit('connection.update', { connection: 'open' });
  ev.emit('creds.update', creds);
  await settle();
  assert.deepEqual([queries.length, shown(GROUP)], [1, true]);
});

test('a chat unpinned while the pins are being read stays unpinned', async () => {
  const saved = await patches([{ pin: true }, GROUP], [{ pin: true }, PN]);
  let answer!: () => void;
  const asked = new Promise<void>(r => { answer = r });
  pages.push(async () => { await asked; return page({ patches: saved })() });
  await synced();
  pin(GROUP, false, false);
  answer();
  await settle();
  assert.deepEqual([shown(GROUP), shown(PN)], [false, true]);
});

test('a snapshot and later pages give the current pins and nothing else', async () => {
  const lastMessages = [{ key: { remoteJid: PN, id: 'M1', fromMe: false }, messageTimestamp: 1_700_000_000 }];
  const saved = await patches(
    [{ pin: true }, GROUP, 1_600_000_000_000], [{ pin: true }, PN],
    [{ archive: true, lastMessages }, PN], [{ markRead: false, lastMessages }, PN],
    [{ pin: false }, PN],
  );
  pages.push(page({ snapshot: await snapshot(4, saved.slice(0, 4)), more: true }), page({ patches: saved.slice(4) }));
  await synced();
  assert.deepEqual(chats(), [{ id: GROUP, pinned: true, pinnedAt: 1_600_000_000_000 }]);
  const asked = queries.map(q => ((q.content as BinaryNode[])[0]!.content as BinaryNode[])[0]!.attrs);
  assert.deepEqual(asked, [
    { name: 'regular_low', version: '0', return_snapshot: 'true' },
    { name: 'regular_low', version: '4', return_snapshot: 'false' },
  ]);
});
