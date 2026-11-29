// `looktap live`'s Troubleshoot panel (with --control): how the way to a device is doing, everything holding it, and
// the fixes `looktap who`, `release --all`, `wifi` and the runner app's card have, from the browser. On a worker thread
// of its own: these ask adb, devicectl and ps synchronously, a stuck link for up to 20 s, and the server's thread has
// frames to pass on meanwhile.
import { parentPort } from 'node:worker_threads';

import { overWifi } from './android.js';
import { setKeep } from './companion.js';
import { probe } from './health.js';
import { holders, planRelease, releaseAll } from './holders.js';
import { hasKeeper, installKeeper } from './wifi.js';
import { join } from 'node:path';

import { ADB, HOME, readJson, run } from './util.js';

const shell = (id, cmd) => run(ADB, ['-s', id, 'shell', cmd], { allowFail: true, timeout: 8000 }).trim();

/**
 The panel's view of `id`: { platform, link: { text, warn }, wifi?: { supported, on, keep }, items: [{ group, text }],
 clear, force, restart }. group: "in use" (only --force stops it), "left over" (Clear takes it), "kept".
 */
export function look(id) {
  const h = holders(id);
  const plan = planRelease(h);
  const view = { platform: h.platform, items: [], clear: plan.clear.length, force: plan.force.length, restart: ours(plan).length, at: Date.now() };
  if (h.platform === 'android') {
    const p = probe(id, { fresh: true });
    const twin = h.ids.find((i) => i !== id && overWifi(i));
    const q = twin && !overWifi(id) && p.state !== 'ok' ? probe(twin, { fresh: true }) : null;
    const trip = (ms) => (ms == null ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
    view.link = {
      text: `${overWifi(id) ? 'Wi-Fi' : id.startsWith('emulator-') ? 'emulator' : 'USB'}: ${p.state}${p.latency != null ? ` · ${trip(p.latency)}` : ''}${twin ? ` · also on Wi-Fi${q ? ` (${q.state}${q.latency != null ? `, ${trip(q.latency)}` : ''}: looktap uses it while USB is ${p.state})` : ''}` : ''}`,
      warn: p.state !== 'ok',
    };
    const sdk = Number(shell(h.via || id, 'getprop ro.build.version.sdk')) || 0;
    if (!id.startsWith('emulator-')) view.wifi = { supported: sdk >= 30, on: shell(h.via || id, 'settings get global adb_wifi_enabled') === '1', keep: sdk >= 30 && hasKeeper(h.via || id) };
    // Developer options' Stay awake: the screen stays on while plugged in, so the phone doesn't lock mid-command.
    view.awake = !['', '0', 'null'].includes(shell(h.via || id, 'settings get global stay_on_while_plugged_in'));
  } else if (h.iphone) {
    // The round trip the last command measured to the runner (lib/iosdevice.js hello), when there was one.
    const last = readJson(join(HOME, 'device', id, 'link.json'), null);
    const trip = last?.rtt != null ? ` · last round trip ${last.rtt < 1000 ? `${last.rtt} ms` : `${(last.rtt / 1000).toFixed(1)} s`} over ${last.route}` : '';
    view.link = { text: `${h.iphone.ways.join(' · ') || 'no way to it right now (not on USB, and not reachable over Wi-Fi)'}${trip}`, warn: !h.iphone.ways.length || last?.rtt > 3000 };
  } else if (h.sim) {
    view.link = { text: 'a simulator on this computer', warn: false };
  } else {
    view.link = { text: 'looktap sees no device by this id now', warn: true };
  }
  for (const s of plan.force) view.items.push({ group: 'in use', text: s.item });
  for (const s of plan.clear) view.items.push({ group: 'left over', text: s.item });
  for (const k of plan.keep) view.items.push({ group: 'kept', text: k.replace(/^kept /, '') });
  return view;
}

/** looktap's own way in (Android's helper and its forward, an iPhone's runner session, the simulator helper). */
const ours = (plan) => [...plan.clear, ...plan.force].filter((s) => /^looktap's (helper|adb forward|runner session|simulator helper)/.test(s.item));

/** A fix from the panel → the lines to show. */
export async function fix(id, name, value) {
  if (name === 'clear') return releaseAll(id);
  // The page asked first ("Stop everything", then a second click to confirm): the person at it is the one asking.
  if (name === 'force') return releaseAll(id, { force: true, yes: true });
  if (name === 'restart') {
    const steps = ours(planRelease(holders(id)));
    if (!steps.length) return ["looktap's helper isn't running: the next command starts it"];
    for (const s of steps) await s.run();
    return [...steps.map((s) => `${s.verb} ${s.item}`), 'the next command starts it fresh'];
  }
  if (name === 'wifi') {
    shell(id, `settings put global adb_wifi_enabled ${value === 'on' ? 1 : 0}`);
    return [`Wireless debugging ${value === 'on' ? 'on: looktap reaches the phone over Wi-Fi as well (the phone may ask to allow this network)' : 'off'}`];
  }
  if (name === 'awake') {
    // AC | USB | wireless: on every kind of charger, as the runner app's switch sets it.
    shell(id, `settings put global stay_on_while_plugged_in ${value === 'on' ? 7 : 0}`);
    return [value === 'on' ? 'the screen stays on while the phone is plugged in (USB counts): it won\'t lock mid-command' : 'Stay awake off: the screen turns off after the phone\'s own timeout'];
  }
  if (name === 'keep') {
    if (value === 'on') return [`looktap runner keeps Wireless debugging on, on ${await installKeeper(id)}: back on after a restart and on joining Wi-Fi`];
    setKeep(id, false);
    return ['looktap runner no longer keeps Wireless debugging on'];
  }
  throw new Error(`unknown fix: ${name}`);
}

parentPort?.on('message', async ({ n, op, id, name, value }) => {
  try {
    parentPort.postMessage({ n, ok: true, result: op === 'look' ? look(id) : await fix(id, name, value) });
  } catch (e) {
    parentPort.postMessage({ n, ok: false, error: e.message.split('\n')[0].slice(0, 300) });
  }
});
