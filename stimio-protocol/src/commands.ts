export type Cmd = Uint8Array;
export const Mode = { tDCS: 1, tACS: 2, tRNS: 3, tPCS: 4 } as const;
export const Param = { amplitude: 0, offset: 1, frequency: 2, phase: 3, period: 4, pulseWidth: 5 } as const;
export type ParamName = keyof typeof Param;

function int(v: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(v) || v < min || v > max) throw new RangeError(`${name}=${v} (${min}..${max})`);
  return v;
}
const ch = (c: number) => int(c, 0, 1, 'channel') // firmware MaxCH=2;
const cmd = (code: number, value = 0): Cmd => Uint8Array.of(code, value >> 8, value & 0xff);
const u16 = (v: number, name: string) => int(v, 0, 0xffff, name);

export const stop = () => cmd(0xf0);
export const start = () => cmd(0xf1);
export const testImpedance = () => cmd(0xf2);
export const readStatus = () => cmd(0xf3);
export const readRemaining = () => cmd(0xed);
export const readMeasurements = () => cmd(0xf5);
export const readSettings = (c: number) => cmd(0xee, ch(c) << 8);

export const setMode = (c: number, mode: number) => cmd(int(mode, 0, 4, 'mode') /* 0 = channel off */ * 8 + ch(c));

/** amplitude/offset: uA, frequency: Hz (sent as Hz*10) */
export function setParam(c: number, p: ParamName, value: number): Cmd {
  let v = value;
  if (p === 'amplitude') int(v, 200, 2000, p);
  else if (p === 'offset') { if (v !== 0) int(v, 50, 2000, p); }
  else if (p === 'frequency') v = int(Math.round(value * 10), 1, 4000, 'frequency*10');
  else u16(v, p);
  return cmd(0x40 + Param[p] * 8 + ch(c), v);
}

export const setStimMinutes = (m: number) => cmd(0xe0, u16(m, 'stim'));
export const setRiseSeconds = (s: number) => cmd(0xe1, u16(s, 'rise'));
export const setFallSeconds = (s: number) => cmd(0xe2, u16(s, 'fall'));
export const setSham = (on: boolean) => cmd(0xe3, on ? 1 : 0);
export const setShamRamp = (s: number) => cmd(0xe4, u16(s, 'shamRamp'));
