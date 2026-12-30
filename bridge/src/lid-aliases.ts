import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** A validated phone-number/LID pair, as JIDs ready for WhatsApp's alias store. */
export interface LidAliasPair {
  lid: string;
  pn: string;
}

export interface LidMappingKeys {
  list?: (type: string) => AsyncIterable<readonly [string, unknown]>;
}

const USER_ID = /^\d{1,64}$/;
const REVERSE_KEY = /^(\d{1,64})_reverse$/;

/**
 * Turn Baileys' `lid-mapping` key/value rows into complete, unambiguous pairs.
 *
 * Baileys stores two kinds of rows:
 * - `<pnUser>` -> `<lidUser>` (forward)
 * - `<lidUser>_reverse` -> `<pnUser>` (reverse)
 *
 * Malformed rows are ignored. If a set of rows connects more than one phone
 * number or more than one LID, the whole ambiguous component is ignored rather
 * than picking an arbitrary winner and attaching messages to the wrong person.
 */
export function lidAliasPairs(entries: Iterable<readonly [unknown, unknown]>): LidAliasPair[] {
  const pnToLids = new Map<string, Set<string>>();
  const lidToPns = new Map<string, Set<string>>();
  const link = (pn: string, lid: string) => {
    let lids = pnToLids.get(pn);
    if (!lids) pnToLids.set(pn, lids = new Set());
    lids.add(lid);
    let pns = lidToPns.get(lid);
    if (!pns) lidToPns.set(lid, pns = new Set());
    pns.add(pn);
  };

  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [key, value] = entry;
    if (typeof key !== 'string' || typeof value !== 'string' || !USER_ID.test(value)) continue;
    const reverse = REVERSE_KEY.exec(key);
    if (reverse) {
      link(value, reverse[1]!);
    } else if (USER_ID.test(key)) {
      link(key, value);
    }
  }

  const pairs: LidAliasPair[] = [];
  const seenPns = new Set<string>();
  for (const start of pnToLids.keys()) {
    if (seenPns.has(start)) continue;
    const pns = new Set([start]);
    const lids = new Set<string>();
    const queue = [start];
    seenPns.add(start);
    while (queue.length) {
      const pn = queue.pop()!;
      for (const lid of pnToLids.get(pn) ?? []) {
        lids.add(lid);
        for (const otherPn of lidToPns.get(lid) ?? []) {
          if (seenPns.has(otherPn)) continue;
          seenPns.add(otherPn);
          pns.add(otherPn);
          queue.push(otherPn);
        }
      }
    }
    if (pns.size !== 1 || lids.size !== 1) continue;
    pairs.push({
      lid: `${[...lids][0]}@lid`,
      pn: `${start}@s.whatsapp.net`,
    });
  }
  return pairs;
}

/** Enumerate aliases already stored in the SQLite auth state through Baileys' key-store API. */
export async function lidAliasesFromKeys(keys: LidMappingKeys | undefined): Promise<LidAliasPair[]> {
  if (typeof keys?.list !== 'function') return [];
  const entries: [string, unknown][] = [];
  try {
    for await (const entry of keys.list('lid-mapping')) {
      if (Array.isArray(entry)) entries.push([entry[0], entry[1]]);
    }
  } catch {
    // A broken or unsupported key store must not prevent the bridge from opening.
  }
  return lidAliasPairs(entries);
}

/**
 * Synchronous SQLite read used by `attach`, so hosts that attach a socket
 * directly (including tests) have the stored aliases before any event fires.
 * Missing, locked or malformed databases simply yield no aliases.
 */
export function readLidAliasesFromSqlite(dir: string): LidAliasPair[] {
  const path = join(dir, 'session.db');
  if (!existsSync(path)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare("SELECT id, value FROM signal_keys WHERE type = 'lid-mapping'").all() as
      { id: unknown; value: unknown }[];
    const entries: [string, unknown][] = [];
    for (const row of rows) {
      if (typeof row.id !== 'string' || typeof row.value !== 'string') continue;
      let value: unknown;
      try {
        value = JSON.parse(row.value);
      } catch {
        continue;
      }
      entries.push([row.id, value]);
    }
    return lidAliasPairs(entries);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* already closed or unusable */ }
  }
}
