import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectFailure, connectId, mdnsSerial, parseMdns, parseWifiIp } from '../lib/wifi.js';
import { wifiTwin } from '../lib/android.js';

test('adb mdns services lines → name, type, address', () => {
  const text = 'List of discovered mdns services\nadb-R83Y30R6V6M-qiMEaN\t_adb-tls-connect._tcp\t192.168.1.15:40459\nadb-XYZ-abc\t_adb-tls-pairing._tcp.\t192.168.1.20:37199\n';
  assert.deepEqual(parseMdns(text), [
    { name: 'adb-R83Y30R6V6M-qiMEaN', type: '_adb-tls-connect._tcp', address: '192.168.1.15:40459' },
    { name: 'adb-XYZ-abc', type: '_adb-tls-pairing._tcp', address: '192.168.1.20:37199' },
  ]);
  assert.equal(mdnsSerial('adb-R83Y30R6V6M-qiMEaN'), 'R83Y30R6V6M');
  assert.equal(mdnsSerial('adb-R83Y30R6V6M-qiMEaN._adb-tls-connect._tcp'), 'R83Y30R6V6M');
});

test("the phone's Wi-Fi address, from ip addr or else ip route", () => {
  assert.equal(parseWifiIp('53: wlan0: <UP>\n    inet 192.168.1.15/24 brd 192.168.1.255 scope global wlan0'), '192.168.1.15');
  assert.equal(parseWifiIp('', '192.168.0.0/24 dev wlan0 proto kernel scope link src 192.168.0.7'), '192.168.0.7');
  assert.equal(parseWifiIp('', ''), null);
});

test('-d <usb serial> finds the same phone over Wi-Fi once the cable is out', () => {
  const ids = ['emulator-5554', 'adb-R83Y30R6V6M-qiMEaN._adb-tls-connect._tcp', '192.168.1.20:5555'];
  assert.equal(wifiTwin('R83Y30R6V6M', ids, () => assert.fail('no need to ask')), 'adb-R83Y30R6V6M-qiMEaN._adb-tls-connect._tcp');
  assert.equal(wifiTwin('ABC', ids, (id) => (id === '192.168.1.20:5555' ? 'ABC' : '')), '192.168.1.20:5555');
  assert.equal(wifiTwin('NOPE', ids, () => ''), null);
});

test('the runner looktap downloads is the version its manifest builds, and it is the Wi-Fi keeper too', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const { COMPANION_VERSION } = await import('../lib/companion.js');
  const manifest = readFileSync(new URL('../native/android-app/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.equal(Number(/android:versionCode="(\d+)"/.exec(manifest)[1]), COMPANION_VERSION);
  // The keeper's boot receiver and job live in the runner now; only adb's shell may switch Keep (Arm).
  assert.match(manifest, /RECEIVE_BOOT_COMPLETED/);
  // Keep the screen on: Stay awake (a secure setting) and the screen timeout (WRITE_SETTINGS, an app op).
  assert.match(manifest, /android\.permission\.WRITE_SETTINGS/);
  assert.match(manifest, /<receiver android:name="\.Receiver"/);
  assert.match(manifest, /<receiver android:name="\.Arm" android:exported="true" android:permission="android\.permission\.WRITE_SECURE_SETTINGS">/);
  assert.match(manifest, /<service android:name="\.Keeper"/);
  assert.equal(existsSync(new URL('../native/android-wifi', import.meta.url)), false);
});

test('connect: the address on the debugging screen → adb id, port 5555 when left out', () => {
  assert.equal(connectId('192.168.1.96'), '192.168.1.96:5555');
  assert.equal(connectId('192.168.1.96:37123'), '192.168.1.96:37123');
  assert.equal(connectId('watch.local'), 'watch.local:5555');
  assert.equal(connectId('not an address'), null);
  assert.equal(connectId(''), null);
  assert.equal(connectId(undefined), null);
});

test("connect: what adb connect's answer means", () => {
  const id = '192.168.1.96:5555';
  assert.equal(connectFailure('connected to 192.168.1.96:5555', id), null);
  assert.equal(connectFailure('already connected to 192.168.1.96:5555', id), null);
  assert.equal(connectFailure('', id), null); // still waiting: the device is asking "Allow debugging?"
  assert.match(connectFailure("failed to connect to '192.168.1.96:5555': No route to host", id), /Local Network/);
  assert.match(connectFailure("failed to connect to '192.168.1.96:5555': Connection refused", id), /Debug|debugging over Wi-Fi is off/);
  assert.match(connectFailure("failed to connect to '192.168.1.96:5555': Operation timed out", id), /same Wi-Fi/);
});
