import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { log } from './log.ts';
import { PREVIEW_PROXY_BAILEYS, PREVIEW_PROXY_MODE } from './preview-proxy.ts';
import { PROTOCOL_VERSION } from './protocol.ts';
import type { Method, Methods, Outgoing } from './protocol.ts';
import { Store } from './store.ts';
import { WhatsApp } from './wa.ts';

declare const BAILEYS_VERSION: string;
declare const BRIDGE_VERSION: string;

const dir = process.argv[2];
if (!dir) {
  process.stderr.write('usage: bridge <data folder>\n');
  process.exit(2);
}
mkdirSync(dir, { recursive: true });

const write = (o: Outgoing) => process.stdout.write(`${JSON.stringify(o)}\n`);
const store = new Store(join(dir, 'bridge.db'));
store.beginFavoriteSession();

// At most WINDOW events are in flight, so a huge history sync cannot pile up in memory on either side.
const WINDOW = 50;
let closing = false;
let ready = false;
let sent = 0;
let acked = 0;
const flush = () => {
  if (closing || !ready || process.stdout.writableNeedDrain || sent - acked >= WINDOW) return;
  for (const event of store.pendingEvents(sent)) {
    // A full pipe still accepted this event. Leave the rest in SQLite until
    // the desktop catches up, and resume strictly after the accepted event.
    const writable = write(event);
    sent = event.seq;
    if (!writable || sent - acked >= WINDOW) return;
  }
};
process.stdout.on('drain', flush);

let proofMode = false;
let proofAccepted = false;
let connectRequested = false;
const wa = new WhatsApp(dir, store, event => {
  write(event);
  if (!proofMode || event.event !== 'connection') return;
  if (event.state === 'unlinked') ready = false;
  if (event.state === 'open') {
    ready = !!event.user;
    flush();
  }
}, flush, () => ready);

const shutdown = async (code = 0) => {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(code), 3000).unref();
  await wa.close();
  store.endFavoriteSession();
  store.close();
  process.exit(code);
};

const call = async (method: Method, params: never): Promise<unknown> => {
  switch (method) {
    case 'hello': {
      const request = params as Methods['hello']['params'];
      if (proofMode) throw new Error('Account proof has already been requested.');
      if (request.proxy !== undefined) {
        if (ready || connectRequested) throw new Error('Start a new bridge to configure a preview proxy.');
        // Latch before validation: a refusal must never become a direct connect.
        proofMode = true;
      }
      if (request.protocol !== PROTOCOL_VERSION) throw new Error(`protocol ${PROTOCOL_VERSION} required`);
      if (request.proxy !== undefined) {
        if (!request.accountProof || request.proxy?.mode !== PREVIEW_PROXY_MODE) throw new Error('Invalid preview proxy configuration.');
        if (BAILEYS_VERSION !== PREVIEW_PROXY_BAILEYS) throw new Error(`The preview proxy requires Baileys ${PREVIEW_PROXY_BAILEYS}.`);
        wa.configurePreviewProxy(request.proxy.endpoint);
      }
      const hello = { protocol: PROTOCOL_VERSION, store: store.id, bridge: BRIDGE_VERSION, baileys: BAILEYS_VERSION, node: process.versions.node, lockedChats: store.lockedChats() };
      // Protocol 1 callers that do not opt in keep their original replay ordering.
      if (!request.accountProof) {
        ready = true;
        queueMicrotask(flush);
        return hello;
      }
      proofMode = true;
      ready = false;
      const account = await wa.accountProof();
      const { owner, store: expectedStore } = request.accountProof;
      if (account ? !owner || !account.includes(owner) || expectedStore !== store.id : owner !== null) {
        throw new Error('Could not verify the owner of the local WhatsApp history.');
      }
      if (!account && (hello.lockedChats.length || store.hasFavoriteSnapshots() || store.hasHistory())) {
        throw new Error('Could not verify the owner of the local WhatsApp history.');
      }
      if (account && owner) wa.setFavoriteOwner(owner, store.id);
      proofAccepted = true;
      ready = account !== null;
      queueMicrotask(flush);
      return { ...hello, account, ...(request.proxy ? { proxy: PREVIEW_PROXY_MODE } : {}) };
    }
    case 'ack': {
      const seq = (params as { seq?: unknown } | null | undefined)?.seq;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid acknowledgement sequence.');
      if (proofMode && !ready) {
        if (seq === 0) return null;
        throw new Error('The local WhatsApp account has not been verified.');
      }
      acked = Math.max(acked, seq);
      store.ack(acked);
      flush();
      return null;
    }
    case 'connect':
      if (proofMode && !proofAccepted) throw new Error('The local WhatsApp account has not been verified.');
      connectRequested = true;
      return wa.connect();
    case 'pair': return wa.pair(params);
    case 'checkContact': return wa.checkContact(params);
    case 'saveContact': return wa.saveContact(params);
    case 'sendContact': return wa.sendContact(params);
    case 'send': return wa.send(params);
    case 'edit': return wa.edit(params);
    case 'sendFile': return wa.sendFile(params);
    case 'stickerFavorite': return wa.stickerFavorite(params);
    case 'fetchHistory': return wa.fetchHistory(params);
    case 'sendPoll': return wa.sendPoll(params);
    case 'votePoll': return wa.votePoll(params);
    case 'pollResults': return wa.pollResults(params);
    case 'sendLocation': return wa.sendLocation(params);
    case 'react': return wa.react(params);
    case 'forward': return wa.forward(params);
    case 'star': return wa.star(params);
    case 'pin': return wa.pin(params);
    case 'remove': return wa.remove(params);
    case 'read': return wa.read(params);
    case 'replyInteractive': return wa.replyInteractive(params);
    case 'markPlayed': return wa.markPlayed(params);
    case 'postStatus': return wa.postStatus(params);
    case 'statusMedia': return wa.statusMedia(params);
    case 'viewStatus': return wa.viewStatus(params);
    case 'typing': return wa.typing(params);
    case 'presence': return wa.presence(params);
    case 'watch': return wa.watch(params);
    case 'download': return wa.download(params);
    case 'profilePhoto': return wa.profilePhoto(params);
    case 'fullPhoto': return wa.fullPhoto(params);
    case 'modify': return wa.modify(params);
    case 'chatLockState': return wa.chatLockState(params);
    case 'seedRaw': return wa.seedRaw(params);
    case 'setChatFavorite': return wa.setChatFavorite(params);
    case 'disappearing': return wa.disappearing(params);
    case 'block': return wa.block(params);
    case 'fetchBlocklist': return wa.fetchBlocklist();
    case 'clear': return wa.clear(params);
    case 'clearKeepStarredAvailable': return wa.clearKeepStarredAvailable(params);
    case 'clearKeepStarred': return wa.clearKeepStarred(params);
    case 'deleteChat': return wa.deleteChat(params);
    case 'leave': return wa.leave(params);
    case 'callLink': return wa.callLink(params);
    case 'call': return wa.call(params);
    case 'joinCall': return wa.joinCall(params);
    case 'answer': return wa.answer(params);
    case 'decline': return wa.decline(params);
    case 'hangup': return wa.hangup(params);
    case 'callMute': return wa.callMute(params);
    case 'callSpeakerMute': return wa.callSpeakerMute(params);
    case 'callDevices': return wa.callDevices();
    case 'callDevice': return wa.callDevice(params);
    case 'callVideo': return wa.callVideo(params);
    case 'account': return wa.account();
    case 'setPrivacy': return wa.setPrivacy(params);
    case 'setTimer': return wa.setTimer(params);
    case 'setProfile': return wa.setProfile(params);
    case 'setPhoto': return wa.setPhoto(params);
    case 'createGroup': return wa.createGroup(params);
    case 'groupMetadata': return wa.groupMetadata(params);
    case 'communities': return wa.communities();
    case 'communitySubgroupPreview': return wa.communitySubgroupPreview(params);
    case 'communitySubgroupJoin': return wa.communitySubgroupJoin(params);
    case 'groupEdit': return wa.groupEdit(params);
    case 'groupInviteLink': return wa.groupInviteLink(params);
    case 'groupInvitePreview': return wa.groupInvitePreview(params);
    case 'groupInviteJoin': return wa.groupInviteJoin(params);
    case 'logout':
      if (proofMode && !proofAccepted) throw new Error('Unverified account');
      return wa.logout(proofMode);
    case 'shutdown': setImmediate(() => void shutdown()); return null;
    default: throw new Error(`unknown method ${String(method satisfies never)}`);
  }
};

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async line => {
  let id = 0;
  let method = '';
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Invalid request: expected a JSON object.');
    const m = parsed as { id: number; method: Method; params: never };
    id = m.id;
    method = m.method;
    if (typeof method !== 'string') throw new Error('Invalid request: method must be a string.');
    write({ id, ok: (await call(m.method, m.params ?? ({} as never))) ?? null });
  } catch (e) {
    log('warn', `${method} failed`, e);
    write({ id, error: e instanceof Error ? e.message : String(e) });
  }
});
// The app closed or died: never linger as an orphan holding the session.
input.on('close', () => void shutdown());
process.stdout.on('error', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('unhandledRejection', e => log('error', 'unhandled', e));
process.on('uncaughtException', e => { log('error', 'crashed', e); void shutdown(1) });
