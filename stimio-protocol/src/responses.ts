export function parseReply(b: Uint8Array) {
  if (b.length !== 3) throw new Error(`reply length ${b.length}`);
  return { code: b[0], value: (b[1] << 8) | b[2] };
}

/** F3 status word: b15 service, b14-12 sequence, b11 impedance OK, b10-8 error, b7-0 battery */
export function parseStatus(value: number) {
  return { service: (value & 0x8000) !== 0, sequence: (value >> 12) & 7,
    impedanceOk: (value & 0x0800) !== 0, error: (value >> 8) & 7, battery: value & 0xff };
}
export const Sequence = { home: 0, impedance: 1, stim: 2, finished: 3 } as const;

/** The firmware accepts Start even with bad impedance, so the app must check this first. */
export function canStart(value: number) {
  const s = parseStatus(value);
  return !s.service && s.sequence === Sequence.impedance && s.impedanceOk && s.error === 0;
}

function fields(text: string, end: string, count: number): number[] {
  if (!text.endsWith(end)) throw new Error('incomplete message');
  const parts = text.slice(0, -end.length).replace(/,$/, '').split(',').map((s) => s.trim());
  if (parts.length !== count || !parts.every((s) => /^-?\d+(\.\d+)?$/.test(s)))
    throw new Error(`bad message: ${text}`);
  return parts.map(Number);
}

/** F5: voltage in V, impedance in kOhm, remaining in seconds */
export function parseMeasurements(text: string) {
  const f = fields(text, '***', 9);
  const chan = (i: number) => ({ id: f[i], current: f[i + 1], voltage: f[i + 2], impedance: f[i + 3] });
  return { a: chan(0), b: chan(4), remainingSeconds: f[8] };
}

/** EE: frequency returned in Hz */
export function parseSettings(text: string) {
  const [serial, mode, amplitude, offset, freq10, phase, period, pulseWidth,
    stimTime, riseTime, fallTime, shamRamp, sham, remainingSeconds] = fields(text, '*', 14);
  return { serial, mode, amplitude, offset, frequency: freq10 / 10, phase, period, pulseWidth,
    stimTime, riseTime, fallTime, shamRamp, sham: sham === 1, remainingSeconds };
}

/** Joins BLE notification chunks until the terminator arrives. Call reset() on timeout or disconnect. */
export class TextAssembler {
  private buf = '';
  private end: string;
  private code: number;
  private skip = 0;
  /** code: 0xEE or 0xF5. The firmware sends a 3-byte reply before the text. */
  constructor(code: 0xee | 0xf5) { this.code = code; this.end = code === 0xf5 ? '***' : '*'; }
  push(chunk: Uint8Array): string | null {
    if (!this.buf && !this.skip && chunk[0] === this.code) this.skip = 3;
    const n = Math.min(this.skip, chunk.length);
    this.skip -= n;
    this.buf += String.fromCharCode(...chunk.subarray(n)).replace(/\0/g, '');
    if (this.buf.length > 128) { this.reset(); throw new Error('message too long'); }
    if (!this.buf.endsWith(this.end)) return null;
    const msg = this.buf;
    this.reset();
    return msg;
  }
  reset() { this.buf = ''; this.skip = 0; }
}
