// Is the way to an Android device working? A cheap probe before device commands (cached ~10 s), so a stuck adb link
// fails at once with what is wrong, instead of every adb call in a command running into its own timeout and the
// command reporting whatever an empty answer looked like ("not installed"). Also the facts `doctor -d` shows: the adb
// server, every adb process on this Mac, the USB path, reverse rules.
import { join } from 'node:path';

import { ADB, DEVICE_TIMEOUT, HOME, StuckError, TimedOut, readJson, run, writeJson } from './util.js';

const CACHE = join(HOME, 'health.json');
/** The key in CACHE under which a USB serial driven over Wi-Fi for now is kept: { [serial]: { id, over, at } }. */
const ROUTES = '~routes';
const FRESH_MS = 10e3;
/** A round trip slower than this works, but every command will crawl: worth a warning. */
export const SLOW_MS = 3000;
/**
 How long the probe waits for the device's `echo ok`: the adb timeout and 5 s more. A link that answers within that is
 slow, not stuck, and is driven with longer timeouts (linkTimeout) instead of being given up on.
 */
export const PROBE_MS = DEVICE_TIMEOUT + 5e3;
/** How long `adb devices` gets (it asks only the server on this computer). */
const SERVER_MS = Math.min(DEVICE_TIMEOUT, 10e3);
/** How long the choice of Wi-Fi over a slow USB link is kept before USB is tried again. */
const ROUTE_MS = 60e3;

/** An adb id that reaches the phone over the network (wireless debugging or adb connect host:port). */
const viaNetwork = (id) => /_adb-tls-connect|:\d+$/.test(id);

/**
 An adb call's timeout on a link whose round trip is `latency` ms (null: a healthy link): every call waits for at least
 three round trips, up to 2 minutes, so a slow link is slow but works.
 */
export const linkTimeout = (base, latency) => (latency > SLOW_MS ? Math.max(base, Math.min(120e3, 3 * latency + 2e3)) : base);

/** What to say to move a phone off its cable, or nothing for an emulator or a phone already on Wi-Fi. */
const wifiHint = (serial) => (serial.startsWith('emulator-') || viaNetwork(serial) ? '' : ` Over Wi-Fi it is usually fast: looktap wifi -d ${serial} (the cable can stay in: looktap drives the phone over Wi-Fi while USB is slow).`);

/**
 `adb devices` (with -l) → [{ id, state, usb, model }]: state is adb's word (device, unauthorized, offline,
 recovery …), usb the port path (2-1.1.1) when it's on USB.
 */
export function parseAdbDevices(text) {
  return text
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [id, state] = l.split(/\s+/);
      return { id, state, usb: /\busb:(\S+)/.exec(l)?.[1] || null, model: /\bmodel:(\S+)/.exec(l)?.[1] || null };
    })
    .filter((d) => d.id && d.state && !d.id.startsWith('*'));
}

/**
 How many hubs a USB port path goes through: `2-1` is a port on the Mac's own bus, every `.n` after it one hub more
 (`2-1.1.1`: two hubs). Hubs, especially nested and unpowered ones, are the usual cause of an adb link that stalls.
 */
export const hubsOn = (usb) => (usb ? (usb.split('-')[1] || '').split('.').length - 1 : 0);

/**
 The probe's result → its state: ok, slow, unresponsive, unauthorized, offline, missing or adb-server-hung.
 `devices`: the `adb devices` text, or null when that timed out. `echo`: { ms, out } or null when it timed out.
 */
export function classify({ devices, state, echo }, serial) {
  if (devices == null) return 'adb-server-hung';
  const row = parseAdbDevices(devices).find((d) => d.id === serial);
  if (!row) return 'missing';
  if (row.state === 'unauthorized') return 'unauthorized';
  if (row.state === 'offline') return 'offline';
  if (row.state !== 'device' && state !== 'device') return row.state;
  if (!echo) return 'unresponsive';
  if (!/\bok\b/.test(echo.out)) return 'unresponsive';
  return echo.ms > SLOW_MS ? 'slow' : 'ok';
}

/** What a state means, and what to do: the line every stuck command prints. */
export function explain(state, serial, { ms = PROBE_MS, latency, what = 'shell echo ok' } = {}) {
  const doctor = `run looktap doctor -d ${serial}`;
  const secs = (t) => `${Math.round(t / 1000)} s`;
  switch (state) {
    case 'adb-server-hung':
      return { layer: 'adb-server', text: `the adb server on this computer did not answer \`adb devices\` in ${secs(SERVER_MS)} (the server is stuck, not the phone). ${doctor} (--fix restarts it, after listing who else is using adb)` };
    case 'missing':
      return { layer: 'usb', text: `${serial} isn't connected (adb devices doesn't list it): check the cable, or looktap devices for what is` };
    case 'unauthorized':
      return { layer: 'device', text: `${serial} hasn't allowed this computer: unlock it and accept "Allow USB debugging?" (if no prompt shows, toggle USB debugging off and on)` };
    case 'offline':
      return { layer: 'usb', text: `adb lists ${serial} as offline: the USB link is up but adb can't talk to it. Replug the cable (straight into the computer, not a hub), or ${doctor}` };
    case 'unresponsive':
      return {
        layer: 'usb',
        text: `the device did not answer \`adb ${what}\` in ${secs(ms)}, though adb lists it: the link to the phone is stalled, or slower than looktap waits (not the adb server, which answers).${wifiHint(serial)} A slow link can be given longer: LOOKTAP_ADB_TIMEOUT=<seconds>. Or ${doctor}`,
      };
    case 'slow':
      return {
        layer: 'usb',
        text: `${serial} answers, but slowly (${(latency / 1000).toFixed(1)} s for a round trip): looktap waits up to ${secs(linkTimeout(DEVICE_TIMEOUT, latency))} for each adb call on this link, so commands work but crawl. A hub or a worn cable is the usual cause.${wifiHint(serial)}`,
      };
    default:
      return { layer: 'device', text: `adb reports ${serial} as ${state}; ${doctor}` };
  }
}

/**
 Probe the way to `serial`: `adb devices -l` (is the server alive, is the device listed and in which state), then a
 timed `shell echo ok`. { state, latency, usb, at }. Cached for ~10 s across looktap processes, so a run of
 commands probes once.
 */
export function probe(serial, { fresh = false, timeout = PROBE_MS } = {}) {
  const cache = readJson(CACHE, {});
  const hit = cache[serial];
  if (!fresh && hit && Date.now() - hit.at < FRESH_MS && ['ok', 'slow'].includes(hit.state)) return hit;
  let devices = null;
  try {
    devices = run(ADB, ['devices', '-l'], { allowFail: true, strict: true, timeout: Math.min(timeout, SERVER_MS) });
  } catch (e) {
    if (!(e instanceof TimedOut)) throw e;
  }
  const row = devices == null ? null : parseAdbDevices(devices).find((d) => d.id === serial);
  let echo = null;
  if (row?.state === 'device') {
    const t = Date.now();
    try {
      echo = { out: run(ADB, ['-s', serial, 'shell', 'echo', 'ok'], { allowFail: true, strict: true, timeout }), ms: Date.now() - t };
    } catch (e) {
      if (!(e instanceof TimedOut)) throw e;
    }
  }
  // `listed`: the other ids adb can drive, where a Wi-Fi way to the same phone is looked for when this one is slow.
  const listed = devices == null ? [] : parseAdbDevices(devices).filter((d) => d.state === 'device' && d.id !== serial).map((d) => d.id);
  const result = { state: classify({ devices, echo }, serial), latency: echo?.ms ?? null, usb: row?.usb ?? null, limit: timeout, listed, at: Date.now() };
  try {
    writeJson(CACHE, { ...readJson(CACHE, {}), [serial]: result });
  } catch {}
  return result;
}

/** Forget the cached probe (a command just found the device stuck, or adb was restarted). */
export function forget(serial) {
  const cache = readJson(CACHE, {});
  if (!(serial in cache) && !cache[ROUTES]?.[serial]) return;
  delete cache[serial];
  if (cache[ROUTES]) delete cache[ROUTES][serial];
  try {
    writeJson(CACHE, cache);
  } catch {}
}

/**
 Before a device command: probe, and stop at once with what is wrong when the device can't be driven. A slow link
 is let through with a warning. Returns the probe.

 `twin(ids)`: the id of the same phone over Wi-Fi among `ids` (adb's other devices), or null. When the USB link is slow
 or stalled and that one answers well, the probe of it is returned, with `via` (its id) and `over` (the USB probe):
 the command drives the phone over Wi-Fi. The choice is kept for a minute, so the next commands don't wait on USB again.
 */
export function assertHealthy(serial, { warn = (m) => console.error(`looktap: ${m}`), twin = null } = {}) {
  const routed = twin && readJson(CACHE, {})[ROUTES]?.[serial];
  if (routed && Date.now() - routed.at < ROUTE_MS) {
    const q = probe(routed.id);
    if (q.state === 'ok') return { ...q, via: routed.id, over: routed.over };
  }
  const p = probe(serial);
  if (p.state === 'ok') return p;
  if (twin && ['slow', 'unresponsive'].includes(p.state)) {
    const id = twin(p.listed || []);
    const q = id && probe(id);
    if (q?.state === 'ok') {
      const over = { state: p.state, latency: p.latency, limit: p.limit };
      warn(`${serial} ${p.state === 'slow' ? `answers slowly over USB (${(p.latency / 1000).toFixed(1)} s for a round trip)` : `did not answer over USB in ${Math.round(p.limit / 1000)} s`}: driving it over Wi-Fi (${id}, ${q.latency} ms for a round trip) instead`);
      const cache = readJson(CACHE, {});
      try {
        writeJson(CACHE, { ...cache, [ROUTES]: { ...cache[ROUTES], [serial]: { id, over, at: Date.now() } } });
      } catch {}
      return { ...q, via: id, over };
    }
  }
  const { layer, text } = explain(p.state, serial, { latency: p.latency, ms: p.limit });
  if (p.state === 'slow') {
    warn(text);
    return p;
  }
  forget(serial);
  throw new StuckError(text, { layer, state: p.state });
}

/**
 A call that ran out of time, turned into what is wrong: the adb server itself (when `adb devices` doesn't answer
 either) or the link to the device.
 */
export function stuckError(serial, e) {
  forget(serial);
  // The server gets as long as `adb devices` gets anywhere else: a server busy with a slow USB link still answers,
  // more slowly, and is not the thing to blame (or to restart).
  let server = true;
  try {
    run(ADB, ['devices'], { allowFail: true, strict: true, timeout: SERVER_MS });
  } catch {
    server = false;
  }
  const what = e.args?.filter((a) => a !== '-s' && a !== serial).slice(0, 4).join(' ');
  if (!server) {
    const { layer, text } = explain('adb-server-hung', serial);
    return new StuckError(`${text}${what ? ` (it was running: adb ${what})` : ''}`, { layer, state: 'adb-server-hung' });
  }
  const { layer, text } = explain('unresponsive', serial, { ms: e.ms, what: what || 'shell' });
  return new StuckError(text, { layer, state: 'unresponsive' });
}

/** `ps -axo pid,ppid,etime,command` → [{ pid, ppid, etime, secs, command }]. */
export function parsePs(text) {
  return text
    .split('\n')
    .slice(1)
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map(([, pid, ppid, etime, command]) => ({ pid: Number(pid), ppid: Number(ppid), etime, secs: etimeSecs(etime), command }));
}

/** ps's elapsed time ([[dd-]hh:]mm:ss) → seconds. */
export function etimeSecs(etime) {
  const [days, rest] = etime.includes('-') ? etime.split('-') : [0, etime];
  const parts = rest.split(':').map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Number(days) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/** A process that talks to a device: an adb client or server, or a libimobiledevice tool (idevicesyslog …). */
export function deviceProcess(command) {
  const exe = command.split(/\s+/)[0].split('/').pop();
  if (exe === 'adb') return /\bfork-server\b|\bnodaemon\b/.test(command) ? 'adb server' : 'adb';
  if (/^idevice/.test(exe)) return exe;
  return null;
}

/** Every adb and idevice* process on this computer: { pid, ppid, secs, etime, command, kind }. */
export function deviceProcesses() {
  return parsePs(run('ps', ['-axo', 'pid,ppid,etime,command'], { allowFail: true, timeout: 5000 }))
    .map((p) => ({ ...p, kind: deviceProcess(p.command) }))
    .filter((p) => p.kind && p.pid !== process.pid);
}

/** The adb server: { version, pid } (pid from ps; null when it isn't running). */
export function adbServer() {
  let version = null;
  try {
    version = /Android Debug Bridge version ([\d.]+)/.exec(run(ADB, ['version'], { allowFail: true, strict: true, timeout: 5000 }))?.[1] || null;
  } catch {}
  const server = deviceProcesses().find((p) => p.kind === 'adb server');
  return { version, pid: server?.pid ?? null, secs: server?.secs ?? null };
}

/** `adb reverse --list` → [{ serial?, remote, local }] (adb prints "<serial>? <remote> <local>" or "host-N tcp:8081 tcp:8081"). */
export function parseReverse(text) {
  return text
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 3 && /^tcp:|^localabstract:/.test(p.at(-2)))
    .map((p) => ({ remote: p.at(-2), local: p.at(-1) }));
}
