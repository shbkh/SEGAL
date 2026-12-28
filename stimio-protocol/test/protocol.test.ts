import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as c from '../src/commands.ts';
import * as r from '../src/responses.ts';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex').toUpperCase();
const bytes = (s: string) => new TextEncoder().encode(s);

test('commands', () => {
  assert.equal(hex(c.start()), 'F10000');
  assert.equal(hex(c.stop()), 'F00000');
  assert.equal(hex(c.setMode(0, c.Mode.tDCS)), '080000');
  assert.equal(hex(c.setMode(1, c.Mode.tACS)), '110000');
  assert.equal(hex(c.setParam(0, 'amplitude', 1000)), '4003E8');
  assert.equal(hex(c.setParam(1, 'offset', 500)), '4901F4');
  assert.equal(hex(c.setParam(0, 'frequency', 10.5)), '500069');
  assert.equal(hex(c.readSettings(1)), 'EE0100');
  assert.equal(hex(c.setSham(true)), 'E30001');
  assert.throws(() => c.setParam(0, 'amplitude', 2001), RangeError);
  assert.throws(() => c.setParam(0, 'amplitude', 199), RangeError);
  assert.throws(() => c.setParam(0, 'frequency', 400.1), RangeError);
  assert.throws(() => c.setMode(2, 1), RangeError);
  assert.equal(hex(c.setMode(1, 0)), '010000');
});

test('measurements in chunks', () => {
  const a = new r.TextAssembler(0xf5);
  const msg = '0000,1000,05.2,12.5,0001,0990,05.1,11.0,0600,***';
  assert.equal(a.push(Uint8Array.of(0xf5, 0x20)), null); // header split across chunks
  assert.equal(a.push(Uint8Array.of(0x50, ...bytes(msg.slice(0, 20)))), null);
  assert.equal(a.push(bytes(msg.slice(20, 46))), null);
  const m = r.parseMeasurements(a.push(bytes(msg.slice(46)))!);
  assert.equal(m.b.current, 990);
  assert.equal(m.a.impedance, 12.5);
  assert.equal(m.remainingSeconds, 600);
  assert.throws(() => r.parseMeasurements('0000,1000,***'));
});

test('settings', () => {
  const s = r.parseSettings('0012,0002,1000,0000, 105,0000,0000,0000,0020,0030,0030,0010,0000,1200,*');
  assert.equal(s.frequency, 10.5);
  assert.equal(s.remainingSeconds, 1200);
  assert.equal(s.sham, false);
});

test('start is blocked on bad impedance', () => {
  assert.equal(r.canStart(0x1850), true);
  assert.equal(r.canStart(0x1050), false);
  assert.equal(r.canStart(0x2850), false);
});
