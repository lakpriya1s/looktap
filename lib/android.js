// Android emulator/device driver. No Appium, nothing installed.
// Fast path: looktap's helper (native/android), a dex jar run with app_process that keeps one UiAutomation
// connection open, and the emulator's gRPC API for frames. Fallback: plain adb + `uiautomator dump`.
// Coordinates are dp (pixels ÷ density/160), so the same numbers work across screen densities.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Emulator, findEmulator } from './emulator.js';
import { parseGfxinfo, parseMeminfo, procTicks, uptimes } from './perf.js';
import { unsupported } from './capabilities.js';
import { Helper, HelperError } from './helper.js';
import { TEXT_SIZES, sizeForScale } from './conditions.js';
import { androidPermissions } from './permissions.js';
import { parseAndroidNotifications } from './notifications.js';
import { encodePng, resizePng, rotateRgb, scaleRgb } from './png.js';
import { holdsTyped } from './screen.js';
import { parseSharedPrefs, pickPrefsFiles } from './prefs.js';
import { assertHealthy, etimeSecs, explain, hubsOn, linkTimeout, parseReverse, probe, stuckError } from './health.js';
import { haversine } from './geo.js';
import { othersUsing, rivalsOn } from './holders.js';
import { noticeSince } from './lease.js';
import { setTouches, touchesOn } from './touches.js';
import { ADB, DEVICE_TIMEOUT, HOME, LockedError, StuckError, TimedOut, UsageError, macName, pickMatch, readJson, run, shotPath, sleep, waitFor, writeJson } from './util.js';

const HELPER_JAR = new URL('./assets/looktap-server.jar', import.meta.url).pathname;
let jarHash;
/** The helper's version is its jar's hash: any rebuild replaces a helper still running on the device. */
const helperVersion = () => (jarHash ??= createHash('sha1').update(readFileSync(HELPER_JAR)).digest('hex').slice(0, 12));
const HELPER_REMOTE = '/data/local/tmp/looktap-server.jar';
const STATE = join(HOME, 'helpers.json');
const RECORDING = '/data/local/tmp/looktap-recording.mp4';
/** screenrecord stops by itself after this long (its own maximum on most Android versions). */
export const RECORD_LIMIT_S = 180;

/**
 Ready adb devices: { id, name, samePhoneAs? }. A phone on both USB and Wi-Fi is listed by adb twice; its Wi-Fi entry
 gets `samePhoneAs` (the USB id), so looktap can treat it as one phone and drive it over the cable.
 */
export function adbDevices() {
  let out;
  try {
    out = run(ADB, ['devices'], { allowFail: true, strict: true, timeout: 10000 });
  } catch (e) {
    if (!(e instanceof TimedOut)) throw e;
    // Not "no devices": the server itself is stuck, and every adb command will hang until it's restarted.
    throw new StuckError('the adb server on this computer did not answer `adb devices` in 10 s (the server is stuck, not the phone): run looktap doctor -d <serial> (--fix restarts it, after listing who else is using adb)', { layer: 'adb-server', state: 'adb-server-hung' });
  }
  const ids = out
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter(([id, state]) => id && state === 'device')
    .map(([id]) => id);
  const pairs = samePhones(ids, (id) => run(ADB, ['-s', id, 'shell', 'getprop', 'ro.serialno'], { allowFail: true, timeout: 5000 }).trim());
  return ids.map((id) => ({ id, name: id, ...(pairs.get(id) && { samePhoneAs: pairs.get(id) }) }));
}

/** An adb id that reaches the phone over the network: wireless debugging (mDNS) or adb connect host:port. */
export const overWifi = (id) => /_adb-tls-connect|:\d+$/.test(id);

/**
 Wi-Fi id → USB id, for phones adb lists both ways. A wireless-debugging id names the phone's serial
 (adb-<serial>-<suffix>._adb-tls-connect._tcp); an adb connect host:port one doesn't, so `serialOf(id)` asks the
 phone, and only when a USB phone is there to match.
 */
export function samePhones(ids, serialOf) {
  const usb = new Set(ids.filter((id) => !overWifi(id) && !id.startsWith('emulator-')));
  const pairs = new Map();
  if (!usb.size) return pairs;
  for (const id of ids.filter(overWifi)) {
    const serial = /^adb-(.+)-[^-]+\._adb-tls-connect\._tcp\.?$/.exec(id)?.[1] ?? serialOf(id);
    if (usb.has(serial)) pairs.set(id, serial);
  }
  return pairs;
}

/**
 The Wi-Fi id of the phone whose USB serial is `serial`, among `ids`, or null: so `-d <serial>` still finds the phone
 once its cable is out. A wireless-debugging id names the serial; an adb connect host:port one is asked.
 */
export function wifiTwin(serial, ids, serialOf) {
  const wifi = ids.filter(overWifi);
  return (
    wifi.find((id) => /^adb-(.+)-[^-]+\._adb-tls-connect\._tcp\.?$/.exec(id)?.[1] === serial) ??
    wifi.find((id) => !id.includes('_adb-tls-connect') && serialOf(id) === serial) ??
    null
  );
}

/** A stuck-link error, with what else on this computer uses the device named in it (and how to clear them). */
function named(e, serial) {
  e.message += othersUsing(serial);
  return e;
}

/** Throws when adb's stderr says the device isn't there (unplugged, or its Wi-Fi connection dropped). */
export function gone(serial, stderr) {
  if (/device '[^']*' not found|device offline|no devices\/emulators found/i.test(stderr))
    throw new UsageError(`${serial} isn't connected any more (adb: ${stderr.trim().split('\n')[0].replace(/^adb: /, '')}) — looktap devices lists what is`);
}

/** `pm list packages [--show-versioncode]` → { id, version }, by id. */
export function androidApps(text) {
  return [...text.matchAll(/^package:([\w.]+)(?:\s+versionCode:(\d+))?\s*$/gm)]
    .map((m) => ({ id: m[1], version: m[2] || '' }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** `wm density` prints "Physical density: 420" and, when overridden, "Override density: 480". */
export function parseDensity(text) {
  const o = /Override density:\s*(\d+)/.exec(text);
  const p = /Physical density:\s*(\d+)/.exec(text);
  const d = Number((o || p)?.[1]);
  return d > 0 ? d / 160 : 1;
}

/** Escape text for `adb shell input text`: spaces become %s and shell metacharacters are backslashed. */
export function escapeInput(text) {
  return text.replace(/ /g, '%s').replace(/([\\'"`<>|;&()$*?#~![\]{}])/g, '\\$1');
}

const NAMED_KEYS = { return: 'ENTER', enter: 'ENTER', escape: 'ESCAPE', delete: 'DEL', backspace: 'DEL', tab: 'TAB', space: 'SPACE', back: 'BACK', home: 'HOME', paste: 'PASTE' };

/** A key name → KEYCODE_* (selectall: Ctrl+A, which the helper sends as CTRL+KEYCODE_A). */
export function keycode(name) {
  const n = name.toLowerCase();
  if (n === 'selectall') return 'CTRL+KEYCODE_A';
  return `KEYCODE_${NAMED_KEYS[n] || name.toUpperCase().replace(/^KEYCODE_/, '')}`;
}

/** uiautomator XML → flat node list, bounds converted to dp. */
export function parseNodes(xml, scale) {
  const out = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = decode(a[2]);
    const b = (attrs.bounds || '').match(/\d+/g);
    if (!b || b.length !== 4) continue;
    const [x1, y1, x2, y2] = b.map((v) => Math.trunc(Number(v) / scale));
    out.push({
      label: attrs['content-desc'] || attrs.text || '',
      x1, y1, x2, y2,
      cls: attrs.class || '',
      focused: attrs.focused === 'true',
      ...(attrs.checkable === 'true' && { value: attrs.checked === 'true' ? '1' : '0' }), // as iOS reports a switch
    });
  }
  return out;
}

/** Helper tree nodes ({ l, c, b: [x1,y1,x2,y2] px, f, v, k, e, p, h, t }) → the same shape as parseNodes, plus flags. */
export function helperNodes(nodes, scale) {
  return nodes.map((n) => {
    const [x1, y1, x2, y2] = n.b.map((v) => Math.trunc(v / scale));
    return {
      label: n.l || '', x1, y1, x2, y2, cls: n.c || '', focused: Boolean(n.f), ...(n.v != null && { value: n.v }),
      ...(n.k && { clickable: true }), ...(n.e && { editable: true }), ...(n.p && { password: true }), ...(n.h && { hint: n.h }),
      ...(n.t != null && { text: n.t }),
    };
  });
}

/**
 A node as the platform-neutral layer sees it. A text field is named as on iOS: by its content description, else
 its hint (else no label: a web page's code boxes have neither), with what's typed in it as the value — so `fill "Email"` and `expect "Email" = …` still find it once it
 holds text. react-native-svg shapes are marked, so `ls --all` can fold a drawing into one row.
 */
export function element(n) {
  const typed = n.editable && n.text != null && !n.password;
  // A field with no content description reports its text as its label: it's named by its hint, or nothing.
  const label = typed && n.label === n.text ? n.hint || '' : n.label;
  const value = typed && n.text !== label ? n.text : n.value;
  return {
    label, type: n.cls.split('.').pop(), x: n.x1, y: n.y1, w: n.x2 - n.x1, h: n.y2 - n.y1,
    ...(value != null && { value }), ...(n.editable && { field: true }), ...(n.cls.startsWith('com.horcrux.svg.') && { svg: true }),
  };
}

/**
 The system's "isn't responding" / "keeps stopping" dialog from `dumpsys window`'s focused window, in any language:
 the window manager titles it "Application Not Responding: <process>" or "Application Error: <process>" whatever the
 phone's language. { app, why } or null.
 */
export function parseStuck(dumpsys) {
  const m = /mCurrentFocus=Window\{\S+ \S+ Application (Not Responding|Error): ([\w.:]+)\}/.exec(dumpsys);
  return m ? { app: m[2], why: m[1] === 'Error' ? 'crashed (keeps stopping)' : "isn't responding" } : null;
}

/** What to do about an install failure, by the code adb gives (INSTALL_FAILED_…). */
const INSTALL_FIXES = {
  INSTALL_FAILED_VERSION_DOWNGRADE: 'the device has a newer version of this app: uninstall it first (looktap uninstall <app>, which deletes its data), then install again',
  INSTALL_FAILED_UPDATE_INCOMPATIBLE: 'the installed copy is signed with a different key (a store or release build over a debug one): uninstall it first (looktap uninstall <app>, which deletes its data), then install again',
  INSTALL_FAILED_INSUFFICIENT_STORAGE: "the device's storage is full: free some space on it",
  INSTALL_FAILED_NO_MATCHING_ABIS: "the APK has no native code for this device's CPU (an x86_64 emulator needs an x86_64 build, a phone arm64)",
  INSTALL_FAILED_OLDER_SDK: "the device's Android is older than the app's minSdkVersion",
  INSTALL_FAILED_TEST_ONLY: 'the APK is marked test-only (android:testOnly, from Android Studio\'s Run): build it with assemble instead',
  INSTALL_FAILED_USER_RESTRICTED: 'the phone asked whether to allow the install and it was declined or timed out: allow installs over USB on the phone (some makers have a setting for it), then install again',
  INSTALL_PARSE_FAILED_NO_CERTIFICATES: "the APK isn't signed: sign it (a debug build is signed with the debug key)",
};

/** adb install's output → its failure line, with what to do about it when the code is a known one. */
export function installFailure(output) {
  const line = /Failure \[[^\]]*\]|INSTALL_\w+[^\n]*/.exec(output)?.[0] || output.trim().split('\n').pop() || 'no output from adb';
  const fix = INSTALL_FIXES[/INSTALL_\w+/.exec(line)?.[0]];
  return fix ? `${line} — ${fix}` : line;
}

/** AccessibilityWindowInfo.TYPE_* → a name. */
const WINDOW_TYPES = { 1: 'app', 2: 'keyboard', 3: 'system', 4: 'overlay', 5: 'divider', 6: 'magnifier' };

const decode = (s) =>
  s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#10;/g, '\n').replace(/&amp;/g, '&');

const center = (n) => [Math.trunc((n.x1 + n.x2) / 2), Math.trunc((n.y1 + n.y2) / 2)];

export class Android {
  constructor(serial, { out, app, wait = 0 }) {
    this.serial = serial;
    // The id the phone was picked by: leases and the activity log stay under it when health() drives it over Wi-Fi.
    this.knownAs = serial;
    this.emulated = serial.startsWith('emulator-');
    this.wait = wait;
    this.out = out;
    this.app = app;
    this._scale = process.env.LOOKTAP_SCALE ? Number(process.env.LOOKTAP_SCALE) : null;
    this.useHelper = process.env.LOOKTAP_ANDROID_HELPER !== '0';
    this._helper = undefined; // undefined: not tried yet · null: unavailable, use adb
  }

  /**
   What kind of device this is, for capabilities and errors: a Wear OS watch (emulator or real: its build says
   "watch"), else an Android emulator or device. Asked of the device once.
   */
  get kind() {
    if (this._watch === undefined) {
      try {
        this._watch = /\bwatch\b/.test(run(ADB, ['-s', this.serial, 'shell', 'getprop', 'ro.build.characteristics'], { allowFail: true, timeout: 5000 }));
      } catch {
        this._watch = false;
      }
    }
    return this._watch ? 'wearos' : this.emulated ? 'android-emulator' : 'android-device';
  }

  /** A Wear OS watch. */
  get watch() {
    return this.kind === 'wearos';
  }

  // ── helper lifecycle ──────────────────────────────────────────────────

  async hello(port) {
    try {
      const h = await Helper.open(port, 1000);
      // The computer's name and the way in, for the looktap runner app (looktap runner install) to say who is connected.
      // And how the way in is doing, for the app's Troubleshoot card: the round trip the probe measured, and what USB
      // did when the phone is driven over Wi-Fi because of it.
      const r = await h.call('hello', { host: macName(), via: overWifi(this.serial) ? 'Wi-Fi' : this.serial.startsWith('emulator-') ? 'emulator' : 'USB', ...this.link() }, { timeout: linkTimeout(1500, this.latency) });
      if (r.version === helperVersion()) {
        // Touches switched on the phone (the looktap runner app) since: the Mac's setting follows.
        if (typeof r.touches === 'boolean' && r.touches !== touchesOn(this.serial)) (setTouches(this.serial, r.touches), (this._show = undefined));
        return Object.assign(h, { allowed: r.allowed !== false, app: r.app === true, said: Date.now() });
      }
      await h.call('stop').catch(() => {});
      h.close();
    } catch {}
    return null;
  }

  /**
   Paused on the phone (the looktap runner app's Allow control switch)? Then an action is refused before it starts: the
   helper refuses its own input anyway, this covers what goes through adb (launch, open, rotate…).
   */
  async assertAllowed() {
    // Speed first: the helper's hello answered it, and a command that just connected uses that answer. Only a
    // connection kept open (looktap live) asks again. With no helper running nothing is asked: the helper enforces
    // the pause on its own input when it starts again (it keeps it in a file).
    const saved = this._helper === undefined && this.useHelper && readJson(STATE, {}).android?.[this.serial];
    const h = this._helper ?? (saved ? await this.hello(saved) : null);
    if (h && this._helper === undefined) this._helper = h;
    if (!h) return;
    const paused = Date.now() - (h.said || 0) < 2000 ? h.allowed === false : (await h.call('allowed', {}, { timeout: 1500 }).catch(() => null))?.allowed === false;
    if (paused) throw new UsageError('paused on the phone: turn Allow control back on in the looktap runner app');
  }

  /** Tell the looktap runner app what looktap just did (an entry of lib/activity.js), if the helper is already connected. */
  async noteActivity(entry, action) {
    const h = this._helper;
    if (!h?.app) return; // no runner app on screen to show it: no round trip
    await h.call('note', { what: entry.what, ok: entry.ok, action }, { timeout: 1000 }).catch(() => {});
  }

  /** Connect to the running helper, starting it if needed. Null (and adb fallback) if it can't run. */
  async helper() {
    if (this._helper !== undefined) return this._helper;
    this._helper = null;
    if (!this.useHelper) return null;
    const state = readJson(STATE, {});
    const saved = state.android?.[this.serial];
    let h = saved ? await this.hello(saved) : null;
    if (!h) {
      this.removeForwards();
      let ferr = '';
      const port = Number(this.adb(['forward', 'tcp:0', 'localabstract:looktap'], { allowFail: true, onStderr: (e) => (ferr += e) }).trim());
      if (!port) return this.noHelper(`adb forward failed${ferr.trim() ? `: ${ferr.trim().split('\n')[0]}` : ''}`, `adb -s ${this.serial} forward tcp:0 localabstract:looktap`);
      h = await this.hello(port);
      if (!h) {
        let perr = '';
        const pushed = this.adb(['push', HELPER_JAR, HELPER_REMOTE], { allowFail: true, timeout: Math.max(DEVICE_TIMEOUT, 30e3), onStderr: (e) => (perr += e) });
        if (!/pushed|1 file/.test(pushed + perr)) return this.noHelper(`copying it to the device failed${perr.trim() ? `: ${perr.trim().split('\n')[0]}` : ''}`, `adb -s ${this.serial} push ${HELPER_JAR} ${HELPER_REMOTE}`);
        const start = `CLASSPATH=${HELPER_REMOTE} nohup app_process / com.looktap.Server ${helperVersion()} >/dev/null 2>&1 &`;
        this.adb(['shell', start], { allowFail: true });
        // By the clock, not a count of tries: each try can wait a round trip, and on a slow link 25 of them took a minute.
        const waited = linkTimeout(5000, this.latency);
        for (const until = Date.now() + waited; !h && Date.now() < until; ) {
          await sleep(200);
          h = await this.hello(port);
        }
        if (!h) return this.noHelper(this.helperFailure(waited), `adb -s ${this.serial} shell '${start}'`);
      }
      writeJson(STATE, { ...state, android: { ...state.android, [this.serial]: port } });
    }
    return (this._helper = h);
  }

  /** Why the helper didn't answer after starting it: crashed (its exception), running but silent, or never ran. */
  helperFailure(waited = 5000) {
    const running = /com\.looktap\.Server/.test(this.adb(['shell', 'ps -A -o ARGS 2>/dev/null | grep com.looktap.Server | grep -v grep'], { allowFail: true }));
    const secs = Math.round(waited / 1000);
    if (running && this.latency > 3000) return `it is running on the device but did not answer through the port forward in ${secs} s: the adb link is slow (${(this.latency / 1000).toFixed(1)} s for a round trip)`;
    if (running) {
      // Name what is in the way: another automation tool on the phone, or else an older helper that stopped answering.
      const rivals = rivalsOn(this.adb(['shell', 'ps -A -o PID,USER,ETIME,ARGS'], { allowFail: true }), this.knownAs);
      return `it is running on the device but did not answer through the port forward in ${secs} s (${rivals || `an older helper may be stuck, or another UiAutomation client holds the connection: looktap release ${this.knownAs} --all clears looktap's, looktap who ${this.knownAs} lists the rest`})`;
    }
    const crash = this.adb(['logcat', '-d', '-t', '200', '-s', 'AndroidRuntime:E'], { allowFail: true })
      .split('\n')
      .filter((l) => /looktap|Exception|Error/.test(l))
      .slice(-3)
      .map((l) => l.replace(/^.*?AndroidRuntime:\s*/, '').trim())
      .join(' · ');
    return crash ? `it crashed on start: ${crash}` : 'it exited right after starting, with no crash in the log';
  }

  /** The helper can't run: say why and what failed, then carry on with adb's uiautomator dump. */
  noHelper(why, command) {
    console.error(`looktap: Android helper did not start: ${why}. Failed command: ${command}. Falling back to uiautomator dump (slower)`);
    return null;
  }

  /** Drop this device's port forwards to the helper (each start makes one). */
  removeForwards() {
    for (const line of this.adb(['forward', '--list'], { allowFail: true }).split('\n')) {
      const [serial, local, remote] = line.trim().split(/\s+/);
      if (serial === this.serial && remote === 'localabstract:looktap') this.adb(['forward', '--remove', local], { allowFail: true });
    }
  }

  /** Run `fn(helper)`; on a helper connection problem fall back to `fallback()`. Helper-reported errors are thrown. */
  async via(fn, fallback) {
    const h = await this.helper();
    if (h) {
      try {
        return await fn(h);
      } catch (e) {
        if (!(e instanceof HelperError)) throw e;
        h.close();
        this._helper = null;
      }
    }
    return fallback();
  }

  emulator() {
    if (this._emu === undefined) {
      const ep = process.env.LOOKTAP_EMULATOR_GRPC !== '0' && findEmulator(this.serial);
      this._emu = ep ? new Emulator(ep) : null;
    }
    return this._emu;
  }

  close() {
    this._helper?.close();
    this._emu?.close();
  }

  /**
   adb against this device. A device that went away fails every command, and with allowFail that would read as an
   empty answer ("not installed", "not running"), so adb's own word for it is turned into an error first.
   */
  adb(args, opts) {
    try {
      // On a slow link (the probe's round trip, this.latency) every call is given longer, so slow still works.
      const timeout = linkTimeout(opts?.timeout ?? DEVICE_TIMEOUT, this.latency);
      return run(ADB, ['-s', this.serial, ...args], { strict: true, ...opts, timeout, onStderr: (err) => (gone(this.serial, err), opts?.onStderr?.(err)) });
    } catch (e) {
      // Out of time: the device (or adb) didn't answer. Never an empty answer that reads as "not installed".
      if (e instanceof TimedOut) throw named(stuckError(this.serial, e), this.serial);
      throw e;
    }
  }

  /**
   The probe every command runs first (cached ~10 s): a stuck link fails here, with what is wrong. A slow one sets
   this.latency, which gives every adb call longer. A phone whose USB link is slow or stalled, but which adb also
   lists over Wi-Fi (looktap wifi), is driven over Wi-Fi for this command.
   */
  health() {
    const usb = this.serial;
    const twin = overWifi(usb) || usb.startsWith('emulator-') ? null : (ids) => wifiTwin(usb, ids, (id) => run(ADB, ['-s', id, 'shell', 'getprop', 'ro.serialno'], { allowFail: true, timeout: 5000 }).trim());
    let p;
    try {
      // Slow: say so, and what else on this computer shares the link (a logcat, scrcpy, another session), if anything.
      p = assertHealthy(usb, { twin, warn: (m) => console.error(`looktap: ${m}${othersUsing(usb)}`) });
    } catch (e) {
      throw e instanceof StuckError ? named(e, usb) : e;
    }
    if (p.via) this.serial = p.via;
    this.latency = p.state === 'slow' ? p.latency : null;
    this.probed = p;
    return p;
  }

  /** What hello tells the helper about the way in: { rtt, usb? } from this command's probe, or nothing without one. */
  link() {
    const p = this.probed;
    if (p?.latency == null) return {};
    return { rtt: p.latency, ...(p.over && { usb: { state: p.over.state, latency: p.over.latency } }) };
  }

  get scale() {
    if (this._scale == null) this._scale = parseDensity(this.adb(['shell', 'wm', 'density'], { allowFail: true }));
    return this._scale;
  }

  /** `fresh`: skip the helper's node cache, which can lag behind an app (see Server.tree). */
  async nodes({ fresh = false } = {}) {
    return this.via(
      async (h) => {
        const r = await h.call('tree', fresh ? { fresh: true } : {});
        this._display = r.display ? this.displayDp(r.display) : null;
        return helperNodes(r.nodes, this.scale);
      },
      () => ((this._display = null), this.dumpNodes()),
    );
  }

  async dumpNodes() {
    for (let i = 0; i < 3; i++) {
      const raw = this.adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'], { allowFail: true, timeout: 10000 });
      const start = raw.indexOf('<?xml');
      if (start >= 0) return parseNodes(raw.slice(start, raw.lastIndexOf('>') + 1), this.scale);
      await sleep(500);
    }
    // A device that isn't there at all fails the same way: say that, not something about Appium.
    if (this.adb(['get-state'], { allowFail: true, timeout: 5000 }).trim() !== 'device')
      throw new UsageError(`device ${this.serial} is not connected (adb devices lists the ones that are)`);
    throw new Error(
      'uiautomator dump failed — if an Appium session ran earlier, free UiAutomation with: adb shell am force-stop io.appium.uiautomator2.server',
    );
  }

  /**
   `doctor -d`: the way to the device, layer by layer: the probe (state and round-trip time), how it's connected (the
   USB path, and the hubs on it), the reverse rules, whether it's locked, and whether `app` is installed. Never hangs:
   a layer that doesn't answer is reported as such, and the ones after it are skipped.
   */
  async diagnose({ app } = {}) {
    const p = (this.probed = probe(this.serial, { fresh: true }));
    const { text } = explain(p.state, this.serial, { latency: p.latency, ms: p.limit });
    const rows = [[p.state === 'ok' ? true : p.state === 'slow' ? null : false, `device: ${p.state}${p.latency != null ? ` (shell round trip ${p.latency} ms)` : ''}`, p.state === 'ok' ? null : text]];
    if (p.state === 'slow') rows.push([null, text]);
    if (!this.serial.startsWith('emulator-')) {
      const hubs = hubsOn(p.usb);
      if (p.usb) rows.push([hubs ? false : true, `USB port ${p.usb}${hubs ? `: through ${hubs} hub${hubs > 1 ? 's' : ''}` : ': straight into the computer'}`, 'plug the phone straight into the computer: hubs (nested or unpowered ones above all) are the usual cause of a stalling adb link']);
      else if (overWifi(this.serial)) rows.push([null, 'connected over Wi-Fi']);
    }
    // A slow or stalled cable: is the same phone on Wi-Fi too, and does it answer there? That fixes it at once.
    if (['slow', 'unresponsive'].includes(p.state) && !overWifi(this.serial) && !this.serial.startsWith('emulator-')) {
      const id = wifiTwin(this.serial, p.listed || [], (i) => run(ADB, ['-s', i, 'shell', 'getprop', 'ro.serialno'], { allowFail: true, timeout: 5000 }).trim());
      const q = id && probe(id, { fresh: true });
      this.wifiProbe = q?.state === 'ok' ? { id, ...q } : null;
      if (q?.state === 'ok') rows.push([true, `the same phone over Wi-Fi (${id}) answers in ${q.latency} ms: looktap commands drive it that way while USB is ${p.state === 'slow' ? 'slow' : 'stalled'}`]);
      else rows.push([false, id ? `the same phone over Wi-Fi (${id}): ${q.state}` : 'not connected over Wi-Fi', `looktap wifi -d ${this.serial} connects it over Wi-Fi as well (the cable can stay in); looktap then drives it over Wi-Fi while USB is slow`]);
    }
    if (!['ok', 'slow'].includes(p.state)) return rows;
    const rules = parseReverse(this.adb(['reverse', '--list'], { allowFail: true }));
    rows.push([null, `adb reverse: ${rules.map((r) => `${r.remote}→${r.local}`).join(', ') || 'none'}`]);
    const locked = await this.locked();
    rows.push([!locked, locked ? 'locked' : 'unlocked', 'unlock it (or pass --wait-unlock 60, so commands wait for that)']);
    if (app) rows.push([this.packages().has(app), `${app} ${this.packages().has(app) ? 'is installed' : 'is not installed'}`, `looktap install <path.apk>`]);
    return rows;
  }

  /** The screen is dimmed or off (a watch's always-on face, or asleep). */
  async dozing() {
    return /mWakefulness=(Dozing|Asleep)/.test(this.adb(['shell', 'dumpsys power | grep -m1 mWakefulness='], { allowFail: true }));
  }

  /** The lock screen is up. */
  async locked() {
    return this.via(
      async (h) => (await h.call('locked')).locked,
      () => parseKeyguard(this.adb(['shell', KEYGUARD], { allowFail: true })),
    );
  }

  /**
   Android acts on the lock screen as if it were the app: typing goes into it (a PIN field counts the attempts),
   a launch opens behind it. So a command that needs the screen stops first. Waking the screen is allowed.
   */
  async assertUnlocked(cmd, args) {
    if (cmd === 'key' && args.every((k) => /^(KEYCODE_)?(WAKEUP|POWER)$/i.test(k))) return;
    // A watch idle for a few seconds dims to its always-on face: nothing to read, and a tap only wakes it. Wake it first.
    if (this.watch && (await this.dozing())) {
      this.adb(['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], { allowFail: true });
      for (let i = 0; i < 10 && (await this.dozing()); i++) await sleep(200);
      await sleep(300);
    }
    if (await this.locked()) throw new LockedError();
  }

  /** The "isn't responding" / "keeps stopping" dialog, if it has focus: { app, why }, else null. */
  async stuck() {
    return parseStuck(this.adb(['shell', 'dumpsys window | grep mCurrentFocus'], { allowFail: true }));
  }

  /** Where the on-screen keyboard starts (y, dp), or null when none is up or there's no helper to ask. */
  async keyboardTop() {
    const h = await this.helper();
    if (!h) return null;
    const kb = (await h.call('windows')).windows.find((w) => w.t === 2);
    return kb ? Math.trunc(kb.b[1] / this.scale) : null;
  }

  async keyboardShown() {
    return this.via(
      async (h) => (await h.call('keyboard')).shown,
      () => this.adb(['shell', 'dumpsys', 'input_method'], { allowFail: true }).includes('mInputShown=true'),
    );
  }

  async key(...codes) {
    return this.via(
      (h) => h.call('key', { keys: codes }),
      () => {
        // Plain keys go in one keyevent call; a CTRL+ shortcut needs `input keycombination` (Android 13+).
        let plain = [];
        const flush = () => plain.length && (this.adb(['shell', 'input', 'keyevent', ...plain]), (plain = []));
        for (const c of codes) {
          if (!c.startsWith('CTRL+')) {
            plain.push(c);
            continue;
          }
          flush();
          const out = this.adb(['shell', 'input', 'keycombination', 'KEYCODE_CTRL_LEFT', c.slice(5)], { allowFail: true });
          if (/error|unknown/i.test(out)) throw new UsageError(`${c} needs Android 13+ without the helper (LOOKTAP_ANDROID_HELPER=0 turns it off)`);
        }
        flush();
      },
    );
  }

  // ── commands ────────────────────────────────────────────────────────────

  async setup() {
    // Metro on the host is not the emulator's localhost.
    this.adb(['reverse', 'tcp:8081', 'tcp:8081'], { allowFail: true });
    const h = await this.helper();
    const grpc = this.emulator() ? ' · emulator gRPC frames' : '';
    console.log(`adb ${this.serial} ready · scale ${this.scale} (dp = px ÷ ${this.scale}) · reverse tcp:8081 · helper ${h ? 'on' : 'off (uiautomator dump)'}${grpc}`);
  }

  async teardown() {
    this.adb(['reverse', '--remove-all'], { allowFail: true });
    // Stop the helper: it holds the device's only UiAutomation connection (Appium / uiautomator need it).
    const state = readJson(STATE, {});
    const port = state.android?.[this.serial];
    const h = port ? await this.hello(port) : null;
    if (h) await h.call('stop').catch(() => {});
    this.adb(['shell', 'pkill', '-f', 'com.looktap.Server'], { allowFail: true });
    this.removeForwards();
    if (state.android) delete state.android[this.serial];
    writeJson(STATE, state);
    console.log('removed adb reverse rules · helper stopped');
  }

  /** The helper's display ({ w, h } px, turned with the screen) → { w, h } dp and its rotation. */
  displayDp({ w, h, rotation }) {
    return { w: Math.trunc(w / this.scale), h: Math.trunc(h / this.scale), rotation };
  }

  /**
   The display as the user sees it: { w, h } in dp, and its rotation in quarter turns counter-clockwise.
   From the helper, else `wm size` (an override wins; it reports the unturned size) and dumpsys.
   The active window's root needn't fill the display.
   */
  async display() {
    const d = await this.via(async (h) => (await h.call('display')).display, () => null);
    if (d) return this.displayDp(d);
    const size = this.adb(['shell', 'wm', 'size'], { allowFail: true });
    const m = /Override size: (\d+)x(\d+)/.exec(size) || /Physical size: (\d+)x(\d+)/.exec(size);
    if (!m) return null;
    const rotation = parseRotation(this.adb(['shell', 'dumpsys', 'window', 'displays'], { allowFail: true }));
    const [w, h] = rotation % 2 ? [m[2], m[1]] : [m[1], m[2]];
    return this.displayDp({ w: Number(w), h: Number(h), rotation });
  }

  /** The screen for the platform-neutral layer (lib/screen.js): { screen: {w, h}, elements } in dp. */
  async snapshot({ fresh = false } = {}) {
    const nodes = await this.nodes({ fresh });
    const root = nodes[0];
    const d = this._display || (await this.display());
    const screen = d ? { w: d.w, h: d.h } : root ? { w: root.x2 - root.x1, h: root.y2 - root.y1 } : { w: 0, h: 0 };
    return { screen, elements: nodes.map(element) };
  }

  // ── touches ───────────────────────────────────────────────────────────

  /** `{ show: true }` on a gesture sent to the helper while `touches` is on for this device, else nothing. */
  get show() {
    this._show ??= touchesOn(this.serial) ? { show: true } : {};
    return this._show;
  }

  /** A gesture's reply: when the helper couldn't draw the pointer for it, say so once. The touch itself went. */
  pointed(reply) {
    if (reply?.pointer && !this._pointerWarned) {
      this._pointerWarned = true;
      console.error(`looktap: warning: touches is on, but the pointer couldn't be drawn: ${reply.pointer}`);
    }
    return reply;
  }

  /**
   `touches [on|off]`: draw a pointer where looktap's touches land. The helper draws it (Server.Pointer) on a display
   layer of its own, so every app shows it and nothing is installed. Switching it on draws one in the middle of the
   screen, touching nothing: it's seen to work (or said why not) before any gesture counts on it.
   */
  async showTouches(want) {
    // Its hello brings the runner app's switch over, if someone moved it on the phone (then `want` decides).
    const h = await this.helper();
    if (want === 'on') {
      if (!h) throw new UsageError("touches needs the Android helper, which didn't start on this device (see the error above); adb's own input can't be drawn");
      try {
        await h.call('pointer');
      } catch (e) {
        if (e instanceof HelperError) throw e;
        throw new UsageError(`this device can't show touches: ${e.message}`);
      }
    }
    if (want) {
      setTouches(this.serial, want === 'on');
      this._show = undefined;
      // The looktap runner app's switch follows.
      await h?.call('touches', { on: want === 'on' }).catch(() => {});
    }
    return { on: touchesOn(this.serial), notes: want === 'on' ? ["every app shows them, and so do shot and record; a person's own finger isn't drawn (Developer options → Show taps does that)"] : [] };
  }

  /**
   One finger, a phase at a time (down, move, up, cancel), at a share of the screen (0…1 each way): `looktap live`
   moving the finger as the mouse moves. The helper only: adb's own input sends whole gestures.
   */
  async liveTouch(phase, nx, ny) {
    const h = await this.helper();
    if (!h) throw new UsageError("driving the device from the page needs the Android helper, which didn't start on this device");
    try {
      // noGlow: a person at the page. The pointer shows where they touched; the glow is what says an agent is driving.
      return this.pointed(await h.call('touch', { phase, nx, ny, ...this.show, noGlow: true }));
    } catch (e) {
      // The connection went (a helper replaced by a newer one): the next touch opens another.
      if (e instanceof HelperError) (h.close(), (this._helper = undefined));
      throw e;
    }
  }

  async tapxy(x, y) {
    const [px, py] = [x, y].map((v) => Math.trunc(v * this.scale));
    return this.via(
      async (h) => this.pointed(await h.call('tap', { x: px, y: py, ...this.show })),
      () => this.adb(['shell', 'input', 'tap', String(px), String(py)]),
    );
  }

  async longpress(x, y, ms) {
    const [px, py] = [x, y].map((v) => Math.trunc(v * this.scale));
    return this.via(
      async (h) => this.pointed(await h.call('tap', { x: px, y: py, hold: ms, ...this.show }, { timeout: ms + 10000 })),
      () => this.adb(['shell', 'input', 'swipe', String(px), String(py), String(px), String(py), String(ms)]), // a swipe that stays put
    );
  }

  /** Two fingers either side of (x, y) dp, from r0 to r1 dp from the centre: r1 > r0 zooms in. Needs the helper. */
  async pinch(x, y, r0, r1, ms = 400) {
    const s = this.scale;
    return this.via(
      async (h) => this.pointed(await h.call('pinch', { x: Math.trunc(x * s), y: Math.trunc(y * s), r0: Math.trunc(r0 * s), r1: Math.trunc(r1 * s), ms, ...this.show })),
      () => {
        throw new UsageError('zoom needs the Android helper (adb input has no multi-touch)');
      },
    );
  }

  async type(text) {
    return this.via(
      (h) => h.call('text', { s: text }),
      () => this.adb(['shell', 'input', 'text', escapeInput(text)]),
    );
  }

  /** Put `text` on the clipboard and paste it into the focused field (its paste action, else the paste key). */
  async paste(text) {
    await this.via(
      (h) => h.call('paste', { s: text }),
      () => {
        throw new UsageError('paste needs the Android helper (adb has no way to set the clipboard)');
      },
    );
  }

  async fill(label, text, opts) {
    // One screen dump per attempt: the field itself, or the first field at/below its label
    // (an EditText's own label is its current text, so the label node is usually separate).
    const hit = await waitFor(async () => {
      const ns = await this.nodes();
      const edits = ns.filter((n) => n.cls.includes('EditText') || n.editable);
      const own = edits.find((n) => n.label === label || n.hint === label);
      if (own) return own;
      const lab = pickMatch(ns.filter((n) => n.x2 > n.x1), label, opts);
      return edits.filter((n) => n.y1 >= lab.y1 - 5).sort((a, b) => a.y1 - b.y1)[0] || lab;
    }, this.wait);
    await this.fillAt(...center(hit), text);
  }

  /** Focus the field at (x, y) dp, clear it, type `text`, then Enter. */
  async fillAt(x, y, text) {
    await this.tapxy(x, y);
    // The helper empties the field once it has focus; otherwise give focus a moment and backspace it clear.
    const cleared = await this.via(async (h) => (await h.call('clear', { wait: 1500, tapped: true })).cleared, () => false);
    if (!cleared) {
      await sleep(300);
      await this.key('KEYCODE_MOVE_END', ...Array(60).fill('KEYCODE_DEL'));
    }
    if (text) await this.typeChecked(text);
    // RN TextInput only blurs (and shows validation) on Enter or focus change. No Back to hide the
    // keyboard afterwards: if Enter submits and the keyboard closes first, Back leaves the screen
    // (it closed a sign-in tab once). `hidekb` hides it explicitly.
    await this.key('KEYCODE_ENTER');
  }

  /**
   Type into the focused field and read it back. A React Native field that was just emptied can still be echoing
   that change back from JS, and wipe the first keys typed ("pizza" → "izza"); fast key presses into a field that
   reformats as it goes can lose some too. So: wait for the field to hold still first, and if it then doesn't hold
   the text, empty it and type again one key at a time. A field that formats its input (adds spaces, currency, a
   capital) still holds every typed character in order, so that passes; a lost character never does.
   */
  async typeChecked(text) {
    // Just emptied: let the app's echo of that land before the first key.
    await this.fieldText({ settle: 150 });
    await this.type(text);
    let got = await this.fieldText();
    // Text changes reach the node cache as they happen, but a miss is checked against the app itself.
    if (got != null && !holdsTyped(got, text)) got = await this.fieldText({ fresh: true });
    if (got == null || holdsTyped(got, text)) return;
    await this.via(async (h) => h.call('clear', { wait: 500 }), () => this.key('KEYCODE_MOVE_END', ...Array(60).fill('KEYCODE_DEL')));
    await this.fieldText({ settle: 250 });
    for (const ch of text) {
      await this.type(ch);
      await sleep(40);
    }
    got = await this.fieldText();
    if (got != null && !holdsTyped(got, text)) got = await this.fieldText({ fresh: true });
    if (got != null && !holdsTyped(got, text)) throw new Error(`fill: typed ${JSON.stringify(text)}, but the field holds ${JSON.stringify(got)}`);
  }

  /**
   The focused field's text once two reads ~100 ms apart agree (up to 1.5 s), and at least `settle` ms from now:
   '' while it shows its hint, null when no readable field has focus (none, a password field, or no way to tell).
   The helper reads the focused field itself, which the keyboard may be hiding; without it, the visible tree.
   */
  async fieldText({ fresh = false, settle = 0 } = {}) {
    const from = Date.now();
    const read = async () => {
      const h = await this.helper();
      if (h) {
        try {
          const r = await h.call('field');
          return r.field && !r.password ? r.text : null;
        } catch (e) {
          if (!(e instanceof HelperError)) throw e;
        }
      }
      const f = (await this.nodes({ fresh })).find((n) => n.focused && n.editable);
      return f && !f.password && f.text !== undefined ? f.text : f && !f.password && f.hint && f.label === f.hint ? '' : null;
    };
    let last = await read();
    for (const until = Date.now() + 1500; Date.now() < until; ) {
      await sleep(100);
      const now = await read();
      if (now === last && Date.now() - from >= settle) return now;
      last = now;
    }
    return last;
  }

  /**
   Hide the keyboard and take focus from the field, as tapping outside it does on iOS: a form that validates on
   blur (React Native's onBlur) shows its errors. Back hides the keyboard but leaves the field focused, so focus is
   cleared first, and Back only hides a keyboard still up after that.
   */
  async hidekb() {
    const blurred = await this.via(async (h) => (await h.call('blur')).blurred, () => false);
    if (!blurred && !(await this.keyboardShown())) return console.log('no keyboard');
    // React Native's field hides the keyboard itself when it loses focus.
    for (let i = 0; blurred && i < 6 && (await this.keyboardShown()); i++) await sleep(100);
    if (await this.keyboardShown()) {
      await this.key('KEYCODE_BACK');
      for (let i = 0; i < 6 && (await this.keyboardShown()); i++) await sleep(100);
      if (await this.keyboardShown()) throw new UsageError('keyboard is still up after Back');
    }
    console.log(blurred ? 'keyboard hidden · the field lost focus' : 'keyboard hidden');
  }

  /** `hold` (ms): stay still before lifting, so the list doesn't fling. True: the screen is still once it returns. */
  async swipe(x1, y1, x2, y2, ms = 300, { hold = 0 } = {}) {
    const [a, b, c, d] = [x1, y1, x2, y2].map((v) => Math.trunc(v * this.scale));
    return this.via(
      async (h) => (this.pointed(await h.call('swipe', { x1: a, y1: b, x2: c, y2: d, ms, ...(hold && { hold }), ...this.show })), hold > 0),
      () => (this.adb(['shell', 'input', 'swipe', ...[a, b, c, d].map(String), String(ms)]), false), // input swipe can't hold
    );
  }

  async back() {
    await this.key('KEYCODE_BACK');
  }

  /** Named keys (return, escape, delete, tab, space, selectall, paste, back, home) or any KEYCODE_* name. */
  async keys(names) {
    await this.key(...names.map(keycode)).catch((e) => {
      const bad = /unknown key: (\S+)/.exec(e.message);
      throw bad ? new UsageError(`unknown key: ${bad[1]} (try return, escape, delete, tab, space, selectall, paste, back, home)`) : e;
    });
  }

  /**
   * Emulators: ask the emulator host for the frame (gRPC, else the console), which ignores FLAG_SECURE.
   * Physical devices, or --plain: the helper's UiAutomation screenshot, else screencap.
   */
  /** `scale` < 1 shrinks the image (fewer image tokens when an agent looks at it). */
  async shot(name, { plain = false, scale = 1 } = {}) {
    const p = shotPath(this.out, name);
    const emu = !plain && this.emulator();
    if (emu) {
      const img = await emu.screenshot().catch(() => null);
      if (img) {
        // The emulator sends the panel unturned: turn it as the guest has turned its display.
        const r = rotateRgb(img.width, img.height, img.pixels, 3, (await this.display())?.rotation || 0);
        const s = scaleRgb(r.width, r.height, r.pixels, 3, scale);
        writeFileSync(p, encodePng(s.width, s.height, s.pixels, 3));
        return console.log(p);
      }
    }
    if (!plain && this.serial.startsWith('emulator-')) {
      const dir = mkdtempSync(join(tmpdir(), 'looktap-'));
      this.adb(['emu', 'screenrecord', 'screenshot', dir]);
      let f;
      for (let i = 0; i < 30 && !f; i++) {
        await sleep(200);
        f = readdirSync(dir).find((x) => x.endsWith('.png'));
      }
      if (!f) throw new Error('emulator screenshot timed out');
      await sleep(200); // let the emulator finish writing
      renameSync(join(dir, f), p);
      rmSync(dir, { recursive: true, force: true });
      resizePng(p, scale);
    } else {
      await this.via(
        async (h) => writeFileSync(p, (await h.call('shot', { scale })).body),
        () => (this.frame(p), resizePng(p, scale)),
      );
    }
    console.log(p);
  }

  /** The screen as PNG bytes, without saving it (`wait --settle` compares them). */
  async picture(scale = 1) {
    return this.via(
      async (h) => (await h.call('shot', { scale })).body,
      () => this.adb(['exec-out', 'screencap', '-p'], { binary: true, allowFail: true }),
    );
  }

  /** Fallback frame grab for bursts (screencap — black on FLAG_SECURE screens). */
  frame(path) {
    const buf = this.adb(['exec-out', 'screencap', '-p'], { binary: true, allowFail: true });
    if (buf.length) writeFileSync(path, buf);
  }

  /**
   * Frames whenever the screen changes, for `seconds`: the emulator's frame stream, else the helper's
   * capture loop. Identical frames are dropped. Returns { frames, distinct }, or null when neither is available.
   */
  async burst(dir, seconds) {
    const ms = seconds * 1000;
    let frames = 0, distinct = 0;
    const seen = new Set();
    const keep = (png, rawKey) => {
      frames++;
      const h = createHash('md5').update(rawKey).digest('hex');
      if (seen.has(h)) return;
      seen.add(h);
      writeFileSync(shotPath(dir, `b_${String(++distinct).padStart(4, '0')}`), png());
    };
    const emu = this.emulator();
    if (emu) {
      const turns = (await this.display())?.rotation || 0;
      const upright = (img) => {
        const r = rotateRgb(img.width, img.height, img.pixels, 3, turns);
        return encodePng(r.width, r.height, r.pixels, 3);
      };
      try {
        await emu.stream(ms, (img) => keep(() => upright(img), img.pixels));
        return { frames, distinct };
      } catch {}
    }
    return this.via(
      async (h) => {
        const r = await h.call('burst', { seconds }, { onFrame: (_, body) => keep(() => body, body), timeout: ms + 10000 });
        return { frames: r.frames, distinct };
      },
      () => null,
    );
  }

  /** The Home key: to the launcher, the app left running. */
  async home() {
    await this.key('KEYCODE_HOME');
  }

  /** The launcher's package: the app that is the home screen. */
  async homeScreen() {
    const out = this.adb(['shell', 'cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME'], { allowFail: true });
    return out.trim().split('\n').pop()?.split('/')[0] || null;
  }

  async open(link) {
    this.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', link, ...(this.app ? [this.app] : [])]);
  }

  /** `resume`: bring the app forward as it was (or start it, if it isn't running), without stopping it first. */
  async launch(app, { resume = false } = {}) {
    if (!resume) this.adb(['shell', 'am', 'force-stop', app], { allowFail: true });
    // `monkey` exits non-zero on some images even when it launched, so resolve the launcher activity instead.
    const resolved = this.adb(['shell', 'cmd', 'package', 'resolve-activity', '--brief', '-c', 'android.intent.category.LAUNCHER', app], {
      allowFail: true,
    });
    const component = resolved.trim().split('\n').pop()?.trim();
    if (!component?.includes('/')) {
      // Not resolved is not "not installed": ask the package manager, then start it the way the launcher would.
      this.uidOf(app);
      const startedAt = Date.now();
      const out = this.adb(['shell', 'monkey', '-p', app, '-c', 'android.intent.category.LAUNCHER', '1'], { allowFail: true });
      if (/No activities found|monkey aborted/i.test(out)) throw new UsageError(`${app} is installed but has no launcher activity (it can't be started from the home screen): open one of its screens with looktap open <deep link>`);
      return { startedAt, totalTime: null, via: 'monkey' };
    }
    // A fresh task: force-stop leaves another package's screens in the app's task (Settings' search is one), and
    // a plain start would bring them back on top.
    // -W waits for the first frame and reports how long the system took (TotalTime, ms).
    const startedAt = Date.now();
    // Resumed: the launcher's own intent, which brings the app's task forward with its screens as they were.
    if (resume) return void this.adb(['shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-n', component]);
    const out = this.adb(['shell', 'am', 'start', '-W', '-f', '0x10008000', '-n', component]); // FLAG_ACTIVITY_NEW_TASK | CLEAR_TASK
    return { startedAt, totalTime: Number(/TotalTime:\s*(\d+)/.exec(out)?.[1]) || null };
  }

  /** CPU over `ms` (from /proc ticks, 100 a second), memory (PSS, RSS, Java and native heap) and threads. */
  async perf(app, ms = 500, known = 0) {
    // `known`: the pid from an earlier reading (perf --for), so each reading skips the lookups.
    if (!known) this.uidOf(app); // a clear error when it isn't installed
    const pid = known || (await this.pidOf(app));
    if (!pid) throw new UsageError(`${app} isn't running — start it: looktap launch ${app}`);
    // dumpsys meminfo makes the app itself work (it asks the process for its heap), so it stays outside the CPU
    // window; the window is shortened by its last duration instead, keeping perf --for near a reading a second.
    // The window is timed by the device's own clock (/proc/uptime), not by adb's round trips.
    const window = Math.max(300, ms - (this.meminfoMs || 0));
    const out = this.adb(['shell', `cat /proc/uptime /proc/${pid}/stat; sleep ${(window / 1000).toFixed(2)}; cat /proc/uptime /proc/${pid}/stat; grep Threads /proc/${pid}/status`], { allowFail: true });
    const stats = out.split('\n').filter((l) => l.startsWith(`${pid} (`));
    const [u0, u1] = uptimes(out);
    if (stats.length < 2 || !(u1 > u0)) throw new Error(`${app} stopped while being measured — see: looktap crashes ${app}`);
    const m0 = Date.now();
    const { pss, rss, java, native } = parseMeminfo(this.adb(['shell', 'dumpsys', 'meminfo', String(pid)], { allowFail: true }));
    this.meminfoMs = Date.now() - m0;
    return {
      pid, ms: Math.round((u1 - u0) * 1000),
      cpu: ((procTicks(stats[1]) - procTicks(stats[0])) / 100 / (u1 - u0)) * 100,
      memory: [['pss', pss], ['rss', rss], ['java heap', java], ['native heap', native]],
      threads: Number(/Threads:\s*(\d+)/.exec(out)?.[1]) || null,
    };
  }

  /** Frame stats since the last call (gfxinfo's reset prints them, then starts over). */
  async frames(app) {
    this.uidOf(app);
    if (!(await this.pidOf(app))) throw new UsageError(`${app} isn't running — start it: looktap launch ${app}`);
    return parseGfxinfo(this.adb(['shell', 'dumpsys', 'gfxinfo', app, 'reset'], { allowFail: true }));
  }

  /** Force-stop the app. Returns the pid it had, or 0 when it wasn't running. */
  async stop(app) {
    this.uidOf(app); // a clear error when it isn't installed
    const pid = await this.pidOf(app);
    if (pid) this.adb(['shell', 'am', 'force-stop', app]);
    return pid;
  }

  /** Install an .apk, replacing an installed copy and keeping its data. `grant`: all runtime permissions. */
  async install(path, { grant = false } = {}) {
    if (!/\.apk$/i.test(path)) throw new UsageError(`${path} is not an .apk`);
    const before = this.packages();
    let err = '';
    const t = Date.now();
    const out = this.adb(['install', '-r', ...(grant ? ['-g'] : []), path], { timeout: 180000, allowFail: true, onStderr: (e) => (err += e) });
    if (!/Success/.test(out)) throw new UsageError(`install failed: ${installFailure(`${out}\n${err}`)}`);
    const ms = Date.now() - t;
    // New, or reinstalled: each install gets a fresh /data/app/~~… folder, so its path changes.
    const changed = [...this.packages()].filter(([pkg, apk]) => before.get(pkg) !== apk);
    const id = changed.length === 1 ? changed[0][0] : null;
    const version = id ? /versionCode=(\d+)/.exec(this.adb(['shell', 'dumpsys', 'package', id, '| grep -m1 versionCode='], { allowFail: true }))?.[1] : null;
    return { id, version: version || null, ms };
  }

  /** Installed packages → their APK path. */
  packages() {
    const out = this.adb(['shell', 'pm', 'list', 'packages', '-f'], { allowFail: true });
    return new Map([...out.matchAll(/^package:(.+)=([\w.]+)\s*$/gm)].map((m) => [m[2], m[1]]));
  }

  /**
   Where the app lives on the device: [what, path, note] for its APKs and its data folder. The data folder can be
   read only through run-as, which works for debuggable builds.
   */
  async paths(app) {
    const apks = [...this.adb(['shell', 'pm', 'path', app], { allowFail: true }).matchAll(/^package:(.+?)\s*$/gm)].map((m) => m[1]);
    if (!apks.length) throw new UsageError(`${app} is not installed on ${this.serial}`);
    const readable = /^ok$/m.test(this.adb(['shell', 'run-as', app, 'echo', 'ok'], { allowFail: true }));
    const note = readable ? `adb -s ${this.serial} shell run-as ${app} ls` : 'readable only on a debuggable build, through run-as';
    return [...apks.map((p) => ['apk', p]), ['data', `/data/user/0/${app}`, note]];
  }

  /** Installed apps: { id, version, system }. `all`: the system's own packages too. */
  async apps({ all = false } = {}) {
    const out = this.adb(['shell', 'pm', 'list', 'packages', '--show-versioncode', ...(all ? [] : ['-3'])], { timeout: 30000 });
    const user = all ? new Set(androidApps(this.adb(['shell', 'pm', 'list', 'packages', '-3'], { timeout: 30000 })).map((a) => a.id)) : null;
    return androidApps(out).map((a) => ({ ...a, system: user ? !user.has(a.id) : false }));
  }

  async uninstall(app) {
    const out = this.adb(['uninstall', app], { allowFail: true });
    if (!/Success/.test(out)) throw new UsageError(`${app} is not installed on ${this.serial}`);
  }

  /** The app as if freshly installed: data, caches and runtime permissions cleared (pm clear). */
  async reset(app) {
    const out = this.adb(['shell', 'pm', 'clear', app], { allowFail: true });
    if (!/Success/.test(out)) throw new UsageError(`${app} is not installed on ${this.serial}`);
  }

  /** Runtime permissions the app asks for: { name: granted }. */
  runtimePermissions(app) {
    const out = this.adb(['shell', 'dumpsys', 'package', app], { allowFail: true });
    const section = /runtime permissions:\n((?:\s+android\.permission\.\S+: granted=\w+.*\n)+)/.exec(out)?.[1] || '';
    return Object.fromEntries([...section.matchAll(/android\.permission\.(\w+): granted=(\w+)/g)].map((m) => [m[1], m[2] === 'true']));
  }

  /**
   grant | revoke | reset, for the runtime permissions behind `name` that the app asks for. Reset revokes
   and clears the "user set / don't ask again" flags, so the app prompts again.
   */
  async permission(action, name, app) {
    this.uidOf(app); // a clear error when it isn't installed
    // Just after an install, Android lists the runtime permissions empty for a moment: look again.
    let asked = this.runtimePermissions(app);
    for (let i = 0; i < 8 && !Object.keys(asked).length; i++) {
      await sleep(250);
      asked = this.runtimePermissions(app);
    }
    const wanted = androidPermissions(name);
    const perms = wanted === 'all' ? Object.keys(asked) : wanted.filter((p) => p in asked);
    if (!perms.length)
      throw new UsageError(`${app} doesn't ask for ${wanted === 'all' ? 'any runtime permission' : wanted.join(' / ')} (it asks for: ${Object.keys(asked).join(', ') || 'none'})`);
    for (const p of perms) {
      const full = `android.permission.${p}`;
      if (action === 'grant') this.adb(['shell', 'pm', 'grant', app, full]);
      else {
        this.adb(['shell', 'pm', 'revoke', app, full]);
        if (action === 'reset') this.adb(['shell', 'pm', 'clear-permission-flags', app, full, 'user-set', 'user-fixed']);
      }
    }
    return perms;
  }

  /**
   A simulated fix. An emulator: its console's GPS (`geo fix`), unless a route left looktap's test providers up (they'd
   mask it). A phone: the shell's test providers (Android 12+), nothing installed.
   */
  async location(lat, lon) {
    if (!this.emulated || readJson(MOCKS, {})[this.serial]) return this.mockLocation(lat, lon);
    const out = this.adb(['emu', 'geo', 'fix', String(lon), String(lat)], { allowFail: true }); // the console takes longitude first
    if (/KO/.test(out)) throw new Error(`the emulator refused the location (${out.replace(/^KO:?\s*/, '').trim().split('\n')[0]})`);
  }

  /** The real GPS again: looktap's test providers removed, the shell's mock-location permission put back. */
  async clearLocation() {
    const removed = await this.clearMock();
    if (this.emulated)
      return { note: `${removed.length ? 'test providers removed · ' : ''}the emulator keeps its last geo fix (its GPS is the console's): set another with looktap location` };
    return { note: removed.length ? `test providers removed (${removed.join(', ')}): the device's own GPS again` : 'no simulated location to clear: the device uses its own GPS' };
  }

  /**
   Turn the screen `turns` quarter turns counter-clockwise from portrait (0–3), locking auto-rotate; without
   `turns`, just report. Resolves to the display as it then is — an app that fixes its orientation keeps it.
   */
  async rotate(turns) {
    if (turns != null) {
      this.adb(['shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0']);
      this.adb(['shell', 'settings', 'put', 'system', 'user_rotation', String(turns)]);
      const until = Date.now() + 2000;
      while ((await this.display())?.rotation !== turns && Date.now() < until) await sleep(100);
      await sleep(400); // the turn animates after the rotation changes
    }
    const d = await this.display();
    if (!d) throw new Error('could not read the display size');
    return { turns: d.rotation, w: d.w, h: d.h };
  }

  /** Start screenrecord on the device, in the background. Screens with FLAG_SECURE record black. */
  async recordStart() {
    if (this.adb(['shell', 'pidof', 'screenrecord'], { allowFail: true }).trim()) throw new UsageError('a screen recording is already running on this device');
    this.adb(['shell', `rm -f ${RECORDING}; nohup screenrecord --time-limit ${RECORD_LIMIT_S} ${RECORDING} >/dev/null 2>&1 &`]);
    // Started means writing: the process is up at once, but stopped before it has written (~250 ms on a slow
    // phone, longer while the phone is busy) it leaves no video at all. Wait for the file, in one round trip.
    const started = this.adb(['shell', `i=0; while [ ! -s ${RECORDING} ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; [ -s ${RECORDING} ] && echo writing`], { allowFail: true });
    if (started.includes('writing')) return {};
    this.adb(['shell', 'pkill', '-INT', 'screenrecord'], { allowFail: true });
    throw new Error('screenrecord started but wrote nothing within 5 s');
  }

  /** Stop screenrecord (SIGINT finishes the file) and copy the video to `path`. */
  async recordStop({ path }) {
    this.adb(['shell', 'pkill', '-INT', 'screenrecord'], { allowFail: true });
    for (let i = 0; i < 100 && this.adb(['shell', 'pidof', 'screenrecord'], { allowFail: true }).trim(); i++) await sleep(100);
    rmSync(path, { force: true });
    this.adb(['pull', RECORDING, path], { allowFail: true, timeout: 120000 });
    this.adb(['shell', 'rm', '-f', RECORDING], { allowFail: true });
    if (!existsSync(path) || !statSync(path).size) throw new Error('could not copy the recording off the device (screenrecord wrote nothing?)');
  }

  /** Airplane mode on (`offline`) or off (`online`); without `mode`, the current state. */
  async network(mode) {
    // Routable or not: the radios take a few seconds to go down, and Wi-Fi longer to come back.
    const routed = () => /\bdev\b/.test(this.adb(['shell', 'ip', 'route', 'get', '8.8.8.8'], { allowFail: true }));
    if (mode) {
      this.adb(['shell', 'cmd', 'connectivity', 'airplane-mode', mode === 'offline' ? 'enable' : 'disable']);
      for (let i = 0; i < 40 && routed() !== (mode === 'online'); i++) await sleep(250);
    }
    const airplane = /enabled/.test(this.adb(['shell', 'cmd', 'connectivity', 'airplane-mode']));
    if (airplane) return routed() ? 'airplane mode, but still connected (Wi-Fi left on in airplane mode?)' : 'offline (airplane mode)';
    return routed() ? 'online' : 'online, but not connected yet';
  }

  /** Light or dark (night) mode; without `mode`, the current one. */
  async appearance(mode) {
    if (mode) this.adb(['shell', 'cmd', 'uimode', 'night', mode === 'dark' ? 'yes' : 'no']);
    return / yes/.test(this.adb(['shell', 'cmd', 'uimode', 'night'])) ? 'dark' : 'light';
  }

  /** Font scale for a text-size category; without `size`, the current category (and scale). */
  async textSize(size) {
    if (size) this.adb(['shell', 'settings', 'put', 'system', 'font_scale', String(TEXT_SIZES[size])]);
    const scale = Number(this.adb(['shell', 'settings', 'get', 'system', 'font_scale']).trim()) || 1;
    return `${sizeForScale(scale)} (font scale ${scale})`;
  }

  /** What the notification shade holds, newest first. */
  async notifications() {
    return parseAndroidNotifications(this.adb(['shell', 'dumpsys', 'notification', '--noredact']));
  }

  async push() {
    unsupported(this.kind, 'push');
  }

  /** System UI demo mode: 9:41, full battery, full Wi-Fi, no notification icons — or back to live. */
  async statusBar(clean) {
    const demo = (...extra) => this.adb(['shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', ...extra], { allowFail: true });
    if (!clean) {
      demo('-e', 'command', 'exit');
      return this.adb(['shell', 'settings', 'put', 'global', 'sysui_tuner_demo_on', '0']);
    }
    // Android 13+ shows demo values only while demo mode is switched on, not just allowed.
    this.adb(['shell', 'settings', 'put', 'global', 'sysui_demo_allowed', '1']);
    this.adb(['shell', 'settings', 'put', 'global', 'sysui_tuner_demo_on', '1']);
    demo('-e', 'command', 'enter');
    demo('-e', 'command', 'clock', '-e', 'hhmm', '0941');
    demo('-e', 'command', 'battery', '-e', 'level', '100', '-e', 'plugged', 'false');
    demo('-e', 'command', 'network', '-e', 'wifi', 'show', '-e', 'level', '4', '-e', 'fully', 'true');
    demo('-e', 'command', 'network', '-e', 'mobile', 'hide');
    demo('-e', 'command', 'notifications', '-e', 'visible', 'false');
  }

  // ── recording (codegen) ─────────────────────────────────────────────────

  /** Every window's nodes (status and navigation bars, keyboard, dialogs), in dp. Needs the helper. */
  async allNodes() {
    const h = await this.helper();
    if (!h) throw new UsageError('this needs the Android helper (unset LOOKTAP_ANDROID_HELPER=0)');
    return helperNodes((await h.call('tree', { all: true })).nodes, this.scale);
  }

  /** On-screen windows, top first: { type: app|keyboard|system|…, active, x1, y1, x2, y2 } in dp, and the display. */
  async windows() {
    const h = await this.helper();
    if (!h) throw new UsageError('this needs the Android helper (unset LOOKTAP_ANDROID_HELPER=0)');
    const r = await h.call('windows');
    const windows = r.windows.map((w) => {
      const [x1, y1, x2, y2] = w.b.map((v) => Math.trunc(v / this.scale));
      return { type: WINDOW_TYPES[w.t] || String(w.t), active: Boolean(w.a), x1, y1, x2, y2 };
    });
    return { windows, display: r.display };
  }

  /** The touchscreen's input device and its raw ranges, from `getevent -pl`; null if none can be read. */
  touchscreen() {
    return (this._touchscreen ??= parseTouchscreen(this.adb(['shell', 'getevent', '-pl'], { allowFail: true })));
  }

  /** Gesture navigation (swipes for Back and Home) rather than buttons. */
  gestureNav() {
    return this.adb(['shell', 'settings', 'get', 'secure', 'navigation_mode'], { allowFail: true }).trim() === '2';
  }

  /** Stream the touchscreen's raw events: `onLine` gets each `getevent -lt` line. Returns the child process. */
  touches(onLine) {
    const dev = this.touchscreen();
    if (!dev) throw new UsageError(`can't read the touchscreen of ${this.serial} (adb shell getevent -pl lists none)`);
    // -tt: a terminal on the device, so getevent writes each event as it happens instead of in buffered blocks.
    const child = spawn(ADB, ['-s', this.serial, 'shell', '-tt', 'getevent', '-lt', dev.path], { stdio: ['ignore', 'pipe', 'ignore'] });
    let rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop();
      for (const l of lines) onLine(l);
    });
    return child;
  }

  /** The app in front as cheaply as possible: the active window's package, from the helper. Null without it. */
  async frontApp() {
    return this.via(
      async (h) => {
        const { package: pkg, pid } = await h.call('front');
        // The pid is part of the identity: a crashed app is often restarted at once, under a new pid.
        return pkg ? { key: `${pkg}:${pid}`, id: pkg, pid } : null;
      },
      () => null,
    );
  }

  /** Whether that process still runs. Windows with no app process of their own (system dialogs) count as alive. */
  async alive(f) {
    if (!f.pid) return true;
    return this.adb(['shell', 'pidof', f.id], { allowFail: true }).trim().split(/\s+/).map(Number).includes(f.pid);
  }

  appId(f) {
    return f.id;
  }

  /** The app in front: the top resumed activity's package. */
  async foreground() {
    const out = this.adb(['shell', 'dumpsys', 'activity', 'activities'], { allowFail: true });
    const id = /topResumedActivity=ActivityRecord\{\S+ \S+ ([\w.]+)\//.exec(out)?.[1];
    return id ? { id, pid: await this.pidOf(id) } : null;
  }

  async pidOf(app) {
    return Number(this.adb(['shell', 'pidof', app], { allowFail: true }).trim().split(/\s+/)[0]) || 0;
  }

  /** The app's uid: it survives restarts, unlike its pid, so one filter covers a crash and relaunch. */
  uidOf(app) {
    const out = this.adb(['shell', 'cmd', 'package', 'list', 'packages', '-U', app], { allowFail: true });
    const uid = new RegExp(`^package:${app.replace(/\./g, '\\.')} uid:(\\d+)`, 'm').exec(out)?.[1];
    if (!uid) throw new UsageError(`${app} is not installed on ${this.serial}`);
    return uid;
  }

  /** logcat lines `since` (ms), turned into { t, text } with the date and pid dropped. */
  logcat(args, since) {
    const out = this.adb(['logcat', '-d', '-v', 'year', '-T', (since / 1000).toFixed(3), ...args], { allowFail: true, timeout: 30000 });
    const lines = [];
    for (const line of out.split('\n')) {
      const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3})\s+\d+\s+\d+ (\w) (.*)$/.exec(line);
      if (m) lines.push({ t: Date.parse(`${m[1]}T${m[2]}`), text: `${m[2]} ${m[3]} ${m[4].replace(/^(\S*)\s*:/, '$1:')}` });
    }
    return lines.filter((l) => l.t >= since);
  }

  /** The app's logcat lines since `since` (ms). React Native's console.* is tagged ReactNativeJS. */
  async readLogs(app, since, { errors = false, buffer = null, tag = null } = {}) {
    const filter = tag ? [...tag.split(',').map((t) => `${t.trim()}:${errors ? 'E' : 'V'}`), '*:S'] : errors ? ['*:E'] : [];
    return this.logcat([...(buffer ? ['-b', buffer] : []), `--uid=${this.uidOf(app)}`, ...filter], since);
  }

  /** Java crashes and native tombstones (the crash buffer), ANRs and other exits, for the app since `since`. */
  async readCrashes(app, since) {
    // A report starts at "FATAL EXCEPTION" (Java) or the "*** *** ***" banner (native tombstone).
    const blocks = [];
    for (const l of this.logcat(['-b', 'crash'], since)) {
      if (!blocks.length || /FATAL EXCEPTION|\*\*\* \*\*\* \*\*\*/.test(l.text)) blocks.push({ t: l.t, lines: [] });
      blocks.at(-1).lines.push(l.text);
    }
    const found = blocks
      .filter((b) => b.lines.some((x) => x.includes(`Process: ${app},`) || x.includes(`>>> ${app} <<<`)))
      .map((b) => ({ t: b.t, text: b.lines.slice(0, 25).join('\n') + (b.lines.length > 25 ? `\n  … ${b.lines.length - 25} more lines` : '') }));
    for (const l of this.logcat(['-s', 'ActivityManager:E'], since))
      if (l.text.includes(`ANR in ${app}`)) found.push({ t: l.t, text: l.text });
    found.push(...this.exits(app, since));
    return found.sort((a, b) => a.t - b.t);
  }

  /**
   Why the app's processes ended (Android 11+ keeps the record): crashes, ANRs, and the deaths that leave
   no crash report — low-memory kills above all. Stops the user or looktap asked for are left out.
   */
  exits(app, since) {
    return parseExits(this.adb(['shell', 'dumpsys', 'activity', 'exit-info', app], { allowFail: true }), app, since);
  }

  async bio(result) {
    if (!this.emulated || this.watch) unsupported(this.kind, 'bio'); // adb emu: emulators only
    // Finger 1 is the one enrolled in Settings; any other id is an unrecognised finger.
    this.adb(['emu', 'finger', 'touch', result === 'match' ? '1' : '9']);
  }

  // ── debug builds and Metro ──────────────────────────────────────────────

  /** A debuggable build: run-as works for it (what prefs, kill and app --paths read through). */
  debuggable(app) {
    return /^ok$/m.test(this.adb(['shell', 'run-as', app, 'echo', 'ok'], { allowFail: true }));
  }

  // ── ports, processes, the log ───────────────────────────────────────────

  /** `adb reverse tcp:<device> tcp:<computer>`: the device's localhost:<device> reaches this computer's <computer>. */
  reverse(device, host = device) {
    let err = '';
    this.adb(['reverse', `tcp:${device}`, `tcp:${host}`], { allowFail: true, onStderr: (e) => (err += e) });
    if (err.trim() && /error|failed/i.test(err)) throw new Error(`adb reverse failed: ${err.trim().split('\n')[0]}`);
    return this.reverses();
  }

  /** The device's reverse rules: [{ remote: 'tcp:8081', local: 'tcp:8081' }]. */
  reverses() {
    return parseReverse(this.adb(['reverse', '--list'], { allowFail: true }));
  }

  unreverse(device) {
    this.adb(['reverse', device === 'all' ? '--remove-all' : ['--remove', `tcp:${device}`]].flat(), { allowFail: true });
    return this.reverses();
  }

  /**
   Can the device reach Metro? true / false, or null when the device has no nc to ask with. Toybox's nc quits when
   its input ends, before the answer comes, so the request is held open for 2 s.
   */
  reachesMetro(port = 8081) {
    const out = this.adb(['shell', `command -v nc >/dev/null || { echo NO_NC; exit; }; (printf 'GET /status HTTP/1.0\\r\\n\\r\\n'; sleep 2) | nc 127.0.0.1 ${port}`], { allowFail: true });
    if (/NO_NC/.test(out)) return null;
    return /packager-status:running/.test(out);
  }

  /** The app's process: { pid, secs (how long it has run), front } or null when it isn't running. */
  async ps(app) {
    this.uidOf(app);
    const pid = await this.pidOf(app);
    if (!pid) return null;
    const out = this.adb(['shell', `ps -o ETIME= -p ${pid} 2>/dev/null; dumpsys activity activities | grep -m1 topResumedActivity=`], { allowFail: true });
    const etime = /^\s*([\d:-]+)\s*$/m.exec(out)?.[1];
    const front = new RegExp(`topResumedActivity=ActivityRecord\\{\\S+ \\S+ ${app.replace(/\./g, '\\.')}/`).test(out);
    return { pid, secs: etime ? etimeSecs(etime) : null, front };
  }

  /**
   The newest line in the device's main log, and the device's clock: { newest, now } (ms). A newest line hours behind
   the clock means a stale buffer or a stopped logd: an empty answer then says nothing about the app.
   */
  logAge() {
    const out = this.adb(['shell', 'date +%s; logcat -d -b main -t 1 -v epoch'], { allowFail: true });
    const now = Number(/^(\d{9,})\s*$/m.exec(out)?.[1]) * 1000;
    const newest = Number(/^\s*(\d{9,}\.\d+)\s/m.exec(out)?.[1]) * 1000;
    return { now: now || null, newest: newest || null };
  }

  /** Empty the device's log buffers (logcat -c): the next read starts from now. */
  clearLogs(all = false) {
    this.adb(['logcat', ...(all ? ['-b', 'all'] : []), '-c'], { allowFail: true });
  }

  /**
   Is the phone's own location still reaching apps alongside the simulated one? Play services' fused location mixes
   in Wi-Fi and cell positions (Google Location Accuracy) whatever the test providers say, so a walk can look like a
   drive. Watches the fused fix for a few seconds after the feed: only a fix newer than the feed and not marked mock
   counts (an older one is just stale). Returns its distance from `at` in metres when over 100 m, else null.
   */
  async realLocationLeak(at) {
    if (this.emulated) return null;
    const read = () => this.adb(['shell', "cat /proc/uptime; dumpsys location | grep -m1 'last location=Location\\[fused'"], { allowFail: true });
    const fedAt = Number(/^([\d.]+)\s/.exec(read())?.[1]) || 0;
    for (let i = 0; i < 6; i++) {
      await sleep(1000);
      const f = fusedFix(read());
      if (!f || f.et < fedAt) continue;
      if (f.mock) return null;
      const off = haversine(f.at, at);
      return off > 100 ? off : null;
    }
    return null;
  }

  /**
   Before launching a debug build while Metro runs on this Mac: `adb reverse tcp:8081`, so the app finds its bundler at
   localhost on the device (a real phone over USB has no other way to it). Returns true when the app will load its
   bundle from Metro, so launch knows to wait longer for the first screen.
   */
  async metro(app) {
    if (!(await metroUp()) || !this.debuggable(app)) return false;
    if (!/tcp:8081\s+tcp:8081/.test(this.adb(['reverse', '--list'], { allowFail: true }))) {
      this.adb(['reverse', 'tcp:8081', 'tcp:8081'], { allowFail: true });
      console.error('looktap: Metro is running on this Mac: adb reverse tcp:8081, so the debug build can load its bundle');
    }
    return true;
  }

  // ── simulated location (test providers) ─────────────────────────────────

  /**
   Set up the gps and network test providers, as a mock-location app would but through the shell (nothing installed):
   the shell is allowed mock locations, each provider added, checked (an add that hasn't taken leaves "gps provider is
   not a test provider"), and enabled. What the shell was allowed before is kept, so clearMock can put it back.
   */
  async startMock() {
    const sdk = Number(this.adb(['shell', 'getprop', 'ro.build.version.sdk'], { allowFail: true }).trim());
    if (sdk && sdk < 31) throw new UsageError(`Android ${sdk} has no shell test providers (cmd location providers came in Android 12)${this.emulated ? ': looktap location sets the emulator\'s GPS instead' : ''}`);
    if (/false/.test(this.adb(['shell', 'cmd', 'location', 'is-location-enabled'], { allowFail: true })))
      console.error('looktap: warning: Location is off on the device: apps get no fixes until it is on (Settings → Location)');
    const state = readJson(MOCKS, {});
    if (!state[this.serial]) {
      const before = /MOCK_LOCATION: (\w+)/.exec(this.adb(['shell', 'appops', 'get', 'com.android.shell', 'android:mock_location'], { allowFail: true }))?.[1] || 'default';
      writeJson(MOCKS, { ...state, [this.serial]: { appop: before } });
    }
    this.adb(['shell', 'appops', 'set', 'com.android.shell', 'android:mock_location', 'allow'], { allowFail: true });
    this._speedArgs ??= /--speed\b/.test(this.adb(['shell', 'cmd', 'location', 'help'], { allowFail: true }));
    for (const p of MOCK_PROVIDERS) {
      let ok = false;
      for (let i = 0; i < 4 && !ok; i++) {
        if (i) await sleep(300);
        this.adb(['shell', 'cmd', 'location', 'providers', 'add-test-provider', p, '--supportsSpeed', '--supportsBearing', '--supportsAltitude', ...(p === 'network' ? ['--requiresNetwork'] : ['--requiresSatellite'])], { allowFail: true });
        ok = mockProviders(this.adb(['shell', 'dumpsys', 'location'], { allowFail: true })).includes(p);
      }
      if (!ok) throw new Error(`couldn't add the ${p} test provider (the shell may not be allowed mock locations on this build)`);
      this.adb(['shell', 'cmd', 'location', 'providers', 'set-test-provider-enabled', p, 'true'], { allowFail: true });
    }
  }

  /**
   One fix to both providers, in one round trip, so the fused provider and Play services' geofencing see it. Speed and
   bearing go along only where this Android's shell takes them (Android 16's doesn't: apps derive them from the fixes).
   Coordinates never reach an error message.
   */
  async feed({ at: [lat, lon], speed, bearing }, accuracy = 5) {
    const extra = this._speedArgs && speed != null ? ` --speed ${speed.toFixed(2)} --bearing ${(bearing ?? 0).toFixed(1)}` : '';
    const one = (p) => `cmd location providers set-test-provider-location ${p} --location ${lat.toFixed(7)},${lon.toFixed(7)} --accuracy ${p === 'network' ? 20 : accuracy}${extra}`;
    let err = '';
    const out = this.adb(['shell', MOCK_PROVIDERS.map(one).join('; ')], { allowFail: true, onStderr: (e) => (err += e) });
    const why = /not a test provider|SecurityException|IllegalArgument\w*: ([^\n]*)/.exec(`${out}\n${err}`);
    if (why) throw new Error(/not a test provider/.test(why[0]) ? 'the test provider went away (another app or a restart removed it): run the command again' : `the device refused the fix (${why[1] || why[0]})`);
  }

  /** Where the device last was, by the fused provider (else gps, else network), or null. Never printed. */
  async currentLocation() {
    return lastFix(this.adb(['shell', 'dumpsys', 'location'], { allowFail: true }));
  }

  /** A single simulated fix through the test providers (a real phone; route uses the same ones). */
  async mockLocation(lat, lon) {
    await this.startMock();
    await this.feed({ at: [lat, lon] });
  }

  /** Take the test providers out and give the shell back the mock-location permission it had: the real GPS again. */
  async clearMock() {
    const state = readJson(MOCKS, {});
    const had = mockProviders(this.adb(['shell', 'dumpsys', 'location'], { allowFail: true }));
    for (const p of had) this.adb(['shell', 'cmd', 'location', 'providers', 'remove-test-provider', p], { allowFail: true });
    if (state[this.serial]) {
      this.adb(['shell', 'appops', 'set', 'com.android.shell', 'android:mock_location', state[this.serial].appop || 'default'], { allowFail: true });
      delete state[this.serial];
      writeJson(MOCKS, state);
    }
    return had;
  }

  // ── app state as the system changes it ──────────────────────────────────

  /**
   End the app's process as the system does under memory pressure: Home first (the system only reclaims apps in the
   background), then `am kill`, which ends a process the system could reclaim. One it couldn't (a foreground service
   keeps it important) gets SIGKILL through run-as on a debuggable build: what the low-memory killer sends. Unlike
   force-stop (`looktap stop`), nothing is unregistered: geofences, alarms, jobs and the app's sticky services stay,
   and the system may start it again for them. Returns { pid, how, after } (after: a new pid the system started).
   */
  async kill(app) {
    this.uidOf(app);
    let pid = await this.pidOf(app);
    if (!pid) return { pid: 0 };
    if ((await this.foreground())?.id === app) {
      await this.home();
      for (let i = 0; i < 12 && (await this.foreground())?.id === app; i++) await sleep(250);
    }
    // Just sent to the background, the app still ranks as the previous one for a moment, and am kill leaves it be:
    // asked again each second while the system re-ranks it.
    let now = pid;
    for (let i = 0; i < 6 && now === pid; i++) {
      this.adb(['shell', 'am', 'kill', app], { allowFail: true });
      await sleep(1000);
      now = await this.pidOf(app);
    }
    let how = 'am kill';
    if (now === pid) {
      if (!this.debuggable(app))
        throw new Error(`${app} is still running (pid ${pid}): the system wouldn't reclaim it (something keeps it important, such as a foreground service or a visible window), and it isn't a debuggable build that run-as could signal. looktap stop force-stops it, but that also removes its geofences, alarms and jobs`);
      this.adb(['shell', 'run-as', app, 'kill', '-9', String(pid)], { allowFail: true });
      how = 'SIGKILL (as the low-memory killer sends)';
      for (let i = 0; i < 12 && now === pid; i++) await sleep(250), (now = await this.pidOf(app));
      if (now === pid) throw new Error(`${app} is still running (pid ${pid}) after SIGKILL`);
    }
    return { pid, how, after: now || 0 };
  }

  /** The SharedPreferences of a debuggable build, read through run-as: { file: { key: value } }. */
  async prefs(app, { file = null, keys = [] } = {}) {
    this.uidOf(app);
    if (!this.debuggable(app)) throw new UsageError(`${app} isn't a debuggable build: its SharedPreferences can only be read through run-as, which needs one (a debug build)`);
    const files = this.adb(['shell', 'run-as', app, 'ls', 'shared_prefs'], { allowFail: true }).split(/\s+/).filter(Boolean);
    // Keys asked for without a file: looked for in every file, since apps spread them over several.
    const pick = keys.length && !file ? (pickPrefsFiles(files, app), files.filter((f) => f.endsWith('.xml'))) : pickPrefsFiles(files, app, file);
    const out = {};
    for (const f of pick) out[f.replace(/\.xml$/, '')] = parseSharedPrefs(this.adb(['shell', 'run-as', app, 'cat', `shared_prefs/${f}`], { allowFail: true }));
    return out;
  }

  /**
   The app's battery use since the stats were last reset, from batterystats: its estimated power, and the lines of its
   own block that matter for background work (wake locks, GPS and other sensors, jobs, alarms, network, process state).
   `reset`: start a new measurement. Stats only build up on battery, so a reset also tells the phone it's unplugged
   (dumpsys battery unplug) for a measurement over the cable; `restore` undoes that.
   */
  async battery(app, { reset = false, restore = false } = {}) {
    if (restore) return void this.adb(['shell', 'dumpsys', 'battery', 'reset']);
    const uid = app ? this.uidOf(app) : null;
    if (reset) {
      this.adb(['shell', 'dumpsys', 'batterystats', '--reset']);
      this.adb(['shell', 'dumpsys', 'battery', 'unplug']);
      return { reset: true };
    }
    const stats = this.adb(['shell', 'dumpsys', 'batterystats', '--charged', app], { allowFail: true, timeout: 60000 });
    // Charging (and not told it's unplugged): batterystats isn't counting.
    const charging = /(AC|USB|Wireless) powered: true/.test(this.adb(['shell', 'dumpsys', 'battery'], { allowFail: true }));
    return { ...parseBatteryStats(stats, uid), charging };
  }

  /** The app's network totals right now (all networks, since boot): { rb, tb, rp, tp }, from netstats after a poll. */
  netTotals(app) {
    const uid = this.uidOf(app);
    return parseUidNetstats(this.adb(['shell', 'dumpsys netstats --poll >/dev/null; dumpsys netstats --full --uid'], { allowFail: true, timeout: 30000 }), uid);
  }

  /**
   The app's geofences as the system shows them, coordinates left out: AOSP's Geofence Manager (LocationManager
   proximity alerts), and Play services' geofencer (GeofencingClient), whose dump names the app when it has geofences
   registered, with its location request, and (on builds that print them) each geofence's id, radius and transitions.
   */
  async geofences(app) {
    this.uidOf(app);
    const gms = this.adb(['shell', 'dumpsys', 'activity', 'service', 'com.google.android.gms/com.google.android.location.internal.GoogleLocationManagerService'], { allowFail: true, timeout: 60000 });
    const aosp = this.adb(['shell', 'dumpsys', 'location'], { allowFail: true, timeout: 30000 });
    return parseGeofences({ gms, aosp }, app);
  }

  /**
   Follow the app's log as it comes: `onLine({ t, text })` for each of its lines (by uid, so a restarted process is
   still followed), and `onEvent(text)` for its process starting (with the reason the system started it: a broadcast,
   a service) and dying. Returns a stop() function.
   */
  followLogs(app, since, { onLine, onEvent, onGap = () => {}, buffer = null, tag = null }) {
    const uid = this.uidOf(app);
    let stopped = false;
    const kids = new Set();
    // A capture that ends while still wanted (adb restarted, the cable came out) is started again from the last line
    // it had, and the gap is reported, with who restarted adb when a looktap did: never an exit with code 137.
    const start = (args, each, report) => {
      let last = since;
      let down = null;
      const spawnOne = () => {
        const child = spawn(ADB, ['-s', this.serial, 'logcat', '-v', 'year', '-T', (last / 1000).toFixed(3), ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
        kids.add(child);
        let rest = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          const lines = (rest + chunk).split('\n');
          rest = lines.pop();
          if (down) report?.(down, Date.now());
          down = null;
          for (const l of lines) {
            const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3})\s+(\d+)\s+\d+ (\w) (.*)$/.exec(l);
            if (!m) continue;
            const t = Date.parse(`${m[1]}T${m[2]}`);
            if (t < last) continue; // -T repeats lines at the restart point
            last = t;
            each({ t, pid: Number(m[3]), text: `${m[2]} ${m[4]} ${m[5].replace(/^(\S*)\s*:/, '$1:')}` });
          }
        });
        child.on('exit', () => {
          kids.delete(child);
          if (stopped) return;
          down ??= Date.now();
          setTimeout(() => !stopped && spawnOne(), 1000);
        });
      };
      spawnOne();
    };
    const filter = tag ? [...tag.split(',').map((t) => `${t.trim()}:V`), '*:S'] : [];
    start([...(buffer ? ['-b', buffer] : []), `--uid=${uid}`, ...filter], onLine, (from, to) => onGap({ from, to, by: noticeSince(this.serial, from - 60e3) }));
    // The system's own word on the app's process: why it started (a broadcast: a geofence's PendingIntent), and its end.
    start(['-s', 'ActivityManager:I'], (l) => {
      const e = processEvent(l.text, app);
      if (e) onEvent(e, l);
    });
    return () => {
      stopped = true;
      kids.forEach((k) => k.kill());
    };
  }
}

/** What says whether the lock screen is up, in a form every maker's build answers (see parseKeyguard). */
export const KEYGUARD = "dumpsys window policy | grep -iE 'showing='; dumpsys activity activities | grep -iE 'keyguardShowing='";

/** The test providers looktap sets up: gps for the GNSS path, network so the fused provider (and geofencing) trust it. */
const MOCK_PROVIDERS = ['gps', 'network'];
const MOCKS = join(HOME, 'mock-location.json');

/** Is Metro answering on this Mac (port 8081)? */
export async function metroUp(port = 8081) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(500) });
    return /packager-status:running/.test(await r.text());
  } catch {
    return false;
  }
}

/** `last location=Location[fused lat,lon … et=+1h2m3s456ms … mock]` → { at, et (s since boot), mock }, or null. */
export function fusedFix(text) {
  const m = /last location=Location\[fused (-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)([^\]]*)\]/.exec(text);
  if (!m) return null;
  const et = /\bet=\+((?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?(?:\d+ms)?)/.exec(m[3])?.[1] || '';
  const part = (u) => Number(new RegExp(`(\\d+)${u}(?![a-z])`).exec(et)?.[1] || 0);
  return { at: [Number(m[1]), Number(m[2])], et: part('d') * 86400 + part('h') * 3600 + part('m') * 60 + part('s') + part('ms') / 1000, mock: /\bmock\b/.test(m[3]) };
}

/** The lock screen, from dumpsys window policy / activity (makers word it differently): true when any says it shows. */
export function parseKeyguard(text) {
  return /(?:^|[\s,{])(?:showing|mIsShowing|isKeyguardShowing|mKeyguardShowing|KeyguardShowing)=true\b/m.test(text);
}

/** The test providers `dumpsys location` lists ("gps provider [mock]:"). */
export function mockProviders(dumpsys) {
  return [...dumpsys.matchAll(/^\s*(\w+) provider \[mock\]:/gm)].map((m) => m[1]);
}

/** The newest last-known fix in `dumpsys location`, preferring fused, then gps, then network: [lat, lon] or null. */
export function lastFix(dumpsys) {
  const fixes = {};
  for (const m of dumpsys.matchAll(/last location=Location\[(\w+) (-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g)) fixes[m[1]] ??= [Number(m[2]), Number(m[3])];
  return fixes.fused || fixes.gps || fixes.network || null;
}

/**
 An ActivityManager line about the app's process, or null: { kind: 'start', pid, why } ("broadcast GeofenceReceiver",
 "service SyncService", "top-activity") or { kind: 'died', pid, why }.
 */
export function processEvent(text, app) {
  const esc = app.replace(/\./g, '\\.');
  const start = new RegExp(`Start proc (\\d+):${esc}(?::[\\w.]+)?/\\S+ for ([\\w-]+(?: [\\w-]+)?)(?: \\{([^}]*)\\})?`).exec(text);
  if (start) {
    const component = start[3]?.split('/').pop()?.split(/\s/)[0];
    return { kind: 'start', pid: Number(start[1]), why: `${start[2]}${component ? ` ${component.split('.').pop()}` : ''}` };
  }
  const died = new RegExp(`Process ${esc} \\(pid (\\d+)\\) has died(?:: (.*))?|Killing (\\d+):${esc}(?::[\\w.]+)?/\\S+ \\(adj -?\\d+\\): (.*)`).exec(text);
  if (died) return { kind: 'died', pid: Number(died[1] || died[3]), why: (died[2] || died[4] || '').trim() };
  return null;
}

/** The app's block of `dumpsys batterystats --charged <pkg>`: its estimated power and the lines about background work. */
export function parseBatteryStats(text, uid) {
  const u = uid != null ? `u0a${Number(uid) - 10000}` : null;
  const power = u ? new RegExp(`^\\s*(?:UID ${u}|Uid ${u}): ([\\d.]+)(.*)$`, 'm').exec(text) : null;
  // The per-uid block: "  u0a215:" until the next uid's header.
  const lines = [];
  if (u) {
    const at = text.search(new RegExp(`^  ${u}:\\s*$`, 'm'));
    if (at >= 0) {
      for (const l of text.slice(at).split('\n').slice(1)) {
        if (/^ {2}\S/.test(l)) break;
        if (/per freq|cpu time reads|sandboxed_process/i.test(l)) continue;
        if (/Wake lock|Sensor|GPS|Job |Wakeup alarm|Mobile network|Wi-Fi network|Foreground|Background|Cached|Top for|Total cpu|Fg Service|Proc /i.test(l)) lines.push(l.trim());
      }
    }
  }
  const since = /Time on battery: ([^(\n]+)/.exec(text)?.[1]?.trim();
  return { mAh: power ? Number(power[1]) : null, detail: power?.[2]?.trim() || '', lines: lines.slice(0, 30), since };
}

/** The uid's totals across `dumpsys netstats --uid`'s history buckets (every network, untagged traffic). */
export function parseUidNetstats(text, uid) {
  const tot = { rb: 0, rp: 0, tb: 0, tp: 0 };
  let mine = false;
  for (const l of text.split('\n')) {
    const ident = /\buid=(-?\d+)\b.*?\btag=(0x[0-9a-f]+)/i.exec(l);
    if (ident) mine = ident[1] === String(uid) && /^0x0+$/i.test(ident[2]);
    else if (/^\s*(Dev|Xt|Uid|UidTag) stats:/i.test(l)) mine = false;
    else if (mine) {
      const b = /\bst=\d+ rb=(\d+) rp=(\d+) tb=(\d+) tp=(\d+)/.exec(l);
      if (b) (tot.rb += Number(b[1])), (tot.rp += Number(b[2])), (tot.tb += Number(b[3])), (tot.tp += Number(b[4]));
    }
  }
  return tot;
}

/**
 Geofence state for `app` from the two dumps, coordinates never kept: { fences: [{ id, radius, transitions }],
 gmsClient: the location request Play services' geofencer keeps for the app (it has geofences while there is one),
 events: when that request was added and removed, aosp: how many of AOSP's Geofence Manager lines name the app }.
 A geofence line counts when it, or the line heading its block, names the app.
 */
export function parseGeofences({ gms = '', aosp = '' }, app) {
  const fences = [];
  let owner = false;
  for (const l of `${gms}\n${aosp}`.split('\n')) {
    const g = /(?:ParcelableGeofence|Geofence)\[(?:CIRCLE )?([^\]]*)\]/.exec(l);
    if (!g) {
      // A header naming a package starts its block; a blank line or another package ends it.
      if (/^\s*$/.test(l)) owner = false;
      else if (/[a-z]\w*(\.\w+){2,}/.test(l)) owner = l.includes(app);
      continue;
    }
    if (!(l.includes(app) || (owner && !/packageName=|pkg=/.test(l)))) continue;
    const id = /\bid[:=]\s*([^\s,]+)/.exec(g[1])?.[1] || null;
    const r = /radius[:=]\s*([\d.]+)|\s([\d.]+)m\b/.exec(g[1]);
    const t = Number(/transitions?[:=]\s*(\d+)/.exec(g[1])?.[1]);
    const transitions = Number.isNaN(t) ? null : [t & 1 && 'enter', t & 2 && 'exit', t & 4 && 'dwell'].filter(Boolean).join('+') || String(t);
    fences.push({ id, radius: r ? Number(r[1] || r[2]) : null, transitions });
  }
  const esc = app.replace(/\./g, '\\.');
  const req = new RegExp(`^\\s*\\S*geofencer_provider\\]\\S* \\(\\w+\\) (Request\\[.*?), WorkSource\\{\\d+ ${esc}\\}\\]`, 'm').exec(gms);
  // The geofencer's client ids on the app's behalf, so their removals (which don't name the app) count too.
  const mine = new Set();
  const events = [];
  for (const m of gms.matchAll(/^\s*(\d\d-\d\d \d\d:\d\d:\d\d)\.\d+: ([+-])client \S*geofencer_provider\]\/(\w+)(.*)$/gm)) {
    const [, when, sign, id, rest] = m;
    if (sign === '+' && rest.includes(`WorkSource{`) && new RegExp(`WorkSource\\{\\d+ ${esc}\\}`).test(rest)) mine.add(id), events.push(`${when} added (${/Request\[([^\]]*?), WorkSource/.exec(rest)?.[1] || 'request'})`);
    else if (sign === '-' && mine.has(id)) events.push(`${when} removed`);
  }
  const aospSection = /Geofence Manager:\n([\s\S]*?)(?:\n {0,2}\S|$)/.exec(aosp)?.[1] || '';
  return { fences, gmsClient: req ? `${req[1]}]` : null, events: events.slice(-6), aosp: (aospSection.match(new RegExp(esc, 'g')) || []).length };
}
/** The default display's rotation (quarter turns) from `dumpsys window displays`; 0 when not found. */
/** `getevent -pl` → the touchscreen (the device reporting ABS_MT_POSITION_X/Y): { path, x: {min, max}, y: {min, max} }. */
export function parseTouchscreen(text) {
  let dev = null;
  for (const line of text.split('\n')) {
    const add = /^add device \d+: (\S+)/.exec(line);
    if (add) {
      if (dev?.x && dev?.y) return dev;
      dev = { path: add[1] };
      continue;
    }
    const m = /ABS_MT_POSITION_([XY])\s*:.*\bmin (-?\d+), max (-?\d+)/.exec(line);
    if (m && dev) dev[m[1].toLowerCase()] = { min: Number(m[2]), max: Number(m[3]) };
  }
  return dev?.x && dev?.y ? dev : null;
}

export function parseRotation(out) {
  const m = /mCurrentRotation=ROTATION_(\d+)/.exec(out);
  if (m) return Number(m[1]) / 90;
  return Number(/^\s*mRotation=(\d)/m.exec(out)?.[1] || 0);
}

/** `dumpsys activity exit-info` → the app's exits since `since` (ms), stops on request left out. */
export function parseExits(out, app, since) {
  const found = [];
  for (const m of out.matchAll(/timestamp=(\S+ \S+) pid=(\d+)[^\n]*\n\s*process=\S+ reason=\d+ \((.+?)\) subreason[^\n]*\n\s*importance=(\d+)[^\n]*description=([^\n]*?) state=/g)) {
    const [, ts, pid, reason, importance, desc] = m;
    const t = Date.parse(ts.replace(' ', 'T'));
    if (!(t >= since) || reason === 'USER REQUESTED') continue;
    const why = { LOW_MEMORY: ' — killed by the system to free memory, not a crash' }[reason] || '';
    const where = Number(importance) <= 100 ? 'in front' : 'in the background';
    found.push({ t, text: `${app} (pid ${pid}) exited at ${ts.split(' ')[1]} while ${where}: ${reason}${why}${desc !== 'null' ? ` (${desc})` : ''}` });
  }
  return found;
}
