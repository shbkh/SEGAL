import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session, validate, type Config } from '../src/session.ts';

function fake(status: number) {
  let data = (_: Uint8Array) => {};
  let drop = () => {};
  const sent: number[] = [];
  const dev = { status, silent: false };
  const s = new Session({
    async write(b) {
      sent.push(b[0]);
      if (dev.silent) return;
      queueMicrotask(() => {
        data(Uint8Array.of(b[0], dev.status >> 8, dev.status & 0xff));
        if (b[0] === 0xf5) data(new TextEncoder().encode('0000,1000,05.0,05.0,0001,0000,00.0,00.0,0600,***'));
      });
    },
    onData: (cb) => { data = cb; },
    onDisconnect: (cb) => { drop = cb; },
  }, 30);
  return { s, sent, dev, drop: () => drop() };
}

test('start blocked without good impedance', async () => {
  const f = fake(0x1000);
  await assert.rejects(f.s.start(), /impedance/);
  assert.ok(!f.sent.includes(0xf1));
});

test('disconnect freezes time, reconnect only reads', async () => {
  const f = fake(0x2800);
  await f.s.poll();
  f.drop();
  assert.equal(f.s.state.remainingSeconds, 600);
  assert.equal(f.s.state.stale, true);
  f.sent.length = 0;
  await f.s.reconnected();
  assert.deepEqual(f.sent, [0xf3, 0xf5]);
  assert.equal(f.s.state.stale, false);
});

test('timeout and stop priority', async () => {
  const f = fake(0x2800);
  f.dev.silent = true;
  const first = assert.rejects(f.s.poll(), /timeout/);
  const queued = assert.rejects(f.s.poll(), /cancelled/);
  await new Promise((done) => setImmediate(done)); // first command is now in flight
  const stop = assert.rejects(f.s.stop(), /timeout/);
  await Promise.all([first, queued, stop]);
  assert.deepEqual(f.sent, [0xf3, 0xf0]);
});

test('amplitude plus offset limit', () => {
  const ch = { mode: 1, amplitude: 1800, offset: 500 };
  const cfg: Config = { a: ch, b: { ...ch, mode: 0 }, stimMinutes: 20, riseSeconds: 10, fallSeconds: 10, sham: false, shamRamp: 10 };
  assert.throws(() => validate(cfg), /2000/);
});
