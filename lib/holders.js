// Everything holding the connection to one device, and clearing it so a new session can take the device over:
// `looktap who <device>` lists it, `looktap release <device> --all` clears it.
//
// What holds an Android device, on this computer: looktap commands (their leases), `looktap live` and `looktap mcp`,
// adb clients (some left behind by a process that is gone), and other tools (scrcpy, Appium, Maestro, Android Studio).
// Through adb: looktap's port forwards to its helper, reverse rules (Metro's: they stay). On the phone: looktap's helper
// (app_process, as adb's shell user), the runner app, and other automation (Appium's servers, Maestro, scrcpy's
// server, a uiautomator dump). A phone on USB and on Wi-Fi is one phone under two adb ids: both are looked at.
//
// An iPhone or a simulator, on this computer: looktap commands, looktap's runner session for a real iPhone (an
// `xcodebuild test-without-building`, or lib/xctest.js on iOS 16 and older: the runner app on the phone lives as long
// as it does), looktap's simulator helper (looktap-sim), simctl and devicectl calls left behind, and other tools on the
// same device (WebDriverAgent or Maestro's xcodebuild, iproxy port forwards, pymobiledevice3 or go-ios tunnels, idb,
// Instruments). The CoreDevice tunnel (iOS 17+) is macOS's, shared with Xcode: shown, never stopped. iOS gives the Mac
// no process list of the phone, so what runs there is told by the session that runs it.
//
// Clearing is split by who it can hurt. What nobody is using any more (a lease whose process is gone, an adb client
// whose parent is gone, looktap's forwards and helper when no looktap command is running) goes without asking. What
// someone may be using right now (a looktap command mid-run, `live` streaming the device, any tool that isn't
// looktap) is listed, and stopped only with --force, after asking (or --yes).
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { deviceProcess, etimeSecs, forget, parseAdbDevices, parsePs } from './health.js';
import { age, alive, drop, leaseLine, leases } from './lease.js';
import { bootedSimulators } from './ios.js';
import { devicectlList, lockdownPhones } from './iosdevice.js';
import { ADB, HOME, UsageError, readJson, run, sleep, writeJson } from './util.js';

/** A device id as lease files name it. */
const safe = (device) => String(device).replace(/[^\w.-]/g, '_');

/** Packages on the phone that hold its UiAutomation or screen for another tool: package prefix → the tool. */
const DEVICE_TOOLS = [
  [/^io\.appium\./, 'Appium'],
  [/^dev\.mobile\.maestro/, 'Maestro'],
  [/^com\.github\.uiautomator/, 'uiautomator2 (atx)'],
  [/com\.genymobile\.scrcpy\.Server/, 'scrcpy'],
  [/^uiautomator\b|\buiautomator (dump|runtest|events)/, 'uiautomator'],
];

/**
 A process on this computer that can drive a device: { kind, tool } or null. kind: looktap (a looktap command, live,
 mcp), session (looktap's runner session or simulator helper), adb or client (adb, simctl, devicectl calls),
 adb server, tool (anything that isn't looktap's).
 */
export function macKind(command) {
  const exe = command.split(/\s+/)[0].split('/').pop();
  // xcrun runs the tool it's given: the tool decides.
  if (exe === 'xcrun') return macKind(command.replace(/^\S+\s+/, ''));
  const adb = deviceProcess(command);
  if (adb) return { kind: adb.startsWith('idevice') ? 'tool' : adb, tool: adb };
  if (exe === 'node' || exe === 'looktap') {
    if (/\/lib\/xctest\.js\s/.test(command)) return { kind: 'session', tool: "looktap's runner session (testmanagerd)" };
    if (/@looktap\/cli\/|(^|[\s/])bin\/looktap(\.js)?(\s|$)|^looktap(\s|$)/.test(command)) return { kind: 'looktap', tool: 'looktap' };
    if (/\bappium\b/.test(command)) return { kind: 'tool', tool: 'Appium' };
    return null;
  }
  if (exe === 'looktap-sim') return { kind: 'session', tool: "looktap's simulator helper" };
  if (exe === 'xcodebuild') {
    if (/WebDriverAgent/i.test(command)) return { kind: 'tool', tool: 'WebDriverAgent (Appium)' };
    if (/maestro/i.test(command)) return { kind: 'tool', tool: 'Maestro' };
    if (/looktap/i.test(command)) return { kind: 'session', tool: "looktap's runner session (xcodebuild)" };
    return { kind: 'tool', tool: 'xcodebuild' };
  }
  if (exe === 'simctl' || exe === 'devicectl') return { kind: 'client', tool: exe };
  if (exe === 'iproxy') return { kind: 'tool', tool: 'iproxy (a port forward to the phone)' };
  if (/pymobiledevice3/.test(command)) return { kind: 'tool', tool: /tunnel/.test(command) ? 'pymobiledevice3 tunnel' : 'pymobiledevice3' };
  if (exe === 'ios' && /\s(tunnel|forward|runwda|runtest|runxctest)\b/.test(command)) return { kind: 'tool', tool: 'go-ios' };
  if (exe === 'idb_companion') return { kind: 'tool', tool: 'idb' };
  if (exe === 'xctrace') return { kind: 'tool', tool: 'Instruments (xctrace)' };
  if (exe === 'scrcpy') return { kind: 'tool', tool: 'scrcpy' };
  if (exe === 'maestro' || (exe === 'java' && /\bmaestro\b/i.test(command))) return { kind: 'tool', tool: 'Maestro' };
  if (exe === 'appium') return { kind: 'tool', tool: 'Appium' };
  if (exe === 'studio' && /Android Studio/.test(command)) return { kind: 'tool', tool: 'Android Studio' };
  return null;
}

/** The looktap command a looktap process runs ("live", "ls", "mcp"), and the device it names with -d (or null). */
export function looktapCommand(command) {
  const args = command.replace(/^.*?(?:@looktap\/cli\/\S*|bin\/looktap(?:\.js)?|^looktap)(\s|$)/, '').trim().split(/\s+/).filter(Boolean);
  const words = [];
  let device = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-d' || args[i] === '--device') device = args[++i] ?? null;
    else if (args[i] === '-p' || args[i] === '--platform' || args[i] === '--port' || args[i] === '--host') i++;
    else if (!args[i].startsWith('-')) words.push(args[i]);
  }
  return { cmd: words[0] || '', device };
}

/** The device a process names (-s serial, -u udid, --serial, -destination id=…), or null (adb's default device). */
export const namedDevice = (command) =>
  /\s-(?:s|u)\s+(\S+)/.exec(command)?.[1] || /\s--(?:udid|serial|device)[= ](\S+)/.exec(command)?.[1] || /\s-destination\s+['"]?(?:[^'"\s]*,)?id=([\w-]+)/.exec(command)?.[1] || null;

/** Does `command` name one of `ids`, as an option or as a word of its own (simctl spawn <udid>, iproxy 8100 8100 <udid>)? */
export function mentions(command, ids) {
  const named = namedDevice(command);
  if (named) return ids.includes(named);
  return ids.some((id) => id.length >= 8 && new RegExp(`(^|[^\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(command));
}

/** Device ids written out in a command line: iPhone udids, simulator UUIDs. */
const UDIDS = /\b(?:[0-9A-F]{8}-[0-9A-F]{16}|[0-9a-f]{40}|[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})\b/gi;

/** Does `command` name a device, but none of `ids`? Then it is busy with another device, not this one. */
export function namesOther(command, ids) {
  if (mentions(command, ids)) return false;
  return Boolean(namedDevice(command)) || (command.match(UDIDS) || []).length > 0;
}

/** Tools for one platform only: one naming no device is only a suspect for a device of its platform. */
const ANDROID_TOOLS = /^(adb|scrcpy|Android Studio)/;
const IOS_TOOLS = /^(idevice|iproxy|pymobiledevice3|go-ios|idb|Instruments|WebDriverAgent|xcodebuild|simctl|devicectl)/;

/** `adb forward --list` → [{ serial, local, remote }]. */
export function parseForwards(text) {
  return text
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length === 3 && /^(tcp|localabstract|localfilesystem|localreserved|jdwp):/.test(p[1]))
    .map(([serial, local, remote]) => ({ serial, local, remote }));
}

/** The phone's `ps -A -o PID,USER,ETIME,ARGS` → its processes that hold it for looktap or another tool. */
export function parseDeviceHolders(text) {
  return text
    .split('\n')
    .slice(1)
    .map((l) => /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(.*?)\s*$/.exec(l))
    .filter(Boolean)
    .map(([, pid, user, etime, command]) => ({ pid: Number(pid), user, etime, secs: etimeSecs(etime), command, ...deviceKind(command) }))
    .filter((p) => p.kind);
}

/** What a process on the phone is to looktap: { kind: helper | runner | keeper | tool, tool }, or {}. */
export function deviceKind(command) {
  if (/com\.looktap\.Server/.test(command)) return { kind: 'helper', tool: "looktap's helper" };
  if (/^com\.looktap\.app(:|$|\s)/.test(command)) return { kind: 'runner', tool: 'looktap runner' };
  if (/^com\.looktap\.wifi(:|$|\s)/.test(command)) return { kind: 'keeper', tool: "looktap's Wi-Fi keeper" };
  for (const [re, tool] of DEVICE_TOOLS) if (re.test(command)) return { kind: 'tool', tool };
  return {};
}

/** The package of an app process on the phone ("io.appium.settings:remote" → "io.appium.settings"), or null. */
const packageOf = (command) => /^([a-z][\w]*(?:\.[\w]+)+)(?::\S+)?$/i.exec(command.trim())?.[1] || null;

/** "claude (pid 4211)": what started a process, from its parent. */
export function parentOf(ppid, procs) {
  if (ppid === 1) return 'nothing (its parent is gone)';
  const p = procs.find((x) => x.pid === ppid);
  const exe = p ? p.command.split(/\s+/)[0].split('/').pop() : null;
  return `${exe || '?'} (pid ${ppid})`;
}

/** Every process on this computer: { pid, ppid, etime, secs, command }. */
export const allProcesses = () => parsePs(run('ps', ['-axo', 'pid,ppid,etime,command'], { allowFail: true, timeout: 5000 }));

/** The adb ids that reach the same phone as `device` (its USB serial and its Wi-Fi id), and adb's device list. */
function idsOf(device) {
  let listed = [];
  try {
    listed = parseAdbDevices(run(ADB, ['devices', '-l'], { allowFail: true, strict: true, timeout: 10000 }));
  } catch {}
  const ids = new Set([device]);
  for (const d of listed) {
    // A wireless-debugging id names the phone's serial; a USB serial's own Wi-Fi id the same way.
    const serial = /^adb-(.+)-[^-]+\._adb-tls-connect\._tcp\.?$/.exec(d.id)?.[1];
    if (serial === device) ids.add(d.id);
    if (serial && d.id === device) ids.add(serial);
  }
  return { ids: [...ids], listed };
}

/**
 Everything holding `device` (a USB serial, Wi-Fi id, simulator or iPhone udid). `{ ids, mac: [...], forwards,
 reverses, phone: [...], via, unreachable }`. Each Mac entry: { pid, kind, tool, command, secs, parent, lease?, live,
 orphan, looktapCmd? }. `phone` is asked through the first of `ids` that answers within `timeout`.
 */
export function holders(device, { timeout = 5000, self = process.pid, procs: list = allProcesses, ios = IOS, phone: ask = true } = {}) {
  const { ids, listed } = idsOf(device);
  const ready = listed.filter((d) => d.state === 'device');
  const android = ids.some((id) => ready.some((d) => d.id === id));
  // Not an Android device: a booted simulator, or a real iPhone (and how it's reached), or nothing looktap sees now.
  const sim = android ? null : ios.sims().find((d) => d.id === device) || null;
  const iphone = android || sim ? null : ios.phone(device);
  const platform = android ? 'android' : sim ? 'simulator' : iphone ? 'iphone' : null;
  const procs = list();
  const mine = new Set([self, process.ppid]);
  const held = leases().filter((l) => ids.includes(l.device) || ids.map(safe).includes(l.device));
  const byPid = new Map(held.map((l) => [l.pid, l]));
  const looktapPids = new Set();
  const mac = [];
  for (const p of procs) {
    if (mine.has(p.pid)) continue;
    const k = macKind(p.command);
    if (!k || k.kind === 'adb server') continue;
    const target = namedDevice(p.command);
    const ours = mentions(p.command, ids);
    const lease = byPid.get(p.pid) || null;
    const entry = { pid: p.pid, ppid: p.ppid, kind: k.kind, tool: k.tool, command: p.command, secs: p.secs, parent: parentOf(p.ppid, procs), lease, orphan: p.ppid === 1 };
    if (k.kind === 'looktap') {
      looktapPids.add(p.pid);
      const lc = looktapCommand(p.command);
      entry.looktapCmd = lc.cmd;
      // A looktap command for another device isn't this device's business; live and mcp may drive any device.
      if (!lease && lc.device && !ids.includes(lc.device)) continue;
      if (!lease && !lc.device && !['live', 'mcp'].includes(lc.cmd)) continue;
    } else if (k.kind === 'adb') {
      // An adb client naming no device talks to adb's only device, if there is just one.
      if (target ? !ids.includes(target) : ready.length !== 1 || !android) continue;
    } else if (k.kind === 'session' || k.kind === 'client') {
      // looktap's runner session and helper, simctl and devicectl calls: only the ones for this device.
      if (!ours) continue;
    } else {
      // Another tool: one naming another device isn't in the way; one naming none may be driving this one, if it
      // drives devices of its kind (Appium and Maestro drive both).
      if (!ours && namesOther(p.command, ids)) continue;
      if (!ours && (!platform || (android ? IOS_TOOLS.test(k.tool) : ANDROID_TOOLS.test(k.tool)))) continue;
    }
    mac.push(entry);
  }
  for (const e of mac) {
    // An adb client a looktap process started is that process's; one whose parent is gone is left over.
    e.byLooktap = looktapPids.has(e.ppid);
    e.stale = (e.kind === 'adb' || e.kind === 'client') && (e.orphan || (e.secs > 600 && !/\blogcat\b|\bshell\s*$|\blog stream\b/.test(e.command)));
  }
  // The runner session looktap started last (its pid file): any other one for this phone is a left-over.
  const current = Number(readJson(join(HOME, 'device', device, 'xcodebuild.pid'), 0));
  for (const e of mac) if (e.kind === 'session' && /runner session/.test(e.tool) && current && e.pid !== current) e.stale = true;
  const dead = held.filter((l) => l.dead);
  // Leases whose process isn't among the running ones (an MCP server's, or another computer user's) still show.
  const leased = held.filter((l) => !l.dead && !mac.some((e) => e.pid === l.pid));

  let forwards = [], reverses = [], phone = [], via = null;
  const unreachable = [];
  // `phone: false`: only the processes on this computer, which a slow or stalled link can't hold up: not the phone's
  // side, nor adb's forwards (looktap's own, to its helper).
  if (android && ask) {
    forwards = parseForwards(run(ADB, ['forward', '--list'], { allowFail: true, timeout })).filter((f) => ids.includes(f.serial));
    for (const id of ids.filter((i) => ready.some((d) => d.id === i))) {
      try {
        const out = run(ADB, ['-s', id, 'shell', 'ps -A -o PID,USER,ETIME,ARGS'], { allowFail: true, strict: true, timeout });
        phone = parseDeviceHolders(out);
        reverses = parseRev(run(ADB, ['-s', id, 'reverse', '--list'], { allowFail: true, strict: true, timeout }));
        via = id;
        break;
      } catch {
        unreachable.push(id);
      }
    }
  }
  return { device, ids, mac, dead, leased, forwards, reverses, phone, via, unreachable, android, platform, sim, iphone };
}

/**
 How looktap sees iOS devices, for holders(): booted simulators, and a real iPhone's name, iOS version and the ways
 to it (USB through usbmuxd, Wi-Fi, the CoreDevice tunnel). Replaced in tests.
 */
const IOS = {
  sims: () => {
    try {
      return bootedSimulators();
    } catch {
      return [];
    }
  },
  phone: (udid) => {
    if (!/^[0-9A-F]{8}-[0-9A-F]{16}$|^[0-9a-f]{40}$/i.test(udid)) return null;
    const cd = devicectlList().find((d) => d.hardwareProperties?.udid === udid);
    const ld = lockdownPhones().find((p) => p.id === udid);
    if (!cd && !ld) return null;
    const cp = cd?.connectionProperties || {};
    const ways = [];
    if (ld) ways.push(ld.connection === 'USB' ? 'USB (usbmuxd)' : 'Wi-Fi (usbmuxd)');
    if (cd && cp.tunnelState && cp.tunnelState !== 'unavailable') ways.push(`CoreDevice tunnel over ${cp.transportType === 'wired' ? 'USB' : 'Wi-Fi'}: ${cp.tunnelState}`);
    return { name: cd?.deviceProperties?.name || ld?.name || 'iPhone', os: cd?.deviceProperties?.osVersionNumber || ld?.os || '', ways, tunnel: cp.tunnelState === 'connected' };
  },
};

/** `adb reverse --list` → [{ remote, local }]. */
const parseRev = (text) =>
  text
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 3 && /^tcp:|^localabstract:/.test(p.at(-2)))
    .map((p) => ({ remote: p.at(-2), local: p.at(-1) }));

/** One Mac process as a line: pid, age, what it is, who started it, and its state. */
function macLine(e, now = Date.now()) {
  const state = e.lease
    ? e.lease.dead ? 'DEAD hold' : `holds it (${e.lease.kind === 'exclusive' ? 'exclusive' : 'shared'}: "${e.lease.command}")`
    : e.stale ? (e.kind === 'session' ? 'STALE: an older session, replaced' : e.orphan ? 'STALE: left over, its parent is gone' : 'STALE: running long without streaming')
    : e.kind === 'looktap' ? 'may use it (not holding it now)'
    : e.kind === 'session' ? "looktap's, idle between commands"
    : 'running';
  const cmd = e.command.length > 90 ? `${e.command.slice(0, 90)} …` : e.command;
  return `  pid ${e.pid}  for ${age(e.secs * 1000)}  ${e.tool}  started by ${e.parent}  ${state}\n      ${cmd}`;
}

/** The picture as `who <device>` prints it. */
export function holdersLines(h) {
  const what = h.sim ? ` (simulator: ${h.sim.name})` : h.iphone ? ` (iPhone: ${h.iphone.name}${h.iphone.os ? `, iOS ${h.iphone.os}` : ''})` : h.ids.length > 1 ? ` (the same phone as ${h.ids.filter((i) => i !== h.device).join(', ')})` : '';
  const lines = [`${h.device}${what}`];
  if (h.iphone) lines.push(`ways to it: ${h.iphone.ways.join(' · ') || 'none right now (not on USB, and not reachable over Wi-Fi)'}`);
  if (!h.platform) lines.push('(looktap sees no device by that id now: only what this computer has for it is listed)');
  const looktap = h.mac.filter((e) => e.kind === 'looktap' || e.kind === 'session');
  const adb = h.mac.filter((e) => e.kind === 'adb' || e.kind === 'client');
  const tools = h.mac.filter((e) => e.kind === 'tool');
  lines.push('on this computer:');
  if (!looktap.length && !adb.length && !tools.length && !h.dead.length && !h.leased.length) lines.push('  nothing');
  for (const e of looktap) lines.push(macLine(e));
  for (const l of h.leased) lines.push(`  ${leaseLine(l)}`);
  for (const l of h.dead) lines.push(`  ${leaseLine(l)}`);
  for (const e of adb) lines.push(macLine(e));
  for (const e of tools) lines.push(macLine(e));
  if (h.android) {
    lines.push(`adb forwards: ${h.forwards.map((f) => `${f.local} → ${f.remote}${h.ids.length > 1 ? ` (${f.serial})` : ''}${f.remote === 'localabstract:looktap' ? " (looktap's helper)" : ''}`).join(', ') || 'none'}`);
    if (h.via) {
      lines.push(`adb reverse: ${h.reverses.map((r) => `${r.remote} → ${r.local}`).join(', ') || 'none'}`);
      lines.push(`on the phone (asked through ${h.via}):`);
      if (!h.phone.length) lines.push('  nothing of looktap or another automation tool');
      for (const p of h.phone) lines.push(`  pid ${p.pid}  for ${age(p.secs * 1000)}  ${p.tool}  (${p.user})  ${p.command.length > 80 ? `${p.command.slice(0, 80)} …` : p.command}`);
    } else lines.push(`on the phone: not asked: ${h.unreachable.join(', ') || h.device} did not answer in 5 s (looktap doctor -d ${h.device})`);
  }
  if (h.iphone) {
    const session = h.mac.find((e) => e.kind === 'session' && !e.stale);
    lines.push(`on the phone: ${session ? `looktap's runner, for as long as its session (pid ${session.pid}) runs` : 'no looktap runner session (the next command starts one)'}; iOS lists the phone's processes to no one, so another tool's runner shows here by its session on this computer`);
    if (h.iphone.tunnel) lines.push("the CoreDevice tunnel is macOS's, shared with Xcode and every tool: never stopped by looktap");
  }
  const plan = planRelease(h);
  if (plan.clear.length) lines.push(`looktap release ${h.device} --all clears ${plan.clear.length} thing${plan.clear.length > 1 ? 's' : ''} nobody is using now${plan.force.length ? `; --force also stops the ${plan.force.length} in use (asks first)` : ''}`);
  else if (plan.force.length) lines.push(`looktap release ${h.device} --all --force stops the ${plan.force.length} in use (asks first)`);
  return lines;
}

/**
 What `release --all` does, split by who it can hurt: `clear` (nobody is using it), `force` (someone may be: only
 with --force), `keep` (lines: reverse rules, the runner app and the Wi-Fi keeper stay). Each step is
 { verb, item, run() }: "killed" + "a left-over adb client pid 812 …".
 */
export function planRelease(h) {
  const clear = [], force = [], keep = [];
  const busy = h.mac.some((e) => e.kind === 'looktap' && e.lease && !e.lease.dead) || h.leased.length > 0;
  const proc = (e, what) => `${what} pid ${e.pid} (for ${age(e.secs * 1000)}, started by ${e.parent}): ${e.command.length > 100 ? `${e.command.slice(0, 100)} …` : e.command}`;
  const kill = (verb, e, what) => ({ verb, item: proc(e, what), pid: e.pid, run: () => killMac(e.pid) });
  for (const l of h.dead) clear.push({ verb: 'cleared', item: `a dead hold: ${l.owner} "${l.command}" (pid ${l.pid})`, run: () => drop(l) });
  for (const e of h.mac) {
    if (e.kind === 'looktap') {
      // Holding it: a command mid-run, or live streaming it. live or mcp not holding it now isn't in the way.
      if (e.lease && !e.lease.dead) force.push(kill('stopped', e, `looktap ${e.looktapCmd || 'command'} holding it,`));
      continue;
    }
    if (e.kind === 'adb' || e.kind === 'client') {
      if (e.stale || (e.byLooktap && !busy)) clear.push(kill('killed', e, `${e.orphan ? 'a left-over' : 'a stale'} ${e.tool === 'adb' ? 'adb client' : `${e.tool} call`},`));
      else if (!e.byLooktap) force.push(kill('killed', e, `${e.tool === 'adb' ? 'an adb client' : `a ${e.tool} call`} looktap did not start,`));
      continue;
    }
    if (e.kind === 'session') {
      // looktap's runner session or simulator helper: free when no looktap command holds the device (an older,
      // replaced session always is). The next command starts a fresh one.
      const step = kill('stopped', e, `${e.tool},`);
      const pidFile = join(HOME, 'device', h.device, 'xcodebuild.pid');
      if (/runner session/.test(e.tool)) step.run = async () => (await killMac(e.pid), Number(readJson(pidFile, 0)) === e.pid && rmFile(pidFile));
      (busy && !e.stale ? force : clear).push(step);
      continue;
    }
    force.push(kill('stopped', e, `${e.tool},`));
  }
  for (const l of h.leased) force.push({ verb: 'cleared', item: `the hold of ${l.owner} "${l.command}" (pid ${l.pid}, not running on this computer as looktap)`, run: () => drop(l) });
  // looktap's own way to its helper: free when no looktap command holds the device, else that command's.
  const mine = busy ? force : clear;
  for (const f of h.forwards.filter((x) => x.remote === 'localabstract:looktap'))
    mine.push({ verb: 'removed', item: `looktap's adb forward ${f.local} → ${f.remote} (${f.serial})`, run: () => run(ADB, ['-s', f.serial, 'forward', '--remove', f.local], { allowFail: true, timeout: 5000 }) });
  for (const p of h.phone.filter((x) => x.kind === 'helper'))
    mine.push({ verb: 'stopped', item: `looktap's helper on the phone (pid ${p.pid}, for ${age(p.secs * 1000)}): the next looktap command starts a fresh one`, run: () => run(ADB, ['-s', h.via, 'shell', 'kill', String(p.pid)], { allowFail: true, timeout: 5000 }) });
  for (const p of h.phone.filter((x) => x.kind === 'tool')) {
    const pkg = packageOf(p.command);
    force.push({
      verb: 'stopped',
      item: `${p.tool} on the phone (pid ${p.pid}, for ${age(p.secs * 1000)}${pkg ? `, ${pkg}` : ''})`,
      run: () => run(ADB, ['-s', h.via, 'shell', ...(pkg ? ['am', 'force-stop', pkg] : ['kill', String(p.pid)])], { allowFail: true, timeout: 5000 }),
    });
  }
  for (const r of h.reverses) keep.push(`kept adb reverse ${r.remote} → ${r.local}${r.remote === 'tcp:8081' ? ' (Metro)' : ''}`);
  for (const p of h.phone.filter((x) => x.kind === 'runner')) keep.push(`kept ${p.tool} (an app: it holds nothing, and connects to the next helper by itself)`);
  for (const p of h.phone.filter((x) => x.kind === 'keeper')) keep.push(`kept ${p.tool} (it keeps Wireless debugging on, the way back to the phone)`);
  return { clear, force, keep };
}

const rmFile = (path) => {
  try {
    unlinkSync(path);
  } catch {}
};

/** End a process on this computer: asked first (SIGTERM), then made to (SIGKILL) if it's still there after 2 s. */
async function killMac(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 20 && alive(pid); i++) await sleep(100);
  if (alive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

/**
 `release <device> --all`: clear what nobody is using, and with `force` (after asking, or `yes`) what someone may
 be. Returns the lines to print: every thing it did, what it kept, and what it left (with the flag that stops it).
 */
export async function releaseAll(device, { force = false, yes = false, confirm = async () => false, say = () => {}, procs, ios } = {}) {
  if (!device) throw new UsageError('usage: looktap release <device> --all [--force]');
  const h = holders(device, { ...(procs && { procs }), ...(ios && { ios }) });
  const plan = planRelease(h);
  const steps = [...plan.clear];
  if (plan.force.length && force) {
    say(`in use, and --force stops ${plan.force.length > 1 ? 'them' : 'it'}:\n${plan.force.map((s) => `  ${s.item}`).join('\n')}`);
    if (!yes && !(await confirm(`stop ${plan.force.length === 1 ? 'it' : `these ${plan.force.length}`}?`))) throw new UsageError('nothing stopped (pass --yes to stop them without asking)');
    steps.push(...plan.force);
  }
  const out = [];
  for (const s of steps) {
    await s.run();
    out.push(`${s.verb} ${s.item}`);
  }
  // What looktap remembers about the way to the device starts over too: the probe, the Wi-Fi route, the helper's port.
  for (const id of h.ids) forget(id);
  if (steps.length) {
    const STATE = join(HOME, 'helpers.json');
    const state = readJson(STATE, {});
    if (state.android) {
      for (const id of h.ids) delete state.android[id];
      try {
        writeJson(STATE, state);
      } catch {}
    }
  }
  if (!out.length) out.push(`nothing left over on ${device}`);
  out.push(...plan.keep);
  if (plan.force.length && !force) out.push(`left alone, in use (looktap release ${device} --all --force stops ${plan.force.length > 1 ? 'them' : 'it'}, after asking):\n${plan.force.map((s) => `  ${s.item}`).join('\n')}`);
  if (h.android && !h.via && h.unreachable.length) out.push(`the phone didn't answer through ${h.unreachable.join(', ')}: what runs on it wasn't looked at (looktap doctor -d ${device})`);
  return out;
}

/**
 For a phone that is slow or doesn't answer: what else on this computer is using it (adb clients such as a logcat in
 another terminal, scrcpy, Android Studio, other looktap sessions), and the command that clears them, as a sentence
 starting with a space, or ''. Each of them shares the one adb link to the phone, and a left-over one keeps it busy.
 Asks nothing of the phone.
 */
export function othersUsing(device, opts = {}) {
  try {
    return othersNote(holders(device, { ...opts, phone: false }));
  } catch {
    return '';
  }
}

/** othersUsing's sentence, from holders() (without the phone's side). */
export function othersNote(h) {
  const others = h.mac.filter((e) => e.kind !== 'session');
  if (!others.length && !h.dead.length && !h.leased.length) return '';
  const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const the = (n) => (n === 1 ? 'the one' : `the ${n}`);
  const groups = new Map();
  for (const e of others) {
    const name = e.kind === 'looktap' ? `looktap ${e.looktapCmd || 'command'}` : e.tool === 'adb' ? 'adb client' : e.tool;
    groups.set(name, [...(groups.get(name) || []), e]);
  }
  const parts = [...groups].map(([name, es]) => {
    const oldest = es.reduce((a, b) => (a.secs > b.secs ? a : b));
    const left = es.filter((e) => e.stale).length;
    return `${count(es.length, name)} (${es.length > 1 ? 'oldest: ' : ''}pid ${oldest.pid}, for ${age(oldest.secs * 1000)}${left ? `${es.length > 1 ? `, ${left} ` : ', '}left over` : ''})`;
  });
  if (h.leased.length || h.dead.length) parts.push(count(h.leased.length + h.dead.length, 'looktap hold'));
  const plan = planRelease(h);
  const fix = [
    plan.clear.length && `looktap release ${h.device} --all clears ${the(plan.clear.length)} nobody is using`,
    plan.force.length && `${plan.clear.length ? '--all --force also stops' : `looktap release ${h.device} --all --force stops`} ${the(plan.force.length)} in use, after asking`,
  ].filter(Boolean).join('; ');
  return ` Also using it on this computer, over the same adb link: ${parts.join(', ')}. If they aren't yours: ${fix ? `${fix} (looktap who ${h.device} lists them)` : `looktap who ${h.device} lists them`}.`;
}

/** For an error: the automation tools on the phone that hold its UiAutomation, from its process list, as a sentence. */
export function rivalsOn(phoneText, device) {
  const rivals = parseDeviceHolders(phoneText).filter((p) => p.kind === 'tool');
  if (!rivals.length) return '';
  return `${[...new Set(rivals.map((p) => p.tool))].join(', ')} ${rivals.length > 1 ? 'are' : 'is'} running on the phone (${rivals.map((p) => `pid ${p.pid}`).join(', ')}): looktap release ${device} --all --force stops ${rivals.length > 1 ? 'them' : 'it'}`;
}

/**
 For an iPhone runner that won't start or answer: the other UI test sessions on `udid` (WebDriverAgent, Maestro,
 another xcodebuild, a go-ios or pymobiledevice3 runner) and looktap's older ones (not `current`), as a sentence.
 */
export function sessionRivals(udid, current = 0, procs = allProcesses()) {
  const found = procs
    .filter((p) => p.pid !== current && p.pid !== process.pid && mentions(p.command, [udid]))
    .map((p) => ({ ...p, k: macKind(p.command) }))
    .filter((p) => p.k && (p.k.kind === 'session' ? /runner session/.test(p.k.tool) : p.k.kind === 'tool' && /WebDriverAgent|Maestro|xcodebuild|go-ios|pymobiledevice3/.test(p.k.tool)));
  if (!found.length) return '';
  const theirs = found.filter((p) => p.k.kind === 'tool');
  const names = found.map((p) => `${p.k.kind === 'session' ? "an older runner session of looktap's" : p.k.tool} (pid ${p.pid}, for ${age(p.secs * 1000)})`).join(', ');
  return `. Only one UI test session can drive an iPhone, and ${names} ${found.length > 1 ? 'are' : 'is'} running for this one: looktap release ${udid} --all${theirs.length ? ' --force' : ''} stops ${found.length > 1 ? 'them' : 'it'}${theirs.length ? ', after asking' : ''}`;
}
