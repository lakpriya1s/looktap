// A stuck adb link, an unauthorized phone, a hung adb server, a stale log: each is classified and named, every call
// returns within its timeout, and no child process is left behind. Driven by test/fake/adb (see FAKE_ADB_MODE there).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const FAKE = new URL('./fake/', import.meta.url).pathname;
process.env.PATH = `${FAKE.replace(/\/$/, "")}:${process.env.PATH}`;
process.env.LOOKTAP_HOME = mkdtempSync(join(tmpdir(), 'looktap-stuck-'));
process.env.LOOKTAP_ADB_TIMEOUT = '2';
delete process.env.ANDROID_HOME;

const { ADB, StuckError } = await import('../lib/util.js');
const health = await import('../lib/health.js');
const { Android } = await import('../lib/android.js');

const mode = (m, extra = {}) => Object.assign(process.env, { FAKE_ADB_MODE: m, ...extra });
const timed = (fn) => {
  const t = Date.now();
  let value, error;
  try {
    value = fn();
  } catch (e) {
    error = e;
  }
  return { value, error, ms: Date.now() - t };
};
/** Fake adb processes still running (other than `except`). */
const leftovers = (except = []) =>
  spawnSync('pgrep', ['-f', `${FAKE}adb`], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number).filter((p) => !except.includes(p));

test('looktap uses the fake adb', () => {
  assert.equal(ADB, `${FAKE}adb`);
});

test('a device that never answers: unresponsive, within the timeout, nothing left running', () => {
  mode('hang');
  const r = timed(() => health.probe('FAKE123', { fresh: true }));
  assert.equal(r.value.state, 'unresponsive');
  // The probe waits the adb timeout (2 s here) and 5 s more: a link that slow is slow, not stuck.
  assert.equal(r.value.limit, 7000);
  assert.ok(r.ms < 9000, `took ${r.ms} ms`);
  const { text } = health.explain('unresponsive', 'FAKE123', { ms: r.value.limit });
  assert.match(text, /did not answer `adb shell echo ok` in 7 s, though adb lists it: the link to the phone is stalled.*not the adb server/);
  assert.match(text, /looktap wifi -d FAKE123/);
  assert.match(text, /LOOKTAP_ADB_TIMEOUT/);
  assert.doesNotMatch(health.explain('unresponsive', 'emulator-5554').text, /looktap wifi/);
  assert.deepEqual(leftovers(), []);
});

test('a stuck device is never "not installed": every adb call throws what is wrong, in time', () => {
  mode('hang');
  const d = new Android('FAKE123', {});
  const r = timed(() => d.uidOf('com.example.app'));
  assert.ok(r.error instanceof StuckError, r.error?.message);
  assert.doesNotMatch(r.error.message, /not installed/);
  assert.match(r.error.message, /did not answer `adb shell cmd package list` in 2 s, though adb lists it/);
  assert.match(r.error.message, /run looktap doctor -d FAKE123/);
  assert.equal(r.error.layer, 'usb');
  assert.ok(r.ms < 6000, `took ${r.ms} ms`);
  assert.deepEqual(leftovers(), []);
});

test('a device that answers in 4 s: slow, with the latency', () => {
  mode('slow', { FAKE_ADB_DELAY: '3500', LOOKTAP_ADB_TIMEOUT: '2' });
  // Slower than the 2 s adb timeout, but within the probe's 7 s: slow, not stuck.
  const r = timed(() => health.probe('FAKE123', { fresh: true }));
  assert.equal(r.value.state, 'slow');
  assert.ok(r.value.latency >= 3500 && r.value.latency < 6000);
  const { text } = health.explain('slow', 'FAKE123', { latency: r.value.latency });
  assert.match(text, /answers, but slowly \(3\.\d s for a round trip\): looktap waits up to 1[2-9] s for each adb call/);
  assert.match(text, /looktap wifi -d FAKE123/);
});

test('a slow link: every adb call gets at least three round trips, so slow still works', () => {
  assert.equal(health.linkTimeout(15000, null), 15000);
  assert.equal(health.linkTimeout(15000, 900), 15000);
  assert.equal(health.linkTimeout(15000, 9600), 30800);
  assert.equal(health.linkTimeout(15000, 90000), 120000);
  assert.equal(health.linkTimeout(30000, 4000), 30000);
  mode('slow', { FAKE_ADB_DELAY: '3000' });
  // The adb timeout is 2 s: without the probe's round trip this call times out, with it it answers.
  const d = new Android('FAKE123', {});
  assert.ok(timed(() => d.uidOf('com.example.app')).error instanceof StuckError);
  health.forget('FAKE123');
  const p = d.health();
  assert.equal(p.state, 'slow');
  assert.ok(d.latency >= 3000);
  const r = timed(() => d.uidOf('com.example.app'));
  assert.equal(r.error, undefined, r.error?.message);
  assert.equal(r.value, '10123');
  health.forget('FAKE123');
});

test('slow or stalled over USB, but on Wi-Fi too: driven over Wi-Fi, under the same name', () => {
  const WIFI = 'adb-FAKE123-qiMEaN._adb-tls-connect._tcp';
  for (const delay of ['3000', 'hang']) {
    mode('usb-slow', { FAKE_ADB_DELAY: delay });
    health.forget('FAKE123');
    const said = [];
    const p = health.assertHealthy('FAKE123', { warn: (m) => said.push(m), twin: (ids) => ids.find((id) => id.includes('FAKE123')) ?? null });
    assert.equal(p.via, WIFI);
    assert.equal(p.state, 'ok');
    assert.equal(p.over.state, delay === 'hang' ? 'unresponsive' : 'slow');
    assert.match(said[0], delay === 'hang' ? /FAKE123 did not answer over USB in 7 s: driving it over Wi-Fi/ : /FAKE123 answers slowly over USB \(3\.\d s for a round trip\): driving it over Wi-Fi/);
    // Kept for a minute: the next command goes straight to Wi-Fi, without waiting on USB.
    const r = timed(() => health.assertHealthy('FAKE123', { warn: () => assert.fail('said again'), twin: () => assert.fail('looked again') }));
    assert.equal(r.value.via, WIFI);
    assert.ok(r.ms < 1500, `took ${r.ms} ms`);
  }
  // The driver: its adb calls go over Wi-Fi, and it is still known by its USB serial (leases, the activity log).
  const d = new Android('FAKE123', {});
  d.health();
  assert.equal(d.serial, WIFI);
  assert.equal(d.knownAs, 'FAKE123');
  assert.equal(d.uidOf('com.example.app'), '10123');
  // What hello tells the helper, for the runner app's Troubleshoot card: the Wi-Fi round trip, and why not USB.
  const said = d.link();
  assert.ok(said.rtt >= 0 && said.rtt < 1500);
  assert.equal(said.usb.state, 'unresponsive');
  assert.equal(said.usb.latency, null);
  assert.deepEqual(new Android('FAKE123', {}).link(), {});
  health.forget('FAKE123');
  assert.deepEqual(leftovers(), []);
});

test('an unauthorized phone: says to accept the prompt', () => {
  mode('unauthorized');
  const p = health.probe('FAKE123', { fresh: true });
  assert.equal(p.state, 'unauthorized');
  const e = timed(() => health.assertHealthy('FAKE123')).error;
  assert.ok(e instanceof StuckError);
  assert.match(e.message, /Allow USB debugging\?/);
  assert.equal(e.layer, 'device');
});

test('adb devices hangs while an open stream keeps going: adb-server-hung, and the stream is untouched', async () => {
  mode('server-hung');
  const stream = spawn(ADB, ['-s', 'FAKE123', 'logcat', '-v', 'year'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let lines = 0;
  stream.stdout.on('data', (c) => (lines += String(c).split('\n').length - 1));
  await new Promise((r) => setTimeout(r, 300));
  const r = timed(() => health.probe('FAKE123', { fresh: true }));
  assert.equal(r.value.state, 'adb-server-hung');
  assert.ok(r.ms < 6000, `took ${r.ms} ms`);
  const e = timed(() => health.assertHealthy('FAKE123')).error;
  assert.equal(e.layer, 'adb-server');
  assert.match(e.message, /adb server on this computer did not answer/);
  await new Promise((r) => setTimeout(r, 300));
  const before = lines;
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(lines > before && before > 0, 'the stream kept producing lines');
  assert.deepEqual(leftovers([stream.pid]), []);
  stream.kill();
});

test('the device list itself hanging is a stuck server, not "no device"', async () => {
  mode('server-hung');
  const { adbDevices } = await import('../lib/android.js');
  const r = timed(() => adbDevices());
  assert.ok(r.error instanceof StuckError);
  assert.equal(r.error.state, 'adb-server-hung');
});

test('a log hours behind the device clock is noticed', () => {
  mode('stale');
  const { now, newest } = new Android('FAKE123', {}).logAge();
  assert.ok(now - newest > 2 * 3600e3);
  mode('ok');
  const fresh = new Android('FAKE123', {}).logAge();
  assert.ok(fresh.now - fresh.newest < 60e3);
});

test('a healthy device: ok, its USB path and the hubs on it', () => {
  mode('ok');
  const p = health.probe('FAKE123', { fresh: true });
  assert.equal(p.state, 'ok');
  assert.equal(p.usb, '2-1.1.1');
  assert.equal(health.hubsOn(p.usb), 2);
  // Cached: a second probe within 10 s doesn't ask adb again (it would hang now).
  mode('hang');
  assert.equal(timed(() => health.probe('FAKE123')).value.state, 'ok');
  health.forget('FAKE123');
  assert.equal(health.probe('FAKE123').state, 'unresponsive');
  assert.deepEqual(leftovers(), []);
});

test('parsers: adb devices -l, hubs, ps times, reverse rules, adb processes', () => {
  assert.deepEqual(health.parseAdbDevices('List of devices attached\nR83Y30R6V6M  device usb:2-1.1.1 product:a06xx model:SM_A065F\nemulator-5554 offline\n* daemon started\n'), [
    { id: 'R83Y30R6V6M', state: 'device', usb: '2-1.1.1', model: 'SM_A065F' },
    { id: 'emulator-5554', state: 'offline', usb: null, model: null },
  ]);
  assert.equal(health.hubsOn('2-1'), 0);
  assert.equal(health.hubsOn('1-3.2'), 1);
  assert.equal(health.hubsOn(null), 0);
  assert.equal(health.etimeSecs('03:48'), 228);
  assert.equal(health.etimeSecs('1-02:03:04'), 93784);
  assert.deepEqual(health.parseReverse('host-3 tcp:8081 tcp:8081\nUsbFfs tcp:9000 tcp:9001\n'), [
    { remote: 'tcp:8081', local: 'tcp:8081' },
    { remote: 'tcp:9000', local: 'tcp:9001' },
  ]);
  assert.equal(health.deviceProcess('adb -L tcp:5037 fork-server server --reply-fd 4'), 'adb server');
  assert.equal(health.deviceProcess('/opt/sdk/platform-tools/adb -s R83 logcat -v time'), 'adb');
  assert.equal(health.deviceProcess('idevicesyslog -u 61dc -p app'), 'idevicesyslog');
  assert.equal(health.deviceProcess('/bin/zsh -c adb logcat'), null);
  assert.equal(health.classify({ devices: null }, 'X'), 'adb-server-hung');
  assert.equal(health.classify({ devices: 'List\nY device\n' }, 'X'), 'missing');
  assert.equal(health.classify({ devices: 'List\nX offline\n' }, 'X'), 'offline');
  assert.equal(health.classify({ devices: 'List\nX device\n', echo: { ms: 40, out: 'ok\n' } }, 'X'), 'ok');
});

test('a log capture cut off (adb restarted) attaches again and reports the gap, with who restarted adb', async () => {
  mode('ok');
  const { notify } = await import('../lib/lease.js');
  const d = new Android('FAKE123', {});
  const lines = [], gaps = [];
  const stop = d.followLogs('com.example.app', Date.now() - 1000, { onLine: (l) => lines.push(l), onEvent: () => {}, onGap: (g) => gaps.push(g) });
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(lines.length > 0);
  // Another looktap restarts adb: it leaves a notice, and every adb client (our stream too) dies.
  notify('FAKE123', 'the adb server is being restarted');
  spawnSync('pkill', ['-9', '-f', `${FAKE}adb -s FAKE123 logcat`]);
  const before = lines.length;
  await new Promise((r) => setTimeout(r, 2000));
  stop();
  assert.ok(lines.length > before, 'lines came again after the restart');
  assert.equal(gaps.length, 1);
  assert.ok(gaps[0].to > gaps[0].from);
  assert.equal(gaps[0].by.text, 'the adb server is being restarted');
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(leftovers(), []);
});
