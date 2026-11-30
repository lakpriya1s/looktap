// Everything holding a device, and clearing it for a new session (lib/holders.js): `who <device>` lists looktap,
// adb clients, other tools, forwards, reverses and what runs on the phone; `release <device> --all` clears what nobody
// uses, and stops what someone may be using only with --force. Driven by test/fake/adb (FAKE_ADB_MODE=holders).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const FAKE = new URL('./fake/', import.meta.url).pathname;
process.env.PATH = `${FAKE.replace(/\/$/, '')}:${process.env.PATH}`;
process.env.LOOKTAP_HOME = mkdtempSync(join(tmpdir(), 'looktap-holders-'));
process.env.LOOKTAP_LEASES = join(process.env.LOOKTAP_HOME, 'leases');
process.env.FAKE_ADB_MODE = 'holders';
process.env.FAKE_ADB_LOG = join(process.env.LOOKTAP_HOME, 'adb.log');
delete process.env.ANDROID_HOME;

const h = await import('../lib/holders.js');
const { whoLines } = await import('../lib/upkeep.js');
const lease = await import('../lib/lease.js');

const calls = () => {
  try {
    return readFileSync(process.env.FAKE_ADB_LOG, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
};
const at = (ago) => new Date(Date.now() - ago).toISOString();
/** A process that `ps` shows as `title` (bash's exec -a), left behind by a parent that's gone when `orphan`. */
function fakeProcess(title, { orphan = false } = {}) {
  if (!orphan) return spawn('bash', ['-c', `exec -a "${title}" /bin/sleep 30`]);
  spawnSync('bash', ['-c', `(exec -a "${title}" /bin/sleep 30 </dev/null >/dev/null 2>&1 &)`]);
  return null;
}
const pidOf = (title) => Number(spawnSync('pgrep', ['-f', title], { encoding: 'utf8' }).stdout.trim().split('\n')[0]) || null;
const settle = () => new Promise((r) => setTimeout(r, 300));
/** This computer's processes, as far as these tests go: only the fake ones (a real adb or Appium is never touched). */
const procs = () => h.allProcesses().filter((p) => p.command.includes('FAKE123'));

test('what a process is: looktap, adb, another tool, or nothing to do with devices', () => {
  assert.deepEqual(h.macKind('/opt/homebrew/bin/adb -s R83 shell echo ok'), { kind: 'adb', tool: 'adb' });
  assert.deepEqual(h.macKind('adb -L tcp:5037 fork-server server --reply-fd 4'), { kind: 'adb server', tool: 'adb server' });
  assert.deepEqual(h.macKind('node /usr/local/lib/node_modules/@looktap/cli/bin/looktap.js live'), { kind: 'looktap', tool: 'looktap' });
  assert.deepEqual(h.macKind('node bin/looktap.js ls -d R83'), { kind: 'looktap', tool: 'looktap' });
  assert.deepEqual(h.macKind('scrcpy -s R83'), { kind: 'tool', tool: 'scrcpy' });
  assert.deepEqual(h.macKind('node /usr/local/bin/appium --port 4723'), { kind: 'tool', tool: 'Appium' });
  assert.deepEqual(h.macKind('java -cp maestro.jar maestro.cli.AppKt test flow.yaml'), { kind: 'tool', tool: 'Maestro' });
  assert.equal(h.macKind('node server.js'), null);
  assert.equal(h.macKind('vim /Users/x/looktap/README.md'), null);
  assert.deepEqual(h.looktapCommand('node /x/bin/looktap.js -p android tap Settings -d R83'), { cmd: 'tap', device: 'R83' });
  assert.deepEqual(h.looktapCommand('node /x/@looktap/cli/bin/looktap.js live --port 4470'), { cmd: 'live', device: null });
  assert.deepEqual(h.parseForwards('R83 tcp:50711 localabstract:looktap\nemulator-5554 tcp:8000 tcp:8000\n'), [
    { serial: 'R83', local: 'tcp:50711', remote: 'localabstract:looktap' },
    { serial: 'emulator-5554', local: 'tcp:8000', remote: 'tcp:8000' },
  ]);
  const phone = h.parseDeviceHolders('  PID USER   ELAPSED ARGS\n 4750 u0_a228 9-07:57:38 io.appium.settings\n 6672 shell 28:54 app_process / com.looktap.Server 15\n 12 shell 00:01 com.genymobile.scrcpy.Server 2.4\n 13 root 01:00 surfaceflinger\n');
  assert.deepEqual(phone.map((p) => [p.pid, p.kind, p.tool, p.user]), [
    [4750, 'tool', 'Appium', 'u0_a228'],
    [6672, 'helper', "looktap's helper", 'shell'],
    [12, 'tool', 'scrcpy', 'shell'],
  ]);
  assert.equal(phone[0].secs, 9 * 86400 + 7 * 3600 + 57 * 60 + 38);
  assert.equal(lease.age((9 * 86400 + 7 * 3600 + 120) * 1000), '9d07h');
});

test('the plan: left-overs go, what someone may be using needs --force, Metro stays', () => {
  const mac = (o) => ({ pid: 1, ppid: 2, secs: 60, parent: 'zsh (pid 2)', command: 'x', orphan: false, byLooktap: false, stale: false, lease: null, ...o });
  const picture = {
    device: 'R83', ids: ['R83'], via: 'R83', android: true, unreachable: [], leased: [],
    dead: [{ owner: 'gone', command: 'ls', pid: 999999, path: '/nonexistent' }],
    mac: [
      mac({ pid: 11, kind: 'adb', tool: 'adb', command: 'adb -s R83 shell', orphan: true, stale: true, parent: 'nothing (its parent is gone)' }),
      mac({ pid: 12, kind: 'tool', tool: 'scrcpy', command: 'scrcpy -s R83' }),
    ],
    forwards: [{ serial: 'R83', local: 'tcp:50711', remote: 'localabstract:looktap' }],
    reverses: [{ remote: 'tcp:8081', local: 'tcp:8081' }],
    phone: [
      { pid: 6672, secs: 60, kind: 'helper', tool: "looktap's helper", command: 'app_process / com.looktap.Server 1' },
      { pid: 4750, secs: 60, kind: 'tool', tool: 'Appium', command: 'io.appium.settings' },
      { pid: 7001, secs: 60, kind: 'runner', tool: 'looktap runner', command: 'com.looktap.app' },
    ],
  };
  const idle = h.planRelease(picture);
  assert.deepEqual(idle.clear.map((s) => s.verb), ['cleared', 'killed', 'removed', 'stopped']);
  assert.match(idle.clear[1].item, /^a left-over adb client, pid 11 .*started by nothing \(its parent is gone\)/);
  assert.match(idle.clear[2].item, /looktap's adb forward tcp:50711 → localabstract:looktap/);
  assert.match(idle.clear[3].item, /looktap's helper on the phone \(pid 6672/);
  assert.deepEqual(idle.force.map((s) => s.item.split(/[ ,]/)[0]), ['scrcpy', 'Appium']);
  assert.match(idle.force[1].item, /io\.appium\.settings/);
  assert.deepEqual(idle.keep, ['kept adb reverse tcp:8081 → tcp:8081 (Metro)', 'kept looktap runner (an app: it holds nothing, and connects to the next helper by itself)']);
  // A looktap command mid-run on it: it, its forward and its helper are in use, and need --force.
  picture.mac.push(mac({ pid: 13, kind: 'looktap', tool: 'looktap', looktapCmd: 'tap', lease: { kind: 'exclusive', command: 'tap OK', dead: false } }));
  const busy = h.planRelease(picture);
  assert.deepEqual(busy.clear.map((s) => s.verb), ['cleared', 'killed']);
  assert.ok(busy.force.some((s) => /^looktap tap holding it, pid 13/.test(s.item)));
  assert.ok(busy.force.some((s) => /looktap's adb forward/.test(s.item)));
  assert.ok(busy.force.some((s) => /looktap's helper on the phone/.test(s.item)));
});

test('who <device>: the whole picture, with pid, age, who started it and whether it is left over', async () => {
  fakeProcess('adb -s FAKE123 shell orphaned-call', { orphan: true });
  const watcher = fakeProcess('adb -s FAKE123 logcat -v time');
  await settle();
  try {
    mkdirSync(process.env.LOOKTAP_LEASES, { recursive: true });
    writeFileSync(join(process.env.LOOKTAP_LEASES, 'FAKE123.json'), JSON.stringify({ owner: 'old agent', command: 'ls', started_at: at(9e5), heartbeat_at: at(60e3), pid: watcher.pid + 100000, kind: 'exclusive' }));
    const lines = whoLines('FAKE123');
    const text = lines.join('\n');
    assert.match(text, /cleared 1 lease whose process is gone/);
    assert.match(text, /^FAKE123$/m);
    assert.match(text, /pid \d+ {2}for \d+s {2}adb {2}started by nothing \(its parent is gone\) {2}STALE: left over, its parent is gone\n {6}adb -s FAKE123 shell orphaned-call/);
    assert.match(text, new RegExp(`pid ${watcher.pid} .*adb {2}started by node \\(pid ${process.pid}\\) {2}running`));
    assert.match(text, /adb forwards: tcp:50711 → localabstract:looktap \(looktap's helper\)$/m);
    assert.doesNotMatch(text, /OTHER9/);
    assert.match(text, /adb reverse: tcp:8081 → tcp:8081/);
    assert.match(text, /on the phone \(asked through FAKE123\):\n {2}pid 4750 {2}for 9d07h {2}Appium {2}\(u0_a228\) {2}io\.appium\.settings\n {2}pid 6672 {2}for 28m54s {2}looktap's helper/);
    assert.match(text, /looktap release FAKE123 --all clears 3 things nobody is using now; --force also stops the 2 in use \(asks first\)/);
  } finally {
    watcher.kill();
    spawnSync('pkill', ['-f', 'adb -s FAKE123 shell orphaned-call']);
  }
});

test('release --all: clears the left-overs and says each, keeps Metro, leaves what is in use; --force stops it', async () => {
  fakeProcess('adb -s FAKE123 shell orphaned-call', { orphan: true });
  const watcher = fakeProcess('adb -s FAKE123 logcat -v time');
  await settle();
  const orphan = pidOf('adb -s FAKE123 shell orphaned-call');
  assert.ok(orphan);
  writeFileSync(process.env.FAKE_ADB_LOG, '');
  try {
    const out = await h.releaseAll('FAKE123', { procs });
    const text = out.join('\n');
    assert.match(text, new RegExp(`^killed a left-over adb client, pid ${orphan} `, 'm'));
    assert.match(text, /^removed looktap's adb forward tcp:50711 → localabstract:looktap \(FAKE123\)$/m);
    assert.match(text, /^stopped looktap's helper on the phone \(pid 6672, for 28m54s\)/m);
    assert.match(text, /^kept adb reverse tcp:8081 → tcp:8081 \(Metro\)$/m);
    assert.match(text, /^kept looktap runner/m);
    assert.match(text, /left alone, in use \(looktap release FAKE123 --all --force stops them, after asking\):\n {2}an adb client looktap did not start, pid \d+.*logcat[^\n]*\n {2}Appium on the phone \(pid 4750/);
    await settle();
    assert.equal(pidOf('adb -s FAKE123 shell orphaned-call'), null, 'the left-over adb client is gone');
    assert.equal(watcher.exitCode, null, 'the logcat someone else started is untouched');
    const asked = calls();
    assert.ok(asked.includes('-s FAKE123 forward --remove tcp:50711'), asked.join('\n'));
    assert.ok(asked.includes('-s FAKE123 shell kill 6672'), asked.join('\n'));
    assert.ok(!asked.some((c) => /OTHER9|force-stop|reverse --remove/.test(c)), asked.join('\n'));
    // --force without --yes and no terminal to ask on: nothing in use is stopped.
    await assert.rejects(h.releaseAll('FAKE123', { force: true, procs }), /nothing stopped \(pass --yes/);
    assert.equal(watcher.exitCode, null);
    writeFileSync(process.env.FAKE_ADB_LOG, '');
    const forced = (await h.releaseAll('FAKE123', { force: true, yes: true, procs })).join('\n');
    assert.match(forced, new RegExp(`^killed an adb client looktap did not start, pid ${watcher.pid} `, 'm'));
    assert.match(forced, /^stopped Appium on the phone \(pid 4750, for 9d07h, io\.appium\.settings\)$/m);
    assert.ok(calls().includes('-s FAKE123 shell am force-stop io.appium.settings'));
    await settle();
    assert.notEqual(watcher.exitCode ?? watcher.signalCode, null, 'the logcat was stopped');
  } finally {
    watcher.kill();
    spawnSync('pkill', ['-f', 'adb -s FAKE123 shell orphaned-call']);
  }
});

test('a busy device names its holder, and how to clear it if that session is gone', () => {
  const msg = lease.busy('R83', { owner: 'claude (pid 42)', command: 'tap OK', started_at: at(5000), pid: 4242 });
  assert.match(msg, /^device busy: claude \(pid 42\) running "tap OK" for 5s on R83 \(pid 4242; looktap who R83/);
  assert.match(msg, /looktap release R83 --all --force stops it, after asking/);
  assert.match(h.rivalsOn('  PID USER ELAPSED ARGS\n 4750 u0_a228 01:00 io.appium.uiautomator2.server\n', 'R83'), /^Appium is running on the phone \(pid 4750\): looktap release R83 --all --force stops it/);
  assert.equal(h.rivalsOn('  PID USER ELAPSED ARGS\n 1 root 01:00 init\n', 'R83'), '');
});

test('an iPhone and a simulator: looktap\'s runner session and helper, left-over calls, other tools, the tunnel kept', async () => {
  const PHONE = '00008120-001A4D8C1A0B401E', SIM = 'C1BCD246-13C2-4BAC-8EF0-4C38689D01A4';
  const ios = {
    sims: () => [{ id: SIM, name: 'iPhone 17' }],
    phone: (udid) => (udid === PHONE ? { name: 'iPhone 14 Pro', os: '26.0', ways: ['CoreDevice tunnel over Wi-Fi: connected'], tunnel: true } : null),
  };
  const titles = [
    `xcodebuild test-without-building -xctestrun /Users/x/.looktap/device/${PHONE}/old.xctestrun -destination id=${PHONE}`,
    `xcodebuild test-without-building -xctestrun /Users/x/.looktap/device/${PHONE}/r.xctestrun -destination id=${PHONE}`,
    `xcodebuild -project WebDriverAgent.xcodeproj -scheme WebDriverAgentRunner -destination id=${PHONE} test`,
    `iproxy 8100 8100 ${PHONE}`,
    `/x/lib/assets/looktap-sim --udid ${SIM} --socket /x/sim.sock --version 1`,
    `xcodebuild -project WebDriverAgent.xcodeproj -destination id=OTHER-DEVICE-0000 test`,
  ];
  const kids = titles.map((t) => fakeProcess(t));
  fakeProcess(`simctl spawn ${SIM} launchctl print system`, { orphan: true });
  await settle();
  const mine = () => h.allProcesses().filter((p) => titles.some((t) => p.command.startsWith(t.split(' ')[0])) || p.command.includes(SIM) || p.command.includes(PHONE));
  try {
    // The session looktap started last is the second one: the first is an older one, replaced.
    mkdirSync(join(process.env.LOOKTAP_HOME, 'device', PHONE), { recursive: true });
    writeFileSync(join(process.env.LOOKTAP_HOME, 'device', PHONE, 'xcodebuild.pid'), String(kids[1].pid));
    const phone = h.holders(PHONE, { procs: mine, ios });
    assert.equal(phone.platform, 'iphone');
    const text = h.holdersLines(phone).join('\n');
    assert.match(text, /^00008120-001A4D8C1A0B401E \(iPhone: iPhone 14 Pro, iOS 26\.0\)\nways to it: CoreDevice tunnel over Wi-Fi: connected/);
    assert.match(text, new RegExp(`pid ${kids[0].pid} .*looktap's runner session \\(xcodebuild\\) .*STALE: an older session, replaced`));
    assert.match(text, new RegExp(`pid ${kids[1].pid} .*looktap's runner session \\(xcodebuild\\) .*looktap's, idle between commands`));
    assert.match(text, new RegExp(`pid ${kids[2].pid} .*WebDriverAgent \\(Appium\\)`));
    assert.match(text, new RegExp(`pid ${kids[3].pid} .*iproxy`));
    assert.doesNotMatch(text, /OTHER-DEVICE|looktap-sim/);
    assert.match(text, new RegExp(`on the phone: looktap's runner, for as long as its session \\(pid ${kids[1].pid}\\) runs`));
    assert.match(text, /CoreDevice tunnel is macOS's.*never stopped/);
    const out = (await h.releaseAll(PHONE, { procs: mine, ios })).join('\n');
    assert.match(out, new RegExp(`^stopped looktap's runner session \\(xcodebuild\\), pid ${kids[0].pid} `, 'm'));
    assert.match(out, new RegExp(`^stopped looktap's runner session \\(xcodebuild\\), pid ${kids[1].pid} `, 'm'));
    assert.match(out, /left alone, in use .*:\n {2}WebDriverAgent \(Appium\), pid \d+.*\n {2}iproxy/);
    await settle();
    assert.notEqual(kids[1].exitCode ?? kids[1].signalCode, null, "looktap's session was stopped");
    assert.equal(kids[2].exitCode, null, "Appium's WebDriverAgent is untouched");
    assert.equal(existsSync(join(process.env.LOOKTAP_HOME, 'device', PHONE, 'xcodebuild.pid')), false, 'its pid file goes with it');

    const sim = h.holders(SIM, { procs: mine, ios });
    assert.equal(sim.platform, 'simulator');
    const simText = h.holdersLines(sim).join('\n');
    assert.match(simText, /\(simulator: iPhone 17\)/);
    assert.match(simText, /looktap's simulator helper .*looktap's, idle between commands/);
    assert.match(simText, /simctl {2}started by nothing \(its parent is gone\) {2}STALE: left over/);
    assert.doesNotMatch(simText, /WebDriverAgent|iproxy/); // they name the iPhone, not this simulator
    const simOut = (await h.releaseAll(SIM, { procs: mine, ios })).join('\n');
    assert.match(simOut, /^stopped looktap's simulator helper, pid \d+/m);
    assert.match(simOut, /^killed a left-over simctl call, pid \d+/m);
  } finally {
    for (const k of kids) k.kill();
    spawnSync('pkill', ['-f', `simctl spawn ${SIM}`]);
  }
});

test("a runner that won't start names the other UI test session on the iPhone", () => {
  const PHONE = '00008120-001A4D8C1A0B401E';
  const procs = [
    { pid: 70, ppid: 1, secs: 4000, command: `xcodebuild -project WebDriverAgent.xcodeproj -destination id=${PHONE} test` },
    { pid: 71, ppid: 1, secs: 30, command: `xcodebuild test-without-building -xctestrun /x/.looktap/device/${PHONE}/r.xctestrun -destination id=${PHONE}` },
    { pid: 72, ppid: 1, secs: 30, command: 'xcodebuild -destination id=SOMEONE-ELSE test' },
  ];
  const said = h.sessionRivals(PHONE, 71, procs);
  assert.match(said, /Only one UI test session can drive an iPhone, and WebDriverAgent \(Appium\) \(pid 70, for 1h06m\) is running for this one: looktap release 00008120-001A4D8C1A0B401E --all --force stops it, after asking$/);
  assert.match(h.sessionRivals(PHONE, 0, procs.slice(1)), /an older runner session of looktap's \(pid 71.*--all stops it$/);
  assert.equal(h.sessionRivals(PHONE, 71, procs.slice(1)), '');
});

test("looktap live's Troubleshoot panel: the way to the device, what holds it, and its fixes", async () => {
  const { look, fix } = await import('../lib/live-fix.js');
  const v = look('FAKE123');
  assert.equal(v.platform, 'android');
  assert.match(v.link.text, /^USB: ok · \d+ ms$/);
  assert.equal(v.link.warn, false);
  assert.deepEqual(v.wifi, { supported: false, on: false, keep: false }); // the fake phone says no Android version
  assert.equal(v.awake, false);
  assert.ok(v.items.some((i) => i.group === 'left over' && /^looktap's helper on the phone \(pid 6672/.test(i.text)));
  assert.ok(v.items.some((i) => i.group === 'in use' && /^Appium on the phone/.test(i.text)));
  assert.ok(v.items.some((i) => i.group === 'kept' && /^adb reverse tcp:8081 → tcp:8081 \(Metro\)/.test(i.text)));
  assert.equal(v.restart, 2); // the forward and the helper
  writeFileSync(process.env.FAKE_ADB_LOG, '');
  const done = await fix('FAKE123', 'restart');
  assert.match(done.join('\n'), /^removed looktap's adb forward tcp:50711[\s\S]*^stopped looktap's helper on the phone \(pid 6672[\s\S]*the next command starts it fresh$/m);
  assert.ok(calls().includes('-s FAKE123 shell kill 6672'));
  assert.ok(!calls().some((c) => /force-stop/.test(c)), 'Appium is not touched by a restart');
  assert.deepEqual(await fix('FAKE123', 'wifi', 'on'), ['Wireless debugging on: looktap reaches the phone over Wi-Fi as well (the phone may ask to allow this network)']);
  assert.ok(calls().includes('-s FAKE123 shell settings put global adb_wifi_enabled 1'));
  assert.match((await fix('FAKE123', 'awake', 'on'))[0], /the screen stays on while the phone is plugged in/);
  assert.ok(calls().includes('-s FAKE123 shell settings put global stay_on_while_plugged_in 7'));
  await assert.rejects(fix('FAKE123', 'shell'), /unknown fix/);
});


test('a slow phone: what else on this computer shares its adb link, and what clears it (nothing asked of the phone)', () => {
  const base = { device: 'R83Y30R6V6M', ids: ['R83Y30R6V6M'], dead: [], leased: [], forwards: [], reverses: [], phone: [], via: null, unreachable: [], android: true, platform: 'android' };
  const proc = (pid, kind, tool, command, secs, more = {}) => ({ pid, ppid: 500, kind, tool, command, secs, parent: 'zsh (pid 500)', lease: null, orphan: false, byLooktap: false, stale: false, ...more });
  assert.equal(h.othersNote({ ...base, mac: [] }), '');
  const said = h.othersNote({
    ...base,
    mac: [
      proc(812, 'adb', 'adb', 'adb -s R83Y30R6V6M logcat', 3600),
      proc(813, 'adb', 'adb', 'adb -s R83Y30R6V6M shell echo ok', 1200, { orphan: true, ppid: 1, stale: true }),
      proc(900, 'tool', 'scrcpy', 'scrcpy -s R83Y30R6V6M', 300),
    ],
  });
  assert.equal(
    said,
    " Also using it on this computer, over the same adb link: 2 adb clients (oldest: pid 812, for 1h00m, 1 left over), 1 scrcpy (pid 900, for 5m00s). If they aren't yours: looktap release R83Y30R6V6M --all clears the one nobody is using; --all --force also stops the 2 in use, after asking (looktap who R83Y30R6V6M lists them).",
  );
  // Only ones in use: --force is the way, named in full.
  assert.match(h.othersNote({ ...base, mac: [proc(900, 'tool', 'scrcpy', 'scrcpy -s R83Y30R6V6M', 300)] }), /If they aren't yours: looktap release R83Y30R6V6M --all --force stops the one in use, after asking \(looktap who/);
});
