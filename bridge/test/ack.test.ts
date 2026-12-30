import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.ts';
import { start } from './harness.ts';

const PN = '919800000001@s.whatsapp.net';

test('large history events resume in order after a full pipe and partial acknowledgements', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dak-replay-'));
  const store = new Store(join(dir, 'bridge.db'));
  const text = 'x'.repeat(128 * 1024);
  for (let i = 1; i <= 55; i++) {
    store.push({ event: 'messages', origin: 'history', messages: [
      { chat: PN, id: String(i), ts: i, fromMe: true, kind: 'text', status: 2, text },
    ] });
  }
  store.close();

  const b = start(dir);
  try {
    await b.call('hello', { protocol: 1 });
    await b.until(e => e.seq === 50, 10_000);
    await b.call('ack', { seq: 1 });
    await b.until(e => e.seq === 51, 10_000);
    // A zero acknowledgement acts as a barrier without opening another slot.
    await b.call('ack', { seq: 0 });
    assert.equal(b.events.length, 51);
    await b.call('ack', { seq: 51 });
    await b.until(e => e.seq === 55, 10_000);
    assert.equal(b.events.length, 55);
    for (const [i, event] of b.events.entries()) {
      assert.equal(event.seq, i + 1);
      assert.equal(event.messages[0].id, String(i + 1));
      assert.equal(event.messages[0].text, text);
    }
  } finally {
    await b.clean();
  }
});

test('invalid ack sequences return an error and do not stall later delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dak-ack-'));
  const store = new Store(join(dir, 'bridge.db'));
  for (let i = 0; i < 51; i++) store.push({ event: 'delete', chat: PN, id: `M${i}` });
  store.close();

  const b = start(dir);
  try {
    await b.call('hello', { protocol: 1 });
    await b.until(() => b.events.length >= 50, 10_000);
    assert.equal(b.events.length, 50, 'window filled before any acknowledgement');
    assert.equal(b.events[0].seq, 1);
    assert.equal(b.events[49].seq, 50);

    const invalidSequences: unknown[] = [undefined, null, 'abc', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity];
    for (const seq of invalidSequences) {
      const params = seq === undefined ? {} : { seq };
      await assert.rejects(b.call('ack', params), /acknowledgement/i, `seq ${String(seq)} must be rejected`);
    }
    // Raw Infinity/NaN-like JSON numbers and non-object requests must not wedge the bridge either.
    b.child.stdin.write('{"id":999,"method":"ack","params":{"seq":1e999}}\n');
    assert.equal(b.events.length, 50, 'invalid acks do not acknowledge pending events');
    assert.equal(await b.call('ack', { seq: 50 }), null);
    await b.until(() => b.events.length >= 51, 10_000);
    assert.equal(b.events[50].seq, 51, 'flush continues after invalid acknowledgements were rejected');
  } finally {
    await b.clean();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-object JSONL requests are rejected without crashing the bridge', async () => {
  const b = start();
  try {
    assert.equal((await b.call('hello', { protocol: 1 })).protocol, 1);
    for (const line of ['null', '[]', '42', '"text"', 'true']) b.child.stdin.write(`${line}\n`);
    assert.equal(await b.call('ack', { seq: 0 }), null);
    await b.call('shutdown');
    assert.equal(await b.exited, 0);
  } finally {
    await b.clean();
  }
});
