// `looktap devices`: every device looktap can see, what it is (simulator, emulator, real device), and whether it's
// ready: so an agent knows a real phone is plugged in, and what the user has to do when it isn't usable yet.
import { avds, bootCompleted, emulatorDisplay, runningEmulators, simulatorDisplay, simulators } from './boot.js';
import { deviceLocked, devicectlList, lockdownPhones } from './iosdevice.js';
import { KEYGUARD, overWifi, parseKeyguard, samePhones } from './android.js';
import { PROBE_MS, SLOW_MS, hubsOn } from './health.js';
import { othersUsing } from './holders.js';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ADB, HOME, StuckError, TimedOut, readJson, run, writeJson } from './util.js';

/** What adb's device states mean for the person holding the phone. */
const ADB_STATES = {
  unauthorized: 'accept "Allow USB debugging?" on the phone (tick "Always allow")',
  offline: 'reconnect it (or run: adb reconnect)',
  'no permissions': "this computer's USB permissions block adb (udev rules)",
  recovery: 'it is in recovery mode',
  sideload: 'it is in sideload mode',
  bootloader: 'it is in the bootloader',
};

const STARTING = 'still starting — looktap boot <name> waits until it is ready';
/** Between a phone's getprop answers and its lock state, in the one shell call `devices` makes to it. */
const STATE = '__looktap_state__';
/** What to say about the USB hubs on the way to a phone. */
const hubNote = (hubs) => `it goes through ${hubs} USB hub${hubs > 1 ? 's' : ''}: plug the cable straight into the Mac (hubs are the usual cause of a slow or stalled adb link)`;

/** adb's devices, real phones included, with model, Android version and connection. */
function androidDevices() {
  let out;
  try {
    out = run(ADB, ['devices', '-l'], { allowFail: true, strict: true, timeout: 10000 });
  } catch (e) {
    if (!(e instanceof TimedOut)) throw e;
    // Not "no Android devices": adb's server is stuck, and every adb command hangs until it's restarted.
    throw new StuckError('the adb server on this computer did not answer `adb devices` in 10 s (the server is stuck, not a phone): looktap doctor -d <serial> --fix restarts it, after listing who else is using adb', { layer: 'adb-server', state: 'adb-server-hung' });
  }
  const avd = runningEmulators();
  const list = [];
  for (const line of out.split(/\r?\n/).slice(1)) {
    const parsed = parseAdbLine(line);
    if (!parsed) continue;
    const { id, state, rest } = parsed;
    const emulator = id.startsWith('emulator-');
    const d = { platform: 'android', kind: emulator ? 'emulator' : 'device', id, ready: state === 'device' };
    if (!d.ready && emulator && state === 'offline') {
      // An emulator shows offline while it starts, not because a cable came loose.
      d.name = 'emulator';
      d.problem = STARTING;
    } else if (!d.ready) {
      d.name = /model:(\S+)/.exec(rest)?.[1]?.replace(/_/g, ' ') || 'Android phone';
      // Wireless debugging goes off when the phone restarts (or leaves that Wi-Fi): adb keeps the id, offline.
      d.problem = state === 'offline' && overWifi(id) ? wifiDropped(id) : state === 'unauthorized' && overWifi(id) ? WIFI_UNAUTHORIZED : ADB_STATES[state] || state;
    } else if (emulator) {
      d.name = avd.get(id) || 'emulator';
      // A Wear OS emulator says so, as a watch does: its build characteristics include "watch".
      const watch = /\bwatch\b/.test(prop(id, 'ro.build.characteristics'));
      d.os = `${watch ? 'Wear OS (Android ' : 'Android '}${prop(id, 'ro.build.version.release')}${watch ? ')' : ''}`;
      if (watch) d.form = 'watch';
      d.display = emulatorDisplay(d.name) || undefined;
      if (!bootCompleted(id)) Object.assign(d, { ready: false, problem: STARTING });
    } else {
      // One round trip for all of it, since a slow link pays for each: what it is, then whether it's locked or asleep.
      // Given as long as a command's probe gives it: a phone that answers within that is slow, not missing.
      const t0 = Date.now();
      const out = run(ADB, ['-s', id, 'shell', `getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.characteristics; echo ${STATE}; ${KEYGUARD}; dumpsys power | grep -m1 mWakefulness=`], { allowFail: true, timeout: PROBE_MS });
      const ms = Date.now() - t0;
      const [props, state = ''] = out.split(STATE);
      const hubs = overWifi(id) ? 0 : hubsOn(/\busb:(\S+)/.exec(rest)?.[1]);
      Object.assign(d, androidDevice(props, rest, overWifi(id), { limit: PROBE_MS, hubs }));
      if (d.ready) {
        d.locked = parseKeyguard(state);
        if (/mWakefulness=(Asleep|Dozing)/.test(state)) d.asleep = true;
        if (ms > SLOW_MS) Object.assign(d, { slow: ms, ...(hubs && { hubs }) });
      }
      // Slow or silent: what else on this computer shares its adb link (a logcat, scrcpy, another session).
      if (!d.ready || d.slow) {
        const others = othersUsing(id);
        if (others && d.ready) d.others = others.trim();
        else if (others) d.problem += others;
      }
      d.checked = true;
    }
    // Locked (each dump that can say so is asked: makers' builds word it differently), or asleep with its screen off.
    if (d.ready && !d.checked) {
      const out = run(ADB, ['-s', id, 'shell', `${KEYGUARD}; dumpsys power | grep -m1 mWakefulness=`], { allowFail: true, timeout: 10000 });
      d.locked = parseKeyguard(out);
      if (/mWakefulness=(Asleep|Dozing)/.test(out)) d.asleep = true;
    }
    if (!emulator) d.connection = /_adb-tls-connect|:\d+$/.test(id) ? 'Wi-Fi' : 'USB';
    delete d.checked;
    list.push(d);
  }
  // A phone on both USB and Wi-Fi is one row: its USB one, which commands pick, with the Wi-Fi id kept for -d.
  const pairs = samePhones(list.filter((d) => d.ready).map((d) => d.id), (id) => prop(id, 'ro.serialno'));
  for (const [wifi, usb] of pairs) {
    const row = list.find((d) => d.id === usb);
    Object.assign(row, { connection: 'USB + Wi-Fi', wifiId: wifi });
  }
  return list.filter((d) => !pairs.has(d.id));
}

const WIFI_UNAUTHORIZED = 'accept "Allow debugging?" on the device: wake its screen, tick "Always allow from this computer", tap OK';

/** A Wi-Fi connection gone offline: what brings it back, for Wireless debugging (adb-…) or an address (host:port). */
function wifiDropped(id) {
  if (/_adb-tls-connect/.test(id)) return 'the Wi-Fi connection dropped: turn Wireless debugging back on (it goes off when the phone restarts), or plug it in and run looktap wifi (--always keeps it on after restarts)';
  return `the Wi-Fi connection dropped: wake the device (a watch turns Wi-Fi down while its screen is off) and check Wireless debugging or Debug over Wi-Fi is still on (it goes off on restart), then run looktap connect ${id}`;
}

/**
 A ready device's name and OS from its getprop answers (manufacturer, model, Android version, build characteristics):
 a watch says Wear OS. No answer at all (the device slept, or adb stalled) makes it not ready, with what to do.
 */
export function androidDevice(props, rest = '', wifi = false, { limit = PROBE_MS, hubs = 0 } = {}) {
  const [maker, model, version, traits] = props.split(/\r?\n/).map((s) => s.trim());
  const name = [maker && maker[0].toUpperCase() + maker.slice(1), model].filter(Boolean).join(' ');
  if (!name && !version) {
    const secs = Math.round(limit / 1000);
    return {
      name: /model:(\S+)/.exec(rest)?.[1]?.replace(/_/g, ' ') || 'Android device',
      ready: false,
      problem: wifi
        ? `adb gets no answer from it in ${secs} s: wake its screen (a watch turns Wi-Fi down while its screen is off). If looktap devices is slow for every device, adb has stalled: adb kill-server, then reconnect`
        : `adb gets no answer from it in ${secs} s, though adb lists it: wake and unlock it, or reconnect the cable${hubs ? `; ${hubNote(hubs)}` : ''}. A link slower than that: LOOKTAP_ADB_TIMEOUT=<seconds> gives it longer, or looktap wifi -d <serial> on the same Wi-Fi as the Mac. If every device is slow to answer, adb has stalled: adb kill-server`,
    };
  }
  const watch = /\bwatch\b/.test(traits || '');
  return { name: name || 'Android phone', os: version ? (watch ? `Wear OS (Android ${version})` : `Android ${version}`) : undefined, ...(watch && { form: 'watch' }) };
}

/** One line of `adb devices -l`: { id, state, rest }, or null. */
export function parseAdbLine(line) {
  const m = /^(\S+)\s+(device|unauthorized|offline|no permissions|recovery|sideload|bootloader)\b(.*)$/.exec(line.trim());
  return m && { id: m[1], state: m[2], rest: m[3] };
}

const prop = (id, name) => run(ADB, ['-s', id, 'shell', 'getprop', name], { allowFail: true, timeout: 10000 }).trim();

/** Paired or connected iPhones and iPads, ready or not (with what to do), and with `all` the ones out of reach. */
function iosDevices(all) {
  const list = [];
  const entries = devicectlList();
  for (const x of entries) {
    const d = iosEntry(x);
    if (!d || !(all || d.connection)) continue; // out of reach: every iPhone ever paired with this Mac, so only with --all
    // Locked, a phone takes no commands: say so up front rather than in the middle of a sequence (~1 s per phone).
    if (d.ready) d.locked = deviceLocked(d.id) ?? undefined;
    list.push(d);
  }
  // Phones older than CoreDevice (iOS 16 and before on Xcode 27): looktap reaches them through lockdown instead.
  const phones = lockdownPhones();
  for (const p of phones) if (!list.some((d) => d.id === p.id)) list.push(lockdownEntry(p));
  // One Xcode lists but can't use, and lockdown doesn't reach either: say what to do rather than leave it out.
  for (const x of entries) {
    const hw = x.hardwareProperties || {};
    if (x.connectionProperties?.pairingState !== 'unsupported' || hw.platform !== 'iOS' || phones.some((p) => p.ecid != null && p.ecid === hw.ecid)) continue;
    list.push({
      platform: 'ios', kind: 'device', id: hw.udid || hw.serialNumber || `ecid-${hw.ecid}`, name: hw.marketingName || hw.productType || 'iPhone', model: hw.productType,
      ready: false, problem: "this Xcode doesn't support its iOS, so looktap reaches it through lockdown: connect it with a cable, unlock it and tap Trust",
    });
  }
  return list;
}

/** A phone only lockdown reaches, as a device. Ready: the first command sets up what's missing, or says what to do. */
export function lockdownEntry(p) {
  return { platform: 'ios', kind: 'device', id: p.id, name: p.name, model: p.model, os: `iOS ${p.os} (through lockdown)`, connection: p.connection, ready: true };
}

/** One `devicectl list devices` entry as a device, with what to do when it isn't ready; null if not an iPhone/iPad. */
export function iosEntry(x) {
  const hw = x.hardwareProperties || {}, dp = x.deviceProperties || {}, cp = x.connectionProperties || {};
  if (hw.reality !== 'physical' || hw.platform !== 'iOS') return null;
  const reachable = cp.tunnelState !== 'unavailable';
  const problem =
    cp.pairingState !== 'paired' ? 'not paired: connect it with a cable, unlock it and tap Trust'
    : dp.developerModeStatus === 'disabled' ? 'Developer Mode is off: Settings → Privacy & Security → Developer Mode'
    : !reachable ? 'out of reach: connect it with a cable, or unlock it on the same Wi-Fi'
    : null;
  return {
    platform: 'ios', kind: 'device', id: hw.udid, name: dp.name || hw.marketingName || 'iPhone',
    model: hw.marketingName, os: dp.osVersionNumber ? `iOS ${dp.osVersionNumber}` : undefined,
    connection: reachable ? (cp.transportType === 'wired' ? 'USB' : 'Wi-Fi') : undefined,
    ready: !problem, ...(problem && { problem }),
  };
}

/**
 Every device: running simulators and emulators, real phones (ready or with the reason they aren't), and with
 `all`, the simulators and emulators `boot` can start (running: false).
 */
export function inventory({ all = false } = {}) {
  const sims = simulators();
  const list = [
    ...sims.filter((s) => s.booting).map((s) => ({ platform: 'ios', kind: 'simulator', id: s.id, name: s.name, os: s.os, ...(s.form && { form: s.form }), ready: false, problem: STARTING })),
    ...sims.filter((s) => s.booted).map((s) => ({ platform: 'ios', kind: 'simulator', id: s.id, name: s.name, os: s.os, ...(s.form && { form: s.form }), display: simulatorDisplay(), ready: true })),
    ...androidDevices(),
    ...iosDevices(all),
  ];
  if (all) {
    list.push(...sims.filter((s) => !s.booted && !s.booting).map((s) => ({ platform: 'ios', kind: 'simulator', id: s.id, name: s.name, os: s.os, ...(s.form && { form: s.form }), running: false })));
    list.push(...avds().filter((a) => !a.serial).map((a) => ({ platform: 'android', kind: 'emulator', id: a.name, name: a.name, running: false })));
  }
  return list;
}

/** One line: platform, id, then what it is. */
export function formatDevice(d) {
  const what = [
    d.model && d.model !== d.name ? `${d.name} (${d.model})` : d.name, d.kind, d.os, d.connection, d.display,
    d.locked && `locked${d.asleep ? ', screen off' : ''}: unlock it to drive it`, !d.locked && d.asleep && 'screen off: wake it (looktap key WAKEUP)',
    // Ready, but every command will crawl: say how slow, and the likely cause.
    d.slow && `slow: ${(d.slow / 1000).toFixed(1)} s for a round trip (commands work, but crawl)${d.hubs ? `; ${hubNote(d.hubs)}` : ''}${d.others ? `. ${d.others}` : ''}`,
  ].filter(Boolean).join(' · ');
  const state = d.running === false ? '' : d.ready ? '' : `  ✗ not ready: ${d.problem}`;
  return `${d.platform.padEnd(8)} ${d.id}  ${what}${state}`;
}

/**
 The device the last command drove, so the next one can skip looking for devices (0.3-0.5 s each time). It's used
 while it's recent and still up; naming a device (-p/-d, LOOKTAP_DEVICE) or booting one replaces it.
 */
const LAST = join(HOME, 'last-device.json');
const LAST_FOR = 10 * 60 * 1000;

export function rememberDevice(platform, id) {
  try {
    writeJson(LAST, { platform, id, at: Date.now() });
  } catch {
    // a read-only home folder: every command just looks for devices, as before
  }
}

/** The remembered device as { platform, device }, if it's recent, on `platform` (when given) and still up; else null. */
export function lastDevice(platform = null) {
  const last = readJson(LAST, null);
  if (!last?.id || !(Date.now() - last.at < LAST_FOR) || (platform && platform !== last.platform)) return null;
  return stillUp(last) ? { platform: last.platform, device: last.id } : null;
}

/** A cheap check, not a device listing: a simulator's state file, adb's state for one serial; a real iPhone is trusted. */
function stillUp({ platform, id }) {
  if (platform === 'android') return run(ADB, ['-s', id, 'get-state'], { allowFail: true, timeout: 3000 }).trim() === 'device';
  const plist = join(homedir(), 'Library/Developer/CoreSimulator/Devices', id, 'device.plist');
  if (!existsSync(plist)) return true;
  // CoreSimulator's states: 1 shut down, 2 booting, 3 booted.
  return /<key>state<\/key>\s*<integer>3<\/integer>/.test(readFileSync(plist, 'utf8'));
}
