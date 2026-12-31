import { decodePatches, decodeSyncdSnapshot, extractSyncdPatches, getBinaryNodeChild, newLTHashState, proto, S_WHATSAPP_NET } from 'baileys';
import type { WASocket } from 'baileys';
import { num } from './convert.ts';

/** The app-state collection WhatsApp keeps chat pins in. */
const COLLECTION = 'regular_low';
const REMOVE = proto.SyncdMutation.SyncdOperation.REMOVE;

/**
 * Chats currently pinned in WhatsApp and when each was pinned, read from the start of the collection.
 * Nothing is stored or emitted: `resyncAppState` would also replay every old
 * read, archive and star action in it over the current inbox.
 */
export async function readPinnedChats(sock: WASocket, options: Parameters<typeof extractSyncdPatches>[1]): Promise<Map<string, number>> {
  const key = async (id: string) => (await sock.authState.keys.get('app-state-sync-key', [id]))[id];
  const host = sock.getMediaHost?.();
  const pinned = new Map<string, number>();
  const apply = (mutations: Awaited<ReturnType<typeof decodePatches>>['mutationMap']) => {
    for (const { index: [type, chat], syncAction, operation } of Object.values(mutations)) {
      if (type !== 'pin_v1' || !chat) continue;
      if (operation !== REMOVE && syncAction.value?.pinAction?.pinned) pinned.set(chat, num(syncAction.value.timestamp) || 1);
      else pinned.delete(chat);
    }
  };
  let state = newLTHashState();
  for (let more = true; more;) {
    const reply = await sock.query({
      tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'w:sync:app:state' },
      content: [{ tag: 'sync', attrs: {}, content: [{
        tag: 'collection',
        attrs: { name: COLLECTION, version: String(state.version), return_snapshot: String(!state.version) },
      }] }],
    });
    if (getBinaryNodeChild(getBinaryNodeChild(reply, 'sync'), 'collection')?.attrs.type === 'error') throw new Error('WhatsApp refused the chat settings');
    const { [COLLECTION]: page } = await extractSyncdPatches(reply, options, host);
    if (!page) throw new Error('WhatsApp returned no chat settings');
    const before = state.version;
    // MAC checks match the socket's own app-state defaults.
    if (page.snapshot) {
      const read = await decodeSyncdSnapshot(COLLECTION, page.snapshot, key, undefined, false);
      pinned.clear();
      apply(read.mutationMap);
      state = read.state;
    }
    const read = await decodePatches(COLLECTION, page.patches, state, key, options, undefined, undefined, false, host);
    apply(read.mutationMap);
    state = read.state;
    more = page.hasMorePatches;
    if (more && state.version <= before) throw new Error('WhatsApp chat settings did not advance');
  }
  return pinned;
}
