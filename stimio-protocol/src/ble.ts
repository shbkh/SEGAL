// Adapter for react-native-ble-manager. Not covered by the tests: needs a phone and the device.
import BleManager from 'react-native-ble-manager';
import type { Transport } from './session.ts';

/** As in the original app, the characteristics are discovered by their properties (no fixed UUIDs). */
export async function connectBle(id: string): Promise<Transport & { close(): Promise<void> }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      BleManager.connect(id),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('connect timeout')), 8000); }),
    ]);
  } catch (e) {
    BleManager.disconnect(id).catch(() => {});
    throw e;
  } finally { clearTimeout(timer); }
  const info = await BleManager.retrieveServices(id);
  const tx = info.characteristics?.find((x: any) => x.properties.WriteWithoutResponse);
  const rx = info.characteristics?.find((x: any) => x.properties.Notify && x.service === tx?.service);
  if (!tx || !rx) { await BleManager.disconnect(id); throw new Error('UART characteristics not found'); }
  await BleManager.startNotification(id, rx.service, rx.characteristic);

  let data: (b: Uint8Array) => void = () => {};
  let lost: () => void = () => {};
  const s1 = BleManager.onDidUpdateValueForCharacteristic((e: any) => {
    if (e.peripheral === id && e.characteristic === rx.characteristic) data(Uint8Array.from(e.value));
  });
  const s2 = BleManager.onDisconnectPeripheral((e: any) => {
    if (e.peripheral !== id) return;
    s1.remove(); s2.remove(); lost();
  });
  return {
    write: (b) => BleManager.writeWithoutResponse(id, tx.service, tx.characteristic, Array.from(b)),
    onData: (cb) => { data = cb; },
    onDisconnect: (cb) => { lost = cb; },
    close: () => { s1.remove(); s2.remove(); return BleManager.disconnect(id); },
  };
}
