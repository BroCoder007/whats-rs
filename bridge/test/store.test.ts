import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.ts';

const PN = '919800000001@s.whatsapp.net';
const LID = '12345@lid';

test('prior history includes both pending events and raw messages', () => {
  const store = new Store(':memory:');
  try {
    assert.equal(store.hasHistory(), false);
    store.push({ event: 'delete', chat: PN, id: 'M1' });
    assert.equal(store.hasHistory(), true);
    store.ack(1);
    assert.equal(store.hasHistory(), false);
    store.putRaw(PN, 'M2', 100, Buffer.from('fixture'));
    assert.equal(store.hasHistory(), true);
  } finally {
    store.close();
  }
});

test('putAlias migrates disappearing-message deadlines so expiry still deletes raw content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dak-store-'));
  const store = new Store(join(dir, 'bridge.db'));
  try {
    store.putRaw(LID, 'M1', 100, Buffer.from('disappearing'));
    store.scheduleExpiry(LID, 'M1', 200);
    assert.equal(store.putAlias(LID, PN), true);
    assert.ok(store.getRaw(PN, 'M1'), 'raw content moves with the alias');

    assert.equal(store.expire(199, chat => chat), false);
    assert.equal(store.expire(200, chat => chat), true);
    assert.equal(store.getRaw(PN, 'M1'), undefined, 'expired message is deleted from raw after migration');
    assert.equal(store.getRaw(LID, 'M1'), undefined);
    assert.deepEqual(store.pending(0).map(({ seq: _seq, ...event }) => event), [
      { event: 'delete', chat: PN, id: 'M1' },
    ]);
    assert.equal(store.expire(201, chat => chat), false, 'deadline row was removed too');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
