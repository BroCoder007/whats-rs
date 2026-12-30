import { SCHEDULED_MESSAGE_RETENTION_SECONDS } from 'baileys';
import type { CacheStore } from 'baileys';
import type { Store } from './store.ts';

/** Enough for a burst of scheduled messages, while keeping bridge.db bounded. */
export const MAX_SCHEDULED_CACHE_ENTRIES = 4096;
export const MAX_SCHEDULED_CACHE_KEY_BYTES = 512;
export const MAX_SCHEDULED_CACHE_VALUE_BYTES = 256 * 1024;

const utf8Bytes = (value: string) => Buffer.byteLength(value, 'utf8');

/**
 * Baileys' scheduledMessageCache over bridge.db. Values are stored JSON and
 * expire like WhatsApp Web's record; nothing here is logged because pending
 * entries hold encrypted payloads, message keys and reveal keys.
 */
export function createScheduledMessageCache(
  store: Store,
  now: () => number = () => Math.floor(Date.now() / 1000),
): CacheStore {
  const validKey = (key: unknown): key is string =>
    typeof key === 'string' && key.length > 0 && utf8Bytes(key) <= MAX_SCHEDULED_CACHE_KEY_BYTES;
  return {
    get<T>(key: string): Promise<T> | undefined {
      if (!validKey(key)) return undefined;
      const raw = store.getScheduledCache(key, now());
      if (raw === undefined) return undefined;
      try {
        return Promise.resolve(JSON.parse(raw) as T);
      } catch {
        store.deleteScheduledCache(key);
        return undefined;
      }
    },
    async set<T>(key: string, value: T): Promise<void> {
      if (!validKey(key) || value === undefined) return;
      let raw: string | undefined;
      try {
        raw = JSON.stringify(value);
      } catch {
        return;
      }
      if (typeof raw !== 'string' || utf8Bytes(raw) > MAX_SCHEDULED_CACHE_VALUE_BYTES) return;
      const at = now();
      store.setScheduledCache(
        key,
        raw,
        at + SCHEDULED_MESSAGE_RETENTION_SECONDS,
        at,
        MAX_SCHEDULED_CACHE_ENTRIES,
      );
    },
    async del(key: string): Promise<void> {
      if (validKey(key)) store.deleteScheduledCache(key);
    },
    async flushAll(): Promise<void> {
      store.clearScheduledCache();
    },
  };
}
