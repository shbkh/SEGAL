import * as c from './commands.ts';
import * as r from './responses.ts';

export interface Transport {
  write(data: Uint8Array): Promise<void>;
  onData(cb: (chunk: Uint8Array) => void): void;
  onDisconnect(cb: () => void): void;
  close?(): Promise<void>;
}
export interface ChannelConfig {
  mode: number; amplitude: number; offset: number;
  frequency?: number; phase?: number; period?: number; pulseWidth?: number;
}
export interface Config { a: ChannelConfig; b: ChannelConfig; stimMinutes: number; riseSeconds: number; fallSeconds: number; sham: boolean; shamRamp: number }
export interface State {
  link: 'connected' | 'lost';
  stale: boolean;
  status: ReturnType<typeof r.parseStatus> | null;
  remainingSeconds: number | null; // frozen at the last received value while the link is lost
  measurements: ReturnType<typeof r.parseMeasurements> | null;
}

export function validate(cfg: Config) {
  if (cfg.riseSeconds < 1 || cfg.fallSeconds < 1) throw new RangeError('rise/fall must be >= 1 s');
  if (cfg.stimMinutes < 1) throw new RangeError('stim time must be >= 1 min');
  for (const ch of [cfg.a, cfg.b]) {
    if (ch.mode === c.Mode.tDCS || ch.mode === c.Mode.tACS || ch.mode === c.Mode.tRNS || ch.mode === c.Mode.tPCS) {
      if (ch.amplitude + ch.offset > 2000) throw new RangeError('amplitude + offset > 2000 uA');
    }
    if ((ch.mode === c.Mode.tACS || ch.mode === c.Mode.tRNS) && !ch.frequency) throw new RangeError('frequency required');
    if (ch.mode === c.Mode.tPCS && !(ch.pulseWidth! > 0 && ch.period! > ch.pulseWidth!)) throw new RangeError('need 0 < pulseWidth < period');
  }
}

export class Session {
  state: State = { link: 'connected', stale: false, status: null, remainingSeconds: null, measurements: null };
  onChange: (s: State) => void = () => {};
  private t!: Transport;
  private timeout: number;
  private queue: Promise<unknown> = Promise.resolve();
  private epoch = 0; // bumped on stop/disconnect to drop queued work
  failures = 0; // consecutive timeouts
  private pending: { feed: (b: Uint8Array) => void; fail: (e: Error) => void } | null = null;

  constructor(t: Transport, timeout = 2500) {
    this.timeout = timeout;
    this.attach(t);
  }

  /** Bind a (new) link. After a reconnect call attach() and then reconnected(). */
  attach(t: Transport) {
    this.t = t;
    this.failures = 0;
    t.onData((b) => this.pending?.feed(b));
    t.onDisconnect(() => this.markLost());
  }

  private markLost() {
    this.epoch++;
    this.pending?.fail(new Error('disconnected'));
    this.set({ link: 'lost', stale: true }); // the device keeps running
  }

  /** Force a reconnect when the link looks alive but nothing answers. */
  drop() {
    this.markLost();
    this.t.close?.().catch(() => {});
  }

  /** Leave this device for good. */
  close() {
    this.onChange = () => {};
    this.drop();
  }

  private set(p: Partial<State>) { this.state = { ...this.state, ...p }; this.onChange(this.state); }

  /** One command at a time: the firmware has a single 3-byte receive buffer. */
  private run<T>(job: () => Promise<T>): Promise<T> {
    const epoch = this.epoch;
    const next = this.queue.then(() => {
      if (epoch !== this.epoch) throw new Error('cancelled');
      if (this.state.link !== 'connected') throw new Error('not connected');
      return job();
    });
    this.queue = next.catch(() => {});
    return next;
  }

  private exchange<T>(cmd: Uint8Array, accept: (b: Uint8Array) => T | null): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.pending = null; };
      const ok = (v: T) => { this.failures = 0; done(); resolve(v); };
      const fail = (e: Error) => { done(); reject(e); };
      const timer = setTimeout(() => (this.failures++, fail(new Error(`timeout 0x${cmd[0].toString(16)}`))), this.timeout);
      this.pending = {
        fail,
        feed: (b) => {
          try { const v = accept(b); if (v !== null) ok(v); } catch (e) { fail(e as Error); }
        },
      };
      this.t.write(cmd).catch(fail);
    });
  }

  private reply(cmd: Uint8Array) {
    let buf: number[] = []; // a 3-byte reply may arrive in pieces
    return this.exchange(cmd, (chunk) => {
      buf.push(...chunk);
      while (buf.length && buf[0] !== cmd[0]) buf.shift();
      return buf.length >= 3 ? r.parseReply(Uint8Array.from(buf.slice(0, 3))).value : null;
    });
  }
  /** Retry once. Only for read commands: never for settings or Start. */
  private async retry<T>(job: () => Promise<T>): Promise<T> {
    const epoch = this.epoch;
    try { return await job(); } catch (e) {
      if (epoch !== this.epoch) throw e;
      return job();
    }
  }
  private text(cmd: Uint8Array) {
    const a = new r.TextAssembler(cmd[0] as 0xee | 0xf5);
    return this.exchange(cmd, (b) => a.push(b));
  }
  private async status() {
    const value = await this.retry(() => this.reply(c.readStatus()));
    const status = r.parseStatus(value);
    this.set({ status });
    return { value, status };
  }

  configure(cfg: Config) {
    validate(cfg);
    const list: Uint8Array[] = [];
    [cfg.a, cfg.b].forEach((ch, i) => {
      list.push(c.setMode(i, ch.mode));
      if (ch.mode === 0) return;
      list.push(c.setParam(i, 'amplitude', ch.amplitude), c.setParam(i, 'offset', ch.offset));
      for (const p of ['frequency', 'phase', 'period', 'pulseWidth'] as const)
        if (ch[p] !== undefined) list.push(c.setParam(i, p, ch[p]!));
    });
    list.push(c.setStimMinutes(cfg.stimMinutes), c.setRiseSeconds(cfg.riseSeconds), c.setFallSeconds(cfg.fallSeconds),
      c.setSham(cfg.sham), c.setShamRamp(cfg.shamRamp));
    return this.run(async () => {
      if ((await this.status()).status.sequence !== r.Sequence.home) throw new Error('device is not on home page');
      for (const cmd of list) await this.reply(cmd);
    });
  }

  testImpedance() { return this.run(async () => { await this.reply(c.testImpedance()); }); }

  start() {
    return this.run(async () => {
      if (!r.canStart((await this.status()).value)) throw new Error('start blocked: check impedance');
      await this.reply(c.start());
    });
  }

  /** Jumps ahead of queued work. Also used to return the device home after a session. */
  stop() {
    this.epoch++;
    return this.run(async () => { await this.reply(c.stop()); });
  }

  /** Read only. Call about once a second. */
  poll() {
    return this.run(async () => {
      const { status } = await this.status();
      if (status.sequence === r.Sequence.impedance || status.sequence === r.Sequence.stim) {
        const m = await this.retry(async () => r.parseMeasurements(await this.text(c.readMeasurements())));
        this.set({ measurements: m, remainingSeconds: m.remainingSeconds, stale: false });
      } else {
        const remaining = status.sequence === r.Sequence.finished ? await this.retry(() => this.reply(c.readRemaining())) : null;
        this.set({ remainingSeconds: remaining, stale: false });
      }
    });
  }

  /** After the BLE link is back: refresh by reading, never resend parameters or Start. */
  reconnected() {
    this.set({ link: 'connected' });
    return this.poll();
  }
}
