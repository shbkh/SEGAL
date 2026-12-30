import { useEffect, useRef, useState } from 'react';
import { Alert, PermissionsAndroid, Platform, Pressable, SafeAreaView, ScrollView, Text, TextInput, Vibration, View } from 'react-native';
import BleManager from 'react-native-ble-manager';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useKeepAwake } from 'expo-keep-awake';
import { connectBle } from './src/ble';
import { Mode } from './src/commands';
import { Sequence } from './src/responses';
import { Session, type Config, type State } from './src/session';

const Btn = ({ title, onPress, color = '#1565c0', off = false }: { title: string; onPress: () => void; color?: string; off?: boolean }) => (
  <Pressable disabled={off} onPress={onPress} style={{ backgroundColor: off ? '#999' : color, padding: 14, borderRadius: 8, marginVertical: 6 }}>
    <Text style={{ color: '#fff', textAlign: 'center', fontSize: 17 }}>{title}</Text>
  </Pressable>
);
const T = ({ children, big = false }: { children: React.ReactNode; big?: boolean }) => (
  <Text style={{ textAlign: 'right', writingDirection: 'rtl', fontSize: big ? 36 : 16, marginVertical: 4, color: '#111' }}>{children}</Text>
);
const Field = ({ label, value, set }: { label: string; value: string; set: (v: string) => void }) => (
  <View>
    <T>{label}</T>
    <TextInput value={value} onChangeText={set} keyboardType="decimal-pad" style={{ borderWidth: 1, borderColor: '#aaa', borderRadius: 6, padding: 8, color: '#111' }} />
  </View>
);

type Form = Record<string, string>;
const channel = { amplitude: '200', offset: '0', frequency: '10', phase: '0', period: '100', pulseWidth: '10' };
const modes = ['خاموش', ...Object.keys(Mode)];

function toConfig(a: Form, b: Form, s: Form, sham: boolean): Config {
  const ch = (f: Form) => {
    const mode = Number(f.mode);
    const periodic = mode === Mode.tACS || mode === Mode.tRNS;
    return {
      mode, amplitude: Number(f.amplitude), offset: Number(f.offset),
      frequency: periodic ? Number(f.frequency) : undefined,
      phase: mode === Mode.tACS ? Number(f.phase) : undefined,
      period: mode === Mode.tPCS ? Number(f.period) : undefined,
      pulseWidth: mode === Mode.tPCS ? Number(f.pulseWidth) : undefined,
    };
  };
  return { a: ch(a), b: ch(b), stimMinutes: Number(s.stim), riseSeconds: Number(s.rise), fallSeconds: Number(s.fall), sham, shamRamp: Number(s.ramp) };
}

const SAVED = 'deviceId';
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function askPermissions() {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 23) return;
  const P = PermissionsAndroid.PERMISSIONS;
  await PermissionsAndroid.requestMultiple(Number(Platform.Version) >= 31 ? [P.BLUETOOTH_SCAN, P.BLUETOOTH_CONNECT] : [P.ACCESS_FINE_LOCATION]);
}

export default function App() {
  useKeepAwake();
  const [saved, setSaved] = useState<string | null | undefined>(undefined); // undefined = still loading
  const seen = useRef(new Set<string>());
  const [devices, setDevices] = useState<{ id: string; name?: string }[]>([]);
  const [state, setState] = useState<State | null>(null);
  const [a, setA] = useState<Form>({ ...channel, mode: '1' });
  const [b, setB] = useState<Form>({ ...channel, mode: '0' });
  const [times, setTimes] = useState<Form>({ stim: '20', rise: '30', fall: '30', ramp: '30' });
  const [sham, setSham] = useState(false);
  const [busy, setBusy] = useState(false);
  const session = useRef<Session | null>(null);
  const deviceId = useRef('');

  const act = async (job: () => Promise<unknown>) => {
    setBusy(true);
    try { await job(); } catch (e) { Alert.alert('خطا', (e as Error).message); } finally { setBusy(false); }
  };

  useEffect(() => {
    BleManager.start({ showAlert: false });
    AsyncStorage.getItem(SAVED).then(setSaved, () => setSaved(null));
    const sub = BleManager.onDiscoverPeripheral((p: any) => {
      seen.current.add(p.id);
      if (p.name) setDevices((d) => (d.some((x) => x.id === p.id) ? d : [...d, p]));
    });
    return () => sub.remove();
  }, []);

  const scan = () => act(async () => {
    await askPermissions();
    setDevices([]);
    await BleManager.scan({ serviceUUIDs: [], seconds: 6 });
  });

  const open = async (id: string, cancelled = () => false) => {
    const link = await connectBle(id);
    const s = new Session(link);
    try {
      await s.poll(); // read only
      if (cancelled()) throw new Error('cancelled');
    } catch (e) { s.close(); throw e; }
    deviceId.current = id;
    session.current = s;
    s.onChange = setState;
    setState(s.state);
  };

  const connect = (id: string) => act(async () => {
    await open(id);
    await AsyncStorage.setItem(SAVED, id);
    setSaved(id);
  });

  // saved device: connect as soon as it is seen. Android limits how often a scan may start.
  const connected = state !== null;
  useEffect(() => {
    if (!saved || connected) return;
    let stopped = false;
    (async () => {
      await askPermissions();
      while (!stopped) {
        try {
          seen.current.delete(saved);
          await BleManager.scan({ serviceUUIDs: [], seconds: 5 });
          for (let i = 0; i < 25 && !stopped && !seen.current.has(saved); i++) await wait(200);
          if (!stopped && seen.current.has(saved)) {
            await BleManager.stopScan();
            await open(saved, () => stopped);
            return;
          }
        } catch {}
        await wait(3000);
      }
    })();
    return () => { stopped = true; BleManager.stopScan().catch(() => {}); };
  }, [saved, connected]);

  const forget = async () => {
    await AsyncStorage.removeItem(SAVED);
    session.current?.close();
    session.current = null;
    setState(null);
    setDevices([]);
    setSaved(null);
  };

  // poll every second while connected
  useEffect(() => {
    if (state?.link !== 'connected') return;
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      const s = session.current!;
      s.poll().catch(() => { if (s.failures >= 3) s.drop(); }).finally(() => { running = false; });
    }, 1000);
    return () => clearInterval(timer);
  }, [state?.link]);

  // on link loss: vibrate and retry; only reads after reconnecting
  useEffect(() => {
    if (state?.link !== 'lost') return;
    Vibration.vibrate([0, 600, 300, 600]);
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        const s = session.current!;
        s.attach(await connectBle(deviceId.current));
        await s.reconnected();
      } catch {} finally { running = false; }
    }, 3000);
    return () => clearInterval(timer);
  }, [state?.link]);

  const s = session.current;
  const seq = state?.status?.sequence;
  const lost = state?.link === 'lost';
  const left = state?.remainingSeconds;
  const clock = left == null ? '--:--' : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;

  const channelForm = (name: string, f: Form, set: (f: Form) => void) => {
    const m = Number(f.mode);
    const field = (key: string, label: string) => <Field key={key} label={label} value={f[key]} set={(v) => set({ ...f, [key]: v })} />;
    return (
      <View style={{ marginBottom: 12 }}>
        <Btn title={`کانال ${name}: ${modes[m]}`} color="#455a64" onPress={() => set({ ...f, mode: String((m + 1) % modes.length) })} />
        {m > 0 && [field('amplitude', 'دامنه (µA)'), field('offset', 'آفست (µA)')]}
        {(m === Mode.tACS || m === Mode.tRNS) && field('frequency', 'فرکانس (Hz)')}
        {m === Mode.tACS && field('phase', 'فاز')}
        {m === Mode.tPCS && [field('period', 'پریود'), field('pulseWidth', 'پهنای پالس')]}
      </View>
    );
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#fff' }}>
      <ScrollView contentContainerStyle={{ padding: 16, paddingTop: 40 }}>
        {lost && (
          <View style={{ backgroundColor: '#ffcdd2', padding: 12, borderRadius: 8 }}>
            <T>DISCONNECTED - ارتباط قطع شد. تحریک ممکن است روی دستگاه ادامه داشته باشد.</T>
          </View>
        )}
        {state && <T>{lost ? '● ارتباط قطع است' : '● متصل'}</T>}
        {!state ? saved === undefined ? null : saved ? (
          <>
            <T>در انتظار دستگاه… بلوتوث گوشی و دستگاه را روشن کنید.</T>
            <Btn title="فراموش کردن دستگاه" color="#455a64" onPress={forget} />
          </>
        ) : (
          <>
            <Btn title="جستجوی دستگاه" onPress={scan} off={busy} />
            {devices.map((d) => <Btn key={d.id} title={d.name ?? d.id} color="#455a64" onPress={() => connect(d.id)} off={busy} />)}
          </>
        ) : state.status?.service ? (
          <T>دستگاه در حالت سرویس است.</T>
        ) : seq === Sequence.home ? (
          <>
            {channelForm('A', a, setA)}
            {channelForm('B', b, setB)}
            <View style={{ height: 2, backgroundColor: '#90a4ae', marginVertical: 12 }} />
            <T>زمان‌بندی و Sham</T>
            {[['stim', 'زمان تحریک (دقیقه)'], ['rise', 'زمان رایز (ثانیه)'], ['fall', 'زمان فال (ثانیه)'], ['ramp', 'رمپ Sham (ثانیه)']].map(([k, label]) => (
              <Field key={k} label={label} value={times[k]} set={(v) => setTimes({ ...times, [k]: v })} />
            ))}
            <Btn title={`Sham: ${sham ? 'روشن' : 'خاموش'}`} color="#455a64" onPress={() => setSham(!sham)} />
            <Btn title="ارسال و تست امپدانس" off={busy || lost} onPress={() => act(async () => { await s!.configure(toConfig(a, b, times, sham)); await s!.testImpedance(); })} />
            <Btn title="فراموش کردن دستگاه" color="#455a64" off={busy} onPress={forget} />
          </>
        ) : (
          <>
            <T>{seq === Sequence.impedance ? 'تست امپدانس' : seq === Sequence.stim ? 'در حال تحریک' : 'پایان جلسه'}</T>
            {seq !== Sequence.impedance && <T big>{clock}</T>}
            {lost && <T>آخرین مقادیر دریافت‌شده:</T>}
            <View style={{ opacity: state.stale ? 0.4 : 1 }}>
              {state.measurements && seq !== Sequence.finished && [state.measurements.a, state.measurements.b].map((m, i) => (
                <T key={i}>{`کانال ${'AB'[i]}:  ${m.current} µA  |  ${m.voltage} V  |  ${m.impedance} kΩ`}</T>
              ))}
            </View>
            {seq === Sequence.impedance && (
              <>
                <T>{state.status?.impedanceOk ? 'امپدانس مناسب است' : 'امپدانس مناسب نیست؛ الکترودها را بررسی کنید'}</T>
                <Btn title="تست دوباره" off={busy || lost} onPress={() => act(() => s!.testImpedance())} />
                <Btn title="شروع تحریک" color="#2e7d32" off={busy || lost || !state.status?.impedanceOk} onPress={() => act(() => s!.start())} />
              </>
            )}
            <Btn title={seq === Sequence.stim ? 'توقف' : 'بازگشت'} color="#c62828" off={lost} onPress={() => act(() => s!.stop())} />
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
