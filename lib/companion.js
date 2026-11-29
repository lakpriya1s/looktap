// `looktap runner install|remove`: looktap runner for Android (native/android-app), the same name and screen as the
// runner app a real iPhone gets. A screen that
// shows what looktap is doing there (the computer connected, the last commands) and a switch to pause it. It talks
// only to looktap's helper on the same phone (native/android, Companion.java), which answers no other app.
//
// Opt-in: looktap installs nothing on an Android device otherwise (its helper runs through adb). A real iPhone has
// this already, and simulators and emulators are on the computer in front of you.
//
// Since runner 2 it is also looktap's Wi-Fi keeper (`looktap wifi --always`): until then that was an app of its own,
// com.looktap.wifi, which installing this one replaces, keeping its "keep on" choice.
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ADB, HOME, UsageError, run } from './util.js';

export const COMPANION = 'com.looktap.app';
/** Its versionCode (native/android-app/AndroidManifest.xml): GitHub Actions publishes it as release app-v<this>. */
export const COMPANION_VERSION = 2;
const URL_ = `https://github.com/lakpriya1s/looktap/releases/download/app-v${COMPANION_VERSION}/looktap-app.apk`;
/** A build in this checkout (native/android-app/build.sh), used before downloading one. */
const LOCAL = new URL('../native/android-app/build/looktap-app.apk', import.meta.url).pathname;

/**
 The app's APK: LOOKTAP_COMPANION_APK, else a build in this checkout, else the copy downloaded before, else
 downloaded now from the GitHub release Actions built and signed. Not in the npm package: only who asks gets it.
 */
async function companionApk(say) {
  if (process.env.LOOKTAP_COMPANION_APK) return process.env.LOOKTAP_COMPANION_APK;
  if (existsSync(LOCAL)) return LOCAL;
  const path = join(HOME, `looktap-app-${COMPANION_VERSION}.apk`);
  if (existsSync(path)) return path;
  say(`downloading looktap runner for Android (${URL_})`);
  let bytes;
  try {
    const r = await fetch(URL_, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    bytes = Buffer.from(await r.arrayBuffer());
  } catch (e) {
    throw new UsageError(`couldn't download looktap runner for Android (${e.message}) from ${URL_} — check the network, or build it (native/android-app/build.sh) and set LOOKTAP_COMPANION_APK to it`);
  }
  if (bytes.subarray(0, 2).toString() !== 'PK') throw new UsageError(`what ${URL_} sent isn't an APK`);
  mkdirSync(HOME, { recursive: true });
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  return path;
}

const shell = (id, cmd) => run(ADB, ['-s', id, 'shell', cmd], { allowFail: true, timeout: 15000 }).trim();

/** Is the companion app on this phone? */
export const hasCompanion = (id) => shell(id, `pm list packages ${COMPANION}`).split(/\r?\n/).includes(`package:${COMPANION}`);

/** The runner's versionCode on this phone, 0 when it isn't there. */
export const companionVersion = (id) => Number(/versionCode=(\d+)/.exec(shell(id, `dumpsys package ${COMPANION} | grep -m1 versionCode=`))?.[1] || 0);

/** The Wi-Fi keeper app runner 2 replaced. */
export const OLD_KEEPER = 'com.looktap.wifi';

/** Keep Wireless debugging on (`wifi --always`) or off, through the runner's Arm receiver (only adb's shell may). */
export const setKeep = (id, on) => shell(id, `am broadcast -a ${COMPANION}.KEEP --ez on ${on} -n ${COMPANION}/.Arm`);

/** Is the runner keeping Wireless debugging on? Its every-15-minutes job exists only then (Receiver.PERIODIC = 2). */
export const keeping = (id) => hasCompanion(id) && !/unknown|error/i.test(shell(id, `cmd jobscheduler get-job-state ${COMPANION} 2 2>&1`));

/** Install it (replacing one signed by another build), and say so. Android 10 or later. */
export async function installCompanion(id, { say = () => {} } = {}) {
  const sdk = Number(shell(id, 'getprop ro.build.version.sdk')) || 0;
  if (sdk && sdk < 29) throw new UsageError(`${id} runs Android ${shell(id, 'getprop ro.build.version.release')}: looktap runner needs Android 10 or later`);
  const apk = await companionApk(say);
  const install = () => {
    let err = '';
    const out = run(ADB, ['-s', id, 'install', '-r', apk], { allowFail: true, timeout: 60000, onStderr: (e) => (err += e) });
    return `${out}\n${err}`;
  };
  let out = install();
  if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE/.test(out)) run(ADB, ['-s', id, 'uninstall', COMPANION], { allowFail: true, timeout: 30000 }), (out = install());
  if (!/Success/.test(out)) throw new UsageError(`couldn't install looktap runner (adb: ${out.trim().split('\n').pop()})`);
  // The setting it switches Wireless debugging with (its Troubleshoot card, Keep). Some phones (Xiaomi) refuse it
  // until another switch is on: then the card goes through looktap's helper, and wifi --always says what to do.
  grantSettings(id);
  // The old Wi-Fi keeper app: replaced, its job carried on by this one.
  if (shell(id, `pm list packages ${OLD_KEEPER}`).split(/\r?\n/).includes(`package:${OLD_KEEPER}`)) {
    run(ADB, ['-s', id, 'uninstall', OLD_KEEPER], { allowFail: true, timeout: 30000 });
    keepAwake(id);
    setKeep(id, true);
    say(`replaced looktap's old Wi-Fi keeper app (${OLD_KEEPER}): looktap runner keeps Wireless debugging on now`);
  }
  return apk;
}

/**
 The settings the runner changes for whoever holds the phone: Wireless debugging and Stay awake (WRITE_SECURE_SETTINGS,
 a permission adb may grant) and the screen timeout (WRITE_SETTINGS, an app op). Returns what the phone said when it
 refused the first ('' when granted).
 */
export function grantSettings(id) {
  const denied = shell(id, `pm grant ${COMPANION} android.permission.WRITE_SECURE_SETTINGS 2>&1`);
  shell(id, `cmd appops set ${COMPANION} WRITE_SETTINGS allow`);
  return denied;
}

/** Not put to sleep, not hibernated while nobody opens it: Keep must run after a restart with the app never opened. */
export const keepAwake = (id) => shell(id, `dumpsys deviceidle whitelist +${COMPANION} >/dev/null; cmd appops set ${COMPANION} RUN_ANY_IN_BACKGROUND allow; cmd appops set ${COMPANION} AUTO_REVOKE_PERMISSIONS_IF_UNUSED ignore`);

/** Take it off the phone. True if it was there. The helper's pause, if it was paused, ends with it. */
export function removeCompanion(id) {
  // Keep goes with it (Android cancels an uninstalled app's jobs): Wireless debugging stays as it is now.
  const had = hasCompanion(id);
  if (had) run(ADB, ['-s', id, 'uninstall', COMPANION], { allowFail: true, timeout: 30000 });
  shell(id, 'rm -f /data/local/tmp/looktap-paused');
  return had;
}
