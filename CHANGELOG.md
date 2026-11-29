# Changelog

## Unreleased

- **A slow USB link to an Android phone is slow, not stuck.** The probe waits the adb timeout and 5 s more for the
  phone's answer (20 s by default, was 10 s), and on a slow link every adb call waits at least three round trips
  (up to 2 minutes), so commands crawl but work. The helper's start waits by the clock: it was 25 tries, and on a slow
  link that took over a minute while the message said 5 s.
- **Slow or stalled over USB, but on Wi-Fi too: looktap drives the phone over Wi-Fi** (after `looktap wifi`, the cable
  can stay in), still under its USB serial, and says so. The choice is kept for a minute.
- **Messages say what timed out, and for how long.** "The device did not answer `adb shell …` in 15 s, though adb
  lists it" instead of blaming the adb server (which now gets 10 s to answer `adb devices`, not 3 s), with the Wi-Fi
  fix and `LOOKTAP_ADB_TIMEOUT`.
- **`doctor -d`** shows whether the same phone answers over Wi-Fi. `--fix` says what it does first, and doesn't
  restart adb when the server and the phone both answer (a restart can't speed up a cable), or when the shell can't
  ask and `--yes` wasn't given.
- **The Android runner app has a Troubleshoot card** (`looktap runner install` updates it): the link looktap measured
  (USB or Wi-Fi, its round trip, slow over 3 s, and why when looktap moved to Wi-Fi), a **Wireless debugging** switch
  (looktap then uses Wi-Fi while USB is slow, cable still in), **Restart looktap's helper**, and **Open Developer
  options** for turning USB debugging off and on, which works even with no helper running.
- **`looktap who <device>` shows everything holding a device, and `looktap release <device> --all` clears it** for a
  new session, on Android, iPhones and simulators. `who` lists each holder with its pid, age, who started it and
  whether it's in use or left over: looktap commands, `live` and `mcp`, looktap's runner session or helper,
  adb/simctl/devicectl calls, other tools (Appium, WebDriverAgent, Maestro, scrcpy, iproxy, idb, Instruments), adb
  forwards and reverses, what runs on an Android phone, and the ways to an iPhone. `release --all` clears the
  left-overs and looktap's own way in and says each thing it did; it keeps Metro's reverse rule and the CoreDevice
  tunnel, and stops what someone may be using only with `--force`, after asking.
- **Errors name what's in the way**: a busy device names the holder's pid and the release command; a stuck adb link
  names the adb processes left waiting on it; an Android helper that won't answer names Appium or another tool on the
  phone; an iPhone runner that won't start names WebDriverAgent, Maestro or an older session holding the phone.
- **One Android app instead of two: the looktap runner is the Wi-Fi keeper too.** `looktap wifi --always` installs
  or updates the runner (`com.looktap.app`) and switches its new **Keep it on** on, the same switch its Troubleshoot
  card has; `--off` switches it off and leaves the app. Installing the runner replaces the old `com.looktap.wifi`
  app, keeping Wireless debugging kept on. With the setting looktap grants at install, the runner switches Wireless
  debugging itself, helper or not. Only adb's shell can switch Keep from outside the app.
- **The iPhone runner app has a Troubleshoot card too**: the link (USB, Wi-Fi or the CoreDevice tunnel, the last
  command's round trip, the routes that didn't answer), Restart the runner, Open Developer settings, and the
  `looktap who` / `release --all` commands for this phone when another UI test session holds it. A phone gets it with
  its next looktap command (the runner is rebuilt when its source changes).
- **Keep the screen on**, so a phone doesn't lock mid-command. Android (the runner app's card, and `looktap live`):
  Stay awake while plugged in (USB counts), and a 30-minute timeout unplugged, the phone's own timeout restored when
  it's switched off. iPhone (the runner's card): no auto-lock while the runner is in front, and a shortcut to Auto-Lock
  for a test of another app (iOS lets no app keep the screen on behind another).
- **`looktap live` has a Troubleshoot panel** (with Control) for a device that's slow or stuck, one without a picture
  too (click its name): the way to it, Wireless debugging and Keep it on for an Android phone, everything holding it,
  and Restart looktap's helper, Clear left-overs and Stop everything (after a second click). It works on a thread of
  its own, so the other devices' pictures don't stall while a stuck link is asked.
- **`who`** lists `looktap live` while it shows a device in the browser, and clears holds whose process is gone. A
  command on a slow link isn't taken for dead while one adb call blocks its heartbeat.

## 0.9.1

- **`ls` lists an Android app's own number keys again.** A rule for iOS 27's number-pad keyboard (ten digit keys and
  a text field on screen) also matched an Android app's keypad under its display field, a calculator say, and
  folded the keys into a "Keyboard" row an agent couldn't tap from. It now applies to iOS only.
- **looktap live draws a real iPhone's touches as they're sent**, not after the phone has done them and answered:
  looktap notes a touch in the activity log just before sending it (one append, nothing on the command's way), and
  the page follows the log the moment it changes instead of every half second. The dot now shows about 1–1.5 s
  sooner.

## 0.9.0

### Every device live in the browser

- **`looktap live` serves one web page with every running simulator, emulator and Android phone on it**, each in a
  phone's frame, showing its screen as it changes: watch an agent work on several devices at once. Chips take a
  device off the canvas, the zoom fits them to the window, and a device that starts later appears by itself. It runs
  until Ctrl+C, on the first free port from 4470 (or `--port`). No dependencies: Node's own http server.
  - **Android** plays the device's own H.264 (its `screenrecord`), cut into frames on the Mac and decoded by the
    browser (WebCodecs), at the phone's frame rate. The recorder is restarted every 3 minutes (its limit), with a blink.
  - **iOS simulator** sends a JPEG from the helper each time the screen changes (the helper's new `stream`), up to
    30 a second, while taps and reads carry on.
  - **A real iPhone or iPad on a cable** is video too: its screen feed (the Mac helper's new `--feed`, the capture
    device QuickTime uses), up to 30 frames a second. **On Wi-Fi** it is screenshots through its runner (whose
    `shot` takes a JPEG quality now), about 5 a second. Gestures on a real iPhone are sent when the mouse is
    released: a tap, a long press or a swipe.
  - No frame is written to disk anywhere.
- **The page drives the devices too**, once its Control switch is on: click to tap, hold to long-press, drag to move
  the finger as the mouse moves (the helpers' new `touch`: down, move, up), wheel to scroll, type to type, Home and
  Back under each phone. While it touches a device it holds that device's lease, so it and an agent don't act at
  once: the one who came second is told who has it.
- **This computer only by default.** A request must name the computer by a loopback address, and control must come
  from the page itself, so another web page can't watch or drive. `--host 0.0.0.0` shares it on your network,
  watch-only unless `--control`.

### The live page: what's happening, and buttons for it

- **Activity.** Every looktap command that touches a device is noted in `~/.looktap/activity.jsonl`: the command,
  the device, how long it took, whether it worked and why not, and where it came from (a terminal or agent, MCP, or
  the live page). Typed text is written only as its length. The file is cut to its newer half past 512 KB.
  `looktap live` follows it: an Activity panel lists the commands as they run, and each device shows its last one.
- **Buttons under each device:** Screenshot (full size, as `shot` takes it) and Record (the page's own video of the
  device) for anyone watching; with Control on, Rotate, Dark, Light, Text size, Touches and Open link, the looktap
  commands of those names, offered where the device can do them.
- **Stream numbers:** frames a second, picture size, data rate, and how far the page is behind this computer (each
  stream now carries a timestamp twice a second).
- **Details:** battery, temperature, Android's thermal status, free storage, and the front app's CPU and memory
  (Android and the simulator), read on a thread of their own every 10 s while open. For a real iPhone, its runner's
  expiry date, and whether it was paused on the phone.
- **Start and shut down simulators and emulators from the page** (with Control on): a Start picker lists the iOS
  simulators and Android emulators that are off and boots the chosen one headless (`looktap boot`, in a child
  process, so frames go on); Shut down under a simulator or emulator, on a second click, takes its lease first, so an
  agent mid-command isn't cut off. Both go in the activity log.
- **A real iPhone's touches are drawn on the page**: iOS lets nothing draw on the phone, so when an agent taps,
  presses or swipes it, the page plays the pointer, the swipe's trail and the glow over the phone's picture. The
  activity log now carries where a real iPhone's runner touched (`touch`: shares of the screen).
- **A real iPhone's runner is built for the team that last worked for that phone** (`~/.looktap/device/<udid>/team`),
  in every command, not only in `looktap live`: a phone registered with one team was rebuilt for the default team and
  failed. `LOOKTAP_TEAM` still wins.
- **The page's own touches show the pointer but not the glow** (with touches on): the glow says something automated
  is driving, and a person at the page is not. Android's helper takes `noGlow` per touch; the simulator's apps are
  told while the page holds the device (`com.looktap.touches.glow.off|on`).
- **An Android device that turns** (by the page, an agent or the app) has its stream restarted at the new shape:
  `screenrecord` keeps the size it started with, so the picture was letterboxed and the page's touches landed off.

### The runner app has a screen

- **Open "looktap runner" on the phone** and it shows what it is, the connected Mac and how (USB or Wi-Fi), the last
  command and the session's counts, when its build stops working and which team signed it, and its recent actions.
  It used to be a blank screen. The runner app now has a launch screen, so it fills the screen instead of being
  letterboxed.
- **Allow control** on that screen pauses looktap on the phone: reading the screen still works, actions are refused
  with a message saying where to turn it back on. **Stop the runner** ends it until the next command.
- The runner's `hello` now takes the Mac's name and the route, and answers with its build's expiry and the pause
  state. A new runner version: each phone builds it once.

### looktap runner for Android (opt-in)

- **`looktap runner install`** puts *looktap runner* on an Android phone: the iPhone runner app's screen (the
  connected computer, the last commands, recent actions) with **Allow control** and **Show touches** switches. It's
  the only thing besides `wifi --always` that installs an app on Android, and only on request; `runner remove` takes
  it off. Built like the Wi-Fi keeper (no Gradle), its icon the iPhone runner's.
- The helper keeps the activity and the switches (`native/android/src/com/looktap/Companion.java`) and talks to the
  app on 127.0.0.1:22089, answering only the app's uid (looked up in /proc/net/tcp). While paused it refuses all
  input (a lifted finger aside), the CLI refuses actions that go through adb, and the pause outlasts a helper restart
  (`/data/local/tmp/looktap-paused`).
- Show touches and `looktap touches on|off` are one setting: either side moves the other's switch.
- The iPhone runner app gets the same Show touches row, greyed out (iOS lets no app draw over another).

### A pointer where it taps

- **`touches on` draws a pointer on the device wherever a touch lands**: a dot while the finger is down, a fading
  trail behind a swipe, two dots for a pinch, and a ring that lingers after a quick tap, in looktap's accent colour.
  The inside edge of the screen glows while it's touching and fades about a second after. It's on the device's own
  screen, so `record`, `shot`, `burst` and a person watching see it; it takes no touches and isn't in what `ls`
  reads. `touches off` removes it; `touches` prints the state. Nothing is installed:
  - **Android** (emulators and phones, Android 10+): the helper draws it on a display layer of its own, for every
    app. Only looktap's touches are drawn, not a person's finger.
  - **iOS simulator:** a small library (`native/ios-touches`, built to `lib/assets/looktap-touches.dylib`) is loaded
    into every app started afterwards and draws inside it. The home screen restarts once so it and the system's
    alerts show touches too, which closes the apps. Restarting the simulator switches it off.
  - **A real iPhone:** iOS lets nothing draw over another app, so only an app built with
    `native/ios-touches/LooktapTouches.m` (one file, Debug builds) shows it, when `looktap launch` starts it with
    touches on. The device runner passes `LOOKTAP_TOUCHES=1` to the app, so the runner is rebuilt on the next
    command. Not yet tried on a physical iPhone.
- **`shot <name> --mark <label|@ref|x,y>`** draws the same pointer on a screenshot, where a tap on that label would
  land. It works on every device, an app you don't build on a real iPhone included.

### Fixed

- **Android: a gesture cut off before its up no longer blocks every touch after it.** The system kept that finger
  down and refused each new touch ("input injection failed"). The helper now cancels the old gesture and sends the
  touch again.

## 0.8.0

### A script that went off course

- **Chained commands stop at a failed action.** An agent often sends several looktap commands in one shell call, one
  per line or joined with `;`, and the shell runs each even after one fails. When the app had gone another way, each
  later command failed slowly against the wrong screen (minutes in all) or tapped something on it. Now, after an
  action fails (not found, ambiguous), the later actions and waits from the same script are skipped at once:
  `skipped: an earlier command in this script failed (looktap tap Checkout: not found: Checkout) …`. Reading the
  screen (`ls`, `shot`) and `launch` still run and lift the stop; a terminal is never stopped; failed checks
  (`expect`, `wait`) don't start it, so `expect X || looktap tap Y` works; `LOOKTAP_CONTINUE_AFTER_FAILURE=1` runs
  them anyway.
- **A failed `run` lists the steps it didn't reach** (`not run: 3. tap Internet · 4. wait Airplane`), after the
  failure and the screen, so the agent sends the steps that fit the screen instead of the old ones.

### Fixed on devices

- **Closing LogBox on a real iPhone** tapped the middle of the screen: React Native gives a screen-wide container a
  combined label that includes the toast's text, and that was taken for the toast. The smallest element saying it is
  the toast now.
- **An Android pinch holds both fingers still before lifting** (as `swipe` does), so nothing keeps zooming or sliding
  after the gesture. Checked in Google Maps: the point under the fingers stays put.
- `ls` no longer says `covered by ` with nothing after it when what covers a row isn't a listed row.

### Watches

- **Apple Watch simulators** are driven like iPhone simulators, by the same helper: `devices --all` lists them
  (watchOS), `boot` starts one, and `ls`, `tap`, `swipe`, `shot`, `record`, `launch`, `logs`, `location`, `push`,
  `perf`, `kill` and the rest work. Home is the Digital Crown (the watch face). Back taps the back button, else swipes
  in from the left edge. The watch takes no hardware keyboard, so `type` taps its own keyboard's keys (letters and
  spaces), and `key delete|space|return` tap its keys and Done. An app whose root reports no children (watchOS
  Calculator) is read by hit-testing the screen. What the simulator refuses (appearance, text size, the status bar,
  paste, Face ID, rotation) fails at once with the reason.
- **Wear OS watches** are their own kind in `capabilities` (no rotation or fingerprint; an idle watch dims). Commands
  that act on the screen wake a dimmed watch first, and an empty `ls` says it has dimmed.
- The capability table has an Apple Watch simulator and a Wear OS watch column.

### A stuck adb, raw adb, and several agents on one device

From a day of testing on a Samsung over a USB hub and an iPhone X, with more than one agent session attached.

- **No adb call can hang.** Every adb call has a timeout (15 s, `LOOKTAP_ADB_TIMEOUT`) and is killed when it runs out.
  A call that ran out of time is an error naming the layer that failed (the adb server, the USB link, the device), never
  an empty answer: `launch` no longer reports a stuck phone as "no launchable activity … is it installed?".
- **A health probe before each device command** (`adb devices -l` and a timed `shell echo ok`, cached 10 s across
  processes): `ok`, `slow` (over 3 s: a warning), `unresponsive`, `unauthorized`, `offline`, or `adb-server-hung` when
  `adb devices` itself doesn't answer. Each fails at once with what to do.
- **`doctor -d <serial>`** on Android now shows the adb server (version, pid, uptime), every adb process on the
  computer and how long it has run, the probe and round-trip time, the USB port path with a warning for hubs
  (`2-1.1.1`: two), the `adb reverse` rules, the lock screen, and whether `--app` is installed, then the recovery
  steps in order. **`--fix`** restarts the adb server after listing every session and stream it will cut off and
  asking (`--yes` doesn't ask), warns looktap holders, and puts the reverse rules back.
- **The helper says why it didn't start**: the forward or the copy failed (adb's words), it crashed (its exception
  from the log), or it runs but doesn't answer; with the command that failed.
- **`launch`** falls back to `monkey -p <app> -c LAUNCHER 1` when the launcher activity doesn't resolve, after checking
  the app is installed.
- **New commands:** `reverse <port>[:<port>]` / `--list` / `remove`, `metro` (Metro answering, the reverse rule, and
  the device reaching it), `ps <app>` (pid, uptime, in front), `who [device]`, `release <device> [--force]`.
  `install` prints the version code and how long it took. `terminate` is `stop` and `screenshot` is `shot`; an
  unknown command suggests the one meant (`logcat` → `logs`).
- **`logs`**: `--buffer main|system|crash|events|all`, `--tag`, `--clear` (`logcat -c`), and `--follow --file <f>`. An
  empty answer is checked against the device's clock, with a warning when its newest log line is hours old. A
  `--follow` capture cut off by an adb restart attaches again and records the gap and who restarted adb, instead of
  ending with code 137.
- **Leases.** A command that changes a device holds it alone while it runs; another waits up to `--busy-wait` (10 s),
  then fails with `device busy: <owner> running "<command>" for 2m14s`. Reads, screenshots and log streams share it.
  Leases live in `~/.looktap/leases`, beat every 5 s, and are dead after 30 s of silence or when their process is gone.
- **`location` and `route` on an Android phone** warn when Play services' fused location reports the phone's own
  position alongside the simulated one: a fresh fix, not marked mock, over 100 m away (a stale fix doesn't count). On
  a Samsung (Android 16) it showed the real position 900 km off seconds after the mock was set: turn off Google
  Location Accuracy while testing.
- **A real iPhone's `kill`** sends the pid as an archived NSNumber. As a raw int32 the service mishandled it, dropped its
  connections (looktap's runner went with them) and the app kept running.
- **`logs --follow` on a real iPhone** reports the app starting and ending from its pid (asked every 3 s), not only
  when it logs a line.
- **`devices` says Wear OS for a Wear OS emulator too** (`form: watch`), not only for a watch over Wi-Fi.
- The app last seen in front stops counting after an hour: a reused emulator serial no longer warns that an app
  from a month ago "is no longer running".


From the notes of a device-testing session of a React Native app's location and geofence features (an Android 16
phone over USB, an iOS 16 iPhone through lockdown).

### Added

- **`looktap route`** moves the device instead of putting it at a point: a fix every `--step` along a line from
  `--from <lat,lon>`, `--from-current` or `--offset-from-pref <app>:<latKey>,<lonKey>` (a place the app saved), at
  `--bearing`/`--distance`/`--speed`, or along a `--gpx` track at its own pace (`--speed-scale`), then held still for
  `--then-still`. It runs in the foreground or with `--background` (`route status`, `route stop`), and prints distance
  and time, never coordinates. iOS simulator: `simctl location start`, waypoints on stdin; iPhone on iOS 16 or older:
  the developer image, a fix at a time; Android 12+: the shell's `gps` and `network` test providers, set up by looktap
  (mock locations allowed for the shell, each add checked before use, since one that hasn't taken fails as "gps
  provider is not a test provider"), so the fused provider and Play services' geofencing see the fixes. Android 16's
  shell can't put speed or bearing on a fix; `capabilities` says so.
- **`looktap kill <app>`** ends an app as the system does under memory pressure (Home, then Android `am kill`, retried
  while the system re-ranks the app, or SIGKILL through `run-as`; iOS SIGKILL, as jetsam sends). Unlike `stop`, which
  on Android is a force-stop that removes the app's geofences, alarms and jobs, what it registered survives.
  **`looktap background <app>`** sends it to the background and checks it's still running.
- **`looktap prefs <app> [key …]`** prints an app's UserDefaults (iOS simulator; a real iPhone's development builds,
  over house_arrest) or SharedPreferences (Android debuggable builds, through `run-as`; `--file` picks the file) as
  `key = value`. Values whose keys look like coordinates, a `lat,lon` pair in a string or coordinates inside JSON are
  redacted by default; `--redact` names more keys. `--json` for scripts; a key asked for that isn't set exits 1.
- **`looktap logs --follow`** streams the app's log until Ctrl+C or `--for`, with its process starting and ending as
  events: `── app relaunched in the background, pid 4388 (broadcast GeofenceReceiver)`. Android follows the app's uid
  and reads why ActivityManager started it; iOS reports a new pid. **`looktap logs mark [name]`** and `--since <name>`
  read only what came after a marker (for `crashes` too).
- **`looktap geofences <app>`** (Android): whether Play services is geofencing for the app (its location request on
  the app's behalf, and when that was added or removed), each geofence's id, radius and transitions where the Play
  services build lists them, and AOSP proximity alerts. No coordinates. iOS can't show an app's monitored regions:
  `capabilities` and the skill give the recipe.
- **`looktap battery <app> [--reset|--restore]`** (Android): batterystats for the app; `--reset` also makes a phone on
  USB count as unplugged so the stats build up. **`looktap network <app> [--for 60s]`** (Android): what the app sent
  and received, and in how many bursts, to check upload batching.
- **`looktap value <label>`** prints an element's value alone (a switch: 1 or 0), for scripts. A label with no value
  of its own reads the switch in its row (Android settings rows), and `expect "<label>" = 1` does the same.
- **`looktap dismiss logbox --until-gone`** closes React Native's LogBox toast again each time it comes back, until it
  stays gone for a second.
- The skill has a new reference, `location.md`: moving the device, `kill` versus `stop`, and reading what happened.

### Changed

- `skill --install` says the references went in too (`SKILL.md + 5 references` for each agent), so an install of
  the split skill no longer looks like one of the old single file.
- **A label that names one control beats the groups around it.** On iOS a group's label is its children's labels run
  together, so `tap "Driving, On"` used to be ambiguous with three groups and the switch. Now one button, switch or cell
  matching exactly or by prefix wins over containers that only contain the text; two or more controls are still
  ambiguous. A switch also answers to its spoken name (`"<label>, On"`).
- **`tap` on an element React Native's LogBox toast covers closes the toast first**, finds the target again and taps
  it, with a note. `tapxy` in the toast's invisible container (a tab bar under it) does the same. The skill now has a
  section on React Native development builds, with `"dismissLogBox": true` up front.
- **Android debug builds and Metro:** with Metro running on the Mac, `launch` runs `adb reverse tcp:8081` first, and
  `launch --ls` prints "bundle loading from Metro…" and waits through the splash screen (up to 120 s, or `--wait`);
  `launch --until` waits as long.
- **`location` prints `location set`**, never the coordinates, and a failure prints `failed: <reason>` with any
  coordinate-like number taken out. Android phones (12+) can now be given a location, through the same test
  providers as `route`; `location clear` and `route stop` remove them and give the shell back its mock-location setting.
- **`devices` asks every dump that can say an Android device is locked** (makers word it differently) and shows
  `screen off` for a device asleep.
- **`logs` on a real iPhone** notes when a development build's own code has logged nothing: Swift's `print()` never
  reaches a device's log, only `NSLog` and `os_log`/`Logger` do (in the debugging reference too).

## 0.7.7

### Added

- **`looktap notifications [app]`** says what notifications the device holds, newest first: app, title, body, when.
  `--until "<text>"` waits until one has the text (up to `--wait`, default 30 s), so a flow can check that a push or
  a reminder arrived; `--json` gives every field. All four kinds of device: the iOS simulator is read from the files
  SpringBoard keeps Notification Center in (with the full push payload), Android from `dumpsys notification`
  (ongoing ones such as charging only with `--all`), and a real iPhone off its screen, pulling Notification Center
  down for a moment and back up. A real iPhone that's out of storage now says so when the runner can't install,
  instead of "Failed to stream the app asset".
- **`looktap wifi`** takes an Android phone off its cable: with it plugged in, it turns on Wireless debugging
  (Android 11+) and waits until adb reaches it over the network (about 4 s), or on older Android (or with `--tcpip`)
  runs `adb tcpip 5555` and connects. `-d <USB serial>` still finds the phone once it's unplugged.
  **`looktap pair <code> [host:port]`** pairs with a phone that never had a cable, using the code from
  "Pair device with pairing code"; looktap finds the phone on the network itself. `devices` now says when a phone's
  Wi-Fi connection dropped (Wireless debugging goes off when the phone restarts), and what to do.
  **`looktap wifi --always`** (Android 11+, opt-in) installs looktap's Wi-Fi keeper, a 13 KB app with no screen that
  turns Wireless debugging back on after each restart and whenever the phone joins Wi-Fi; `wifi --off` removes it.
  It isn't in the npm package: `--always` downloads it from the GitHub release GitHub Actions builds and signs
  (`keeper-v5`), with a key made for that build and then deleted.
  It's installed only when asked: `wifi` and `pair` mention it, nothing installs it on its own.
- **`ls` says what's partly hidden.** A row that something listed is drawn over, or that runs past the screen's
  edge, says how much after it: `[56% covered by @16 @17 @18]`, `[30% off screen]` (`covered`, `coveredBy` and
  `offScreen` in `--json`). A list row half under a tab bar, or a toast over a button, now shows without comparing
  frames by hand or taking a screenshot. `ls --covered` lists only those rows. It's the same "what's on top" that
  `tap` aims around.
- **`launch --until "<text>"`** launches the app, then waits until the text is on screen (up to `--wait`, default
  30 s): past a splash screen, or a React Native debug build loading its bundle from Metro, in one call. After
  `launch --ls` alone, a screen of a few rows with nothing to tap gets a note that it may still be loading.
- **`--duration <ms>`** on `swipe` and `longpress`, the same as their trailing `ms` argument (`800`, `800ms`,
  `0.8s`): the name people and agents reach for first.

### Changed

- **An unknown option is an error (a behaviour change).** looktap used to drop an option it didn't know and exit 0, so
  `swipe 192 600 192 300 --duration 800` ran at the default speed with no word about it. It now exits 2 with
  `unknown option --duration for swipe; usage: swipe <x1> <y1> <x2> <y2> [ms]`. Text that starts with `-` goes after
  `--` (`type -- -5`); `codegen` writes flow steps that way. A saved flow or CI script with a leftover or misspelled
  flag used to pass and now fails: take the flag out. Over MCP, text that starts with `-` is passed after `--` for you.

### Fixed

- **Android: what's drawn on top is known.** The helper lists each element's children in the order they're drawn
  (elevation, React Native's `zIndex`) instead of their layout order, so a dialog drawn over a bottom sheet counts as
  on top of it. `tap` aimed around the wrong element on such screens.

## 0.7.6

### Added

- **iPhones on iOS 16 and older, with Xcode 27.** Xcode 27 dropped them (it lists one without a UDID, and
  `devicectl` and `xcodebuild` can't reach it), so looktap now does Xcode's part itself through the phone's lockdown
  services, in Node with no new dependency: `setup` turns Developer Mode on (AMFI: the phone restarts and looktap
  answers the prompt) when the phone has no passcode, and otherwise makes its switch appear in Settings; it mounts
  the developer disk image (downloaded once when Xcode has none), installs apps through `installation_proxy` (over
  AFC), and starts the runner over `testmanagerd` (DTX, as `xcodebuild test` does) instead of `xcodebuild`. The runner is
  built for any iPhone and patched to start on the older iOS (Xcode 27's test host asks for iOS 17). `devices` lists
  such a phone as `iOS 16.x (through lockdown)` instead of leaving it out, and `doctor -d` checks Developer Mode and
  the image. Tested on an iPhone X on iOS 16.7.
- **`location` and `crashes` on those iPhones:** the developer image's simulated location, and the phone's crash
  reports (crashreportcopymobile), each summarised with the full report saved.
- **The runner has an icon and a name.** The XCUITest runner app on a real iPhone showed a blank icon named
  "LooktapRunner-Runner"; it now shows the looktap mark (white on teal) as "looktap runner". Xcode's runner template
  has neither, so looktap sets them in the built app and signs it again (`swift scripts/runner-icon.swift` redraws
  the PNGs).
- **A failure shows the screen.** When a label or `@ref` isn't there, a label is ambiguous or an `expect` doesn't
  hold (a `run` step's too, and over MCP), the error is followed by the screen as it is, with fresh `@ref`s: an agent
  fixes the step from that output instead of spending a call on `ls`.
- **`run --ls`** prints the screen the steps ended on, once it holds still.
- **The skill is split: a short `SKILL.md` and `references/`.** `SKILL.md` (227 lines, was 556) holds the loop, how
  to spend calls, navigating, targeting, the common commands and the rules; every command and option, flows,
  devices and debugging moved to `references/*.md`, which an agent reads only when the task needs them.
  `skill --install` copies them beside each agent's `SKILL.md` (replacing an older install's), and
  `looktap skill <name>` prints one, for an agent that can't open the installed files.
- **The skill says how to spend calls:** one action per call (with `--ls`) on a screen not yet read, one `run` for
  screens already read, never looktap commands chained with `;` in the shell.

### Changed

- The real-device runner now builds for iOS 16 and later (was 17), so it is rebuilt once.
- **A command that names no device uses the one the last command used**, for 10 minutes and while it's still up,
  instead of listing devices each time (0.3-0.5 s a command). `boot` and `-d` set it. Two devices driven at once
  each need `-d` on every command.

## 0.7.5

### Added

- **A real iPhone on Wi-Fi is reached through the CoreDevice tunnel too.** That's how Xcode itself reaches a phone
  on Wi-Fi, and what starts the runner, while usbmuxd's own Wi-Fi route can be blocked on the same network. Each
  command tries USB, then the tunnel, then usbmuxd's Wi-Fi, and plugging in a cable moves an MCP session or a `run`
  script onto USB at the next command, with no `teardown`.
- **`doctor -d <device>`: the way to one device, step by step.** For a real iPhone: pairing, Developer Mode, the
  CoreDevice tunnel, usbmuxd, the lock screen, which routes the runner answers on (and which one commands use), and
  the signing team. For Android: adb's state, USB or Wi-Fi, and the lock screen. Plain `doctor` names each real
  iPhone it can check.
- **`logs` on a real iPhone.** It reads the phone's live log through lockdown's syslog relay (as Console.app does,
  over USB or Wi-Fi, with no new dependency). The phone keeps no history looktap can read, so the first `logs` or
  `launch` starts collecting in the background, until 30 minutes after the last one, and `logs` reads from that
  with the usual `--errors`, `--grep`, `--since` and `--all`. `teardown` stops it.
- **`launch --resume` on a real iPhone** brings the app forward as it was (XCUITest's `activate`), instead of
  saying it can't.
- **`--wait-unlock <seconds>`** (or `"waitUnlock"` in the config, `LOOKTAP_WAIT_UNLOCK`): a command the lock screen
  stops waits up to that long for someone to unlock the device, then runs. `devices` shows `locked` up front, for
  real iPhones and Android devices.
- **`wait --settle [--for 1s]`: until the screen holds still**, its elements and its picture both, for web pages
  and canvases that have no labels to wait for. Small screenshots are compared, so a blinking caret doesn't count
  as change, and a blank picture (a web view still loading) never counts as settled.
- **`pause <seconds>`**, a fixed wait for flows, for what has nothing to wait on.
- **`handoff <message> [--until <label>] [--gone]`: the person's turn in a flow** (a consent screen, a second
  factor). The message goes to the terminal at once, even inside `test`, and to a macOS notification; then it
  waits until the label is on screen (or gone), up to 5 minutes or `--wait`, or until Enter without `--until`.
- **`dismiss logbox`** closes React Native's LogBox toast, and `"dismissLogBox": true` in the config (or
  `LOOKTAP_DISMISS_LOGBOX=1`) closes it before every `tap`, `longpress` and `tapxy`, instead of a `tapxy` on its ×.
- **`shot --points`**: one pixel per iOS point or Android dp, so a spot picked in the image is `tapxy`'s `x y`.
- **MCP:** the `wait` tool takes `settle`.

### Changed

- **A runner that is up on a real iPhone but out of reach fails in about 20 s, saying why**, instead of after 3
  minutes with "the runner did not answer": what each route answered, and what to do (a cable; client isolation,
  a VPN or a firewall on Wi-Fi). The runner keeps running, so a cable plugged in afterwards reaches it at once. A
  runner the Mac reaches but that doesn't answer (stuck in an earlier call) is told apart from one out of reach: it
  is started afresh, and `doctor -d` says so, instead of blaming the network.
- **`launch` on a locked iPhone says so at once.** XCUITest's launch waited out its whole minute on the lock
  screen, and left the runner stuck; it's checked first now, so `--wait-unlock` applies.
- **`install` failures say why.** A real iPhone's carry devicectl's own reason (an iPhone with too little storage
  says how much it needs and has); Android's read adb's error, which goes to stderr and was missed, and say what to
  do for the usual codes (`INSTALL_FAILED_VERSION_DOWNGRADE` and a signature mismatch: uninstall first; full
  storage, wrong ABI, a test-only APK, a declined install prompt).
- **`doctor` counts an outdated agent skill only for the agent running it** (Claude Code, Gemini CLI). Old copies
  for other agents get a note rather than a failure, and an agent with no copy at all is named.

## 0.7.4

### Changed

- **One line for what looktap is: let your AI agent see, use and control the apps on your phone.** It reads the
  screen as text and taps by label, on iPhone and Android devices, and what worked then becomes a script or a test
  your CI runs. The README, website, docs, agent skill, npm packages, MCP server and Claude Code plugin all say so,
  and that it works on any app on the device, not only the one being built.
- **Docs: a Tests & automation page.** Test flows in CI, recording a flow with `codegen`, screenshot sweeps and the
  same screen on several devices move out of Examples into their own page, and the sidebar now reads Start, Agents,
  Automation, Reference, Project. Automation is in the site's top nav.
- **The share image** carries the new line.
- **`@looktap/mcp` 0.7.1**: the same description and README wording. No code changes.

### Fixed

- **Website: the landing page's structured data (JSON-LD) parses.** A stray quote made it invalid, so search
  engines couldn't read it.

## 0.7.3

### Added

- **`paste <text>`: paste through a clipboard that's checked first.** It puts the text on the device's clipboard,
  reads it back, and only then pastes. On Xcode 27 the simulator's clipboard mirrors the Mac's, and the mirror wins
  over `simctl pbcopy`: an agent pasting that way got an old code from the Mac's clipboard instead. `paste` goes
  through the Mac's clipboard when it must, puts back the text it held, and exits 1 when the clipboard won't take
  the text. Android sets the clipboard through its helper. Not on a real iPhone.
- **`code <digits>`: one-time codes into their row of boxes.** It finds the row (four or more small fields side by
  side), taps only the first box and types the digits one at a time, pausing while the boxes move focus along
  (tapping every box too put digits a box off). Then it checks every box, and if they don't hold the code, it taps
  each box before its digit, then pastes the code. It exits 1 listing what each box holds, or if any other field
  changed. Boxes a narrow screen wraps onto a second line count, and a box under the keyboard's Previous/Next bar
  is scrolled clear rather than tapped through.

### Fixed

- **iOS simulator: `fill` no longer empties a field it had filled.** In a web view the page scrolls the focused
  field clear of the keyboard, so the read-back looked where the field had been, found nothing, and fell back to
  pasting, which emptied the field and then pasted whatever the clipboard held (nothing, or an old clipboard). A
  password field came out empty or short with only a warning. The field is now found again wherever it moved, and
  the clipboard is checked before anything is pasted.
- **`fill` fails when the field doesn't hold the text**, on every platform, instead of warning. It retypes key by key
  first, and on the iOS simulator then pastes. A password field is checked by its length (`holds 6 characters`).
- **A form's label over its own field (both "Email") names the field**, instead of being ambiguous: when all but one
  of the places a label is in are plain text, `tap` and `fill` take the other one.
- **`ls` lists unlabelled text fields**, as it does unlabelled buttons: code boxes often have no label.
- **Android: an unlabelled field's text is its value.** A field with no hint or content description showed what was
  typed in it as its label, so it couldn't be read back.
- **Android: `fill` clears the field it tapped.** The helper cleared whichever field had focus once there was one,
  which could still be the field focused before the tap.
- **`launch` fails when the app exits at once**, naming `looktap crashes <app>`, instead of returning as if it had
  started; an app that dies just after `launch` returns is named by the next `ls`.
- **iOS 27's number pad counts as a keyboard.** Its keys have no identifiers, so `hidekb` said "no keyboard" while
  it covered the bottom of the screen, and `ls` listed its keys as buttons. Ten digit keys with a text field on
  screen are a keyboard now (an app's own PIN pad shows dots, not a field, so it stays listed).
- **`shot` takes an absolute path**, instead of putting it under the output folder.

## 0.7.2

### Added

- **`fold closed|half|open`: the iPhone Duo simulator folds.** Xcode 27.1's iPhone Duo has two screens, an outer one
  shown closed and an inner one shown open. `fold` sends what Device Hub's fold buttons do (the hinge angle, as a
  vendor-defined HID report through dtuhidd), and waits until the device shows the screen it lights. Without an
  argument it prints which screen is in use. `--ls` works on it.

### Fixed

- **iOS simulator: `ls`, taps, screenshots and recordings on the iPhone Duo.** They all went to the outer screen
  (screenshots were black, as it's off while the device is open), and the inner screen's elements were cut off at
  the outer one's size. looktap asks `devicectl` which screen is lit (CoreSimulator doesn't say) and the helper
  reads, touches and captures that one, turned as the user sees it: the inner screen is mounted sideways.
- **iOS simulator: `rotate` turns the iPhone Duo.** It ignores the orientation event other simulators take; it now
  gets the one Device Hub's rotate button sends, and `rotate` waits for its turn through `devicectl`.
- **iOS simulator: `launch` of an app that isn't installed says so**, instead of printing simctl's error. Some
  runtimes ship without Maps, Photos and the like (the iPhone Duo's iOS 27.1 has Safari and Settings).

## 0.7.1

### Fixed

- **iOS simulator: Xcode 27.1 works.** It moved SimulatorKit from `Developer/Library/PrivateFrameworks` to
  `Contents/SharedFrameworks`, and the helper stopped at start with *SimulatorKit not found*, so no command that
  reads or touches the screen ran. The helper looks in both places, and only the indigo input of Xcode 26 and older
  needs SimulatorKit at all. `doctor` checks both places, and skips the check where input goes through dtuhidd.
- **`boot --window` on Xcode 27.1 opens Device Hub**, which replaces the Simulator app there, and `devices` and `boot`
  report a simulator's window while Device Hub is open. Device Hub shows one device at a time and can't be told which
  from outside, so `boot` says to pick it there.
- **Real iPhone: `scrollto` stops at its target and at the end of the list.** A list can still be moving when it's
  read after a swipe: the target was missing from that read and the next swipe carried it off the top, and a bounce
  at the end looked like more list, so it swiped 15 times. A second read now checks the list has stopped, and waits
  for it if it hasn't.
- **Real iPhone: `home` reaches the home screen when iOS ignores the Home press.** XCTest's Home press stopped
  working on an iPhone 14 Pro (iOS 26.0) with no error, over USB and Wi-Fi alike; the runner now brings the home screen
  forward itself when an app is still in front a second later.
- **`push` explains iOS 27's refusal.** iOS 27 won't deliver a push to an app that hasn't been allowed notifications
  (iOS 26 delivered it anyway); `push` now says so instead of printing simctl's error.

## 0.7.0

### Fixed

- **Android: `--ls` (and `wait`, `tap`, `scrollto`) could read the screen an app had just left.** The helper's node
  cache can lag behind an app (seen after a React Navigation screen change in a React Native app). A screen that
  still looks as it did before the action is now confirmed with a read from the app itself (only then, since that
  read costs ~0.2 s), and polling loops (`wait`, `expect`, a `tap` lookup) read fresh at most once a second after a
  miss.
- **`tap` aims at a part of the target nothing covers.** A toast over part of a button took the tap with no warning:
  the toast's labelled row is smaller than the card that's drawn and takes touches. The tap now goes to the middle of
  the largest uncovered part, counting the whole card, and warns when nothing is left clear. React Native's LogBox
  toast blocks taps across the bottom of the screen (a whole tab bar), so there `tap` warns and prints the `tapxy`
  for its ×.
- **One label in two separate places is ambiguous**, with or without `--exact` (a heading and a tab, both "Library"),
  instead of tapping the first. The error lists both, to choose by `@ref`. Label matching ignores whitespace
  differences (no-break spaces).
- **Android text fields are named by their label or hint, with what's typed as their value**, as on iOS: `ls` lists
  the field rather than a container with the same label, and `fill`, `expect` and `tap` find a field by its hint once
  it holds text.
- **Android `fill` reads the field back.** It waits for the field to hold still before typing (a React Native field
  echoing its clear could wipe the first keys), types again key by key on a mismatch, and exits 1 naming what the field
  holds if a character is still missing. Formatting the field adds (spaces, currency, capitals) still passes.
- **Android `hidekb` takes focus from the field**, so validate-on-blur forms show their errors, as on iOS.

- **`scrollto` swipes above the keyboard.** With the keyboard up its swipes started on the keys, which glide-typed
  into the focused field instead of scrolling. It now swipes in the part of the screen the keyboard leaves, counts
  only what's above the keyboard as found, and stops with a message when the keyboard leaves no room.

- **The crash warning after an action no longer misses a crash caught mid-way.** When the system's "keeps stopping"
  / "isn't responding" dialog about the app is already up but its process hasn't ended yet, the action still warns
  that the app is no longer running (and `test` fails the flow).

### Added

- **The skill installs for every coding agent, not just Claude Code.** `looktap skill --install` finds the agents on
  the machine (Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, OpenCode, Antigravity, Kiro, Grok Build,
  Hermes, Pi, Mistral Vibe, Qoder, Rovo Dev, Trae) and writes the skill into each one's skills folder, with the
  frontmatter that agent accepts. `--agents` picks them, `--project` writes into the repo for the team,
  `--list` shows what's installed where, `--uninstall` takes it out. Each copy carries looktap's version, and
  `doctor` says when one is out of date. Claude Code's folder follows `CLAUDE_CONFIG_DIR`, and Claude Code is
  skipped when it already has the looktap plugin.
- `launch --resume` brings a running app back to the front as it was, without restarting it (simulators and
  Android).
- `ls`, and a `tap` that can't find its target, say when a system "isn't responding" / "keeps stopping"
  dialog is on screen. `ls` also notes React Native's LogBox toast, which blocks taps around it.
- The skill has a "Navigating an app" section: check each screen change, what a tap that changed nothing means,
  the keyboard, tab bars, getting back, frozen apps.
- `ls --all` folds a react-native-svg drawing into one row: `SvgView … (svg, 9 shapes)`.
- `textsize` and `appearance` note when Android restarted the app in front for the change (refs are stale).
- `shot` prints how the image maps to the screen on stderr: `216x384 px = 360x640 dp: tapxy x y = image x y × 1.667`.

### Changed

- **@looktap/mcp 0.7.0** requires `@looktap/cli` 0.7.0, so MCP clients holding a cached older pair get the new
  `fill`, `hide_keyboard` and `scroll_to` behaviour. `server.json` is updated to match.

## 0.6.1

### Added
- **MCP: a `perf` tool.** CPU, memory and threads, or with `frames: true` the frames and jank since the last call, and
  `for: <seconds>` to sample. It was reachable through the general `looktap` tool; as its own tool, clients show it to
  the model by name. The server's instructions now say to measure with it rather than guess.
- **`@looktap/mcp` 0.6.1** requires `@looktap/cli` 0.6.1, so an MCP client that cached an older pair picks up `perf`.

### Changed
- The website's address is https://lakpriya.com/looktap/ everywhere: the package pages, the MCP registry entry, the
  Claude plugin, the README, and the site's own canonical and preview links (the old address redirects there).

## 0.6.0

### Added
- **`perf [app]`** reads the app's CPU (100% is one core), memory and threads. On the iOS simulator it reads the
  memory footprint Xcode's gauge shows and its peak, from the Mac's own tools; on Android PSS, RSS, Java and native
  heap. On a real iPhone it reads CPU, footprint and threads through Instruments' Activity Monitor (`xcrun xctrace`,
  part of Xcode): 10–25 s a reading. `--for 10s` takes a reading each second (a real iPhone: about every 8 s), then
  prints the average and maximum. `--json` for scripts.
- **`perf --frames`**: frames since the last call, the janky share and p50–p99 frame time. Android reads the app's
  own render times and why frames were late (slow UI thread, missed deadline, input latency). The iOS simulator
  counts frames as its screen shows them: the helper watches the framebuffer, snapped to the 60 Hz display, and adds
  fps while moving and the longest stall (Instruments' Animation Hitches doesn't support the simulator). A real
  iPhone does the same from its USB screen feed (the capture device QuickTime uses), compared frame by frame;
  refreshes the feed itself skipped are reported as unknown.
- **`launch --time`** times a cold start, from the start command (after the old copy is stopped) until the app is in
  front and until its first screen settled. Android adds the system's own `TotalTime`. When screen reads are slow
  (right after a launch they can take a second), it says how much sooner the screen may have settled.

- **An Android phone on both USB and Wi-Fi is one phone.** adb lists it twice, so `devices` showed two rows and
  every command without `-d` stopped with "2 android devices". Now it's one row (`USB + Wi-Fi`), commands drive it
  over USB, and `-d` with the Wi-Fi id still picks Wi-Fi. `--json` keeps that id as `wifiId`.

### Fixed
- **Android: a phone that was unplugged (or lost its Wi-Fi connection) read as "app is not installed"** or "not
  running", because adb's "device not found" came back as an empty answer. Every Android command now says the device
  isn't connected any more.

### Changed
- iOS simulator `launch` stops the old copy first, then starts the app (it was one `simctl` call).

## 0.5.1

### Added
- **`apps [filter] [--all] [--json]`** lists the installed apps: id, name (iOS) and version, with `--all` the system's
  own apps too. A filter matches part of the id or name and exits 1 when nothing matches, so `looktap apps com.example`
  answers "is it installed?" without `simctl listapps` or `pm list packages`.
- **`app [app] --paths`** prints where the app's files are. iOS simulator: its bundle, data folder and app groups, as
  paths on the Mac. Android: its APKs and data folder, and whether `run-as` can read it (debuggable builds only).

### Fixed
- **`boot` waits for a simulator or emulator that's still starting** instead of returning at once or starting a second
  copy: an emulator adb still lists offline, one whose Android hasn't finished booting, a simulator still booting.
- **`devices` lists a starting emulator as starting,** not as an offline phone to reconnect.
- **iOS: web pages could be missing from `ls`.** Web content is drawn by another process, and looktap hit-tested only
  three points down the middle of the screen to decide whether to look for it. A short page whose content sat near the
  top or to one side wasn't seen at all, and a field on it read back empty. The check now also probes a sparse
  grid, counting only content another process draws, so the full scan still runs only for web pages and sheets:
  other screens cost a few milliseconds more per read.
- **iOS simulator: `fill` could lose text in a web field.** WebKit drops keys typed while it applies an autocorrection,
  so `sam_kim@example.com` could end up as `sam_kim`. `fill` now reads the field back and, if it doesn't hold the text,
  pastes it instead, then empties the clipboard again.

## 0.5.0

### Added
- **`expect`** checks the screen: `expect "Welcome"` (on screen), `expect "Email" = sam@example.com` (its value),
  `expect "Error" --gone`. It waits up to `--wait` (3 s) for it to come true, and fails with exit 1 and what's
  there instead: `expect failed: "Email" is "sam@example.com", expected "kim@example.com"`.
- **`test <flow|dir> …`** runs flow files (`run` scripts, one step per line) as tests: a line per flow and the totals,
  exit 1 if any fails. A failed flow prints its output and leaves `error.txt`, `output.txt`, `screen.txt`,
  `screen.png`, and the app's error logs and crashes in `<out>/failures/<flow>/`. An app that dies during a flow fails
  it. `--junit <file>` writes a JUnit XML report for CI. The README has GitHub Actions jobs for iOS and Android.

- **`codegen <flow-file> [app]`** (Android) records a flow while you use the phone: it restarts the app, then saves
  each touch as the step that replays it — a tap by label (or `tapxy` where no label leads back), one `fill` per field
  with its final text, `scrollto` for a scroll that brought a row into view, `longpress`, `zoom`, and the navigation
  bar's or gesture navigation's `back` and `home`. Commands typed while it records (`expect …`) are run and saved;
  `undo` drops the last step. Text typed into a password field is saved as `${NAME}`, read from the environment.
  `LOOKTAP_DEBUG=1` prints each touch it sees.
- Flow files run by `test` can read environment variables: `${NAME}` (not inside single quotes).
- The Android helper reports which nodes are clickable, editable or password fields, a field's hint, and the
  on-screen windows (`codegen` uses them).

### Fixed
- `ls` after `stop` no longer warns that the stopped app is no longer running.
- **Android `launch` could come back on another app's screen:** a screen from another package left in the app's task
  (Settings' search is one) came back on top after the restart. The app now starts in a fresh task.

## 0.4.1

### Added
- **Android `ls` shows a switch's or checkbox's state** as `= 1` (on) or `= 0` (off), as iOS does.

### Changed
- **`scrollto` is about twice as fast:** each swipe holds still for a moment before lifting, so the list stops where
  the finger did and one read shows it, instead of waiting for a fling to coast to a stop. Settings' Developer row on
  a real iPhone: 13–21 s, now about 6.5 s; About phone on a Samsung Galaxy A06: 6.3 s, now 3.2 s. Android falls back
  to waiting when its helper isn't running (`input swipe` can't hold).
- Screen reads after an action start at least 150 ms apart rather than sleeping 150 ms after each, which on a real
  device (~0.4 s a read) was dead time; the screen read before an action doubles as the first look for its target.
- `fill` on iOS waits at most half a second for the keyboard to show, however slow each check is: with a keyboard
  XCUITest can't see (a third-party one), it used to wait ~2.4 s on a real iPhone before typing.

### Fixed
- **A command could hang forever after a helper call timed out** (seen once on a busy Android phone: `back` went back
  and never returned). The timed-out connection stayed open and kept the process alive; it is now closed.
- **Actions with `--ls` (and every MCP action) waited the full 2.5 s on iOS 26 screens with grouped lists:** their
  section backgrounds overhang both screen edges, which read as a screen still sliding in. On a real iPhone,
  `tap --ls` took 4.4 s, now 2.9 s; on the simulator, 2.0–2.5 s, now 1.5 s.
- An unplugged Android device is reported as not connected, not as a leftover Appium session.

### Benchmark
- **Real phones:** the benchmark now also runs on a real iPhone and a real Android phone over USB, with the same steps
  and rules. `bench/results/ios-device.md` (iPhone 14 Pro, iOS 26.0) and `bench/results/android-device.md` (Samsung
  Galaxy A06, Android 16) hold the results; `BENCHMARK.md`, the README and the website summarise them, including
  where looktap is slower.
  - On a real iPhone the oracle reads the phone's screen over the USB cable (the capture device QuickTime records
    from) with Apple's text recognition (`bench/eye/eye.swift`), and resets use `xcrun devicectl`: nothing shared with
    the tools under test.
  - A phone isn't rebooted between tools (it would stop at its passcode). Instead, every helper the previous tool left
    behind is stopped, on the Mac and on the phone.
  - Tools that can't run on a device are listed with their error: on the iPhone, ios-simulator-mcp, MobileBuildMCP,
    idb and Maestro.
  - A phone is named in the results by its model; its serial, UDID and name are scrubbed from tool errors.
- The looktap adapters use `home` and `stop` (since 0.3.0) instead of marking those steps n/a.
- Raw Appium on a real iPhone gets the session settings Appium MCP sets for iOS, so only the MCP layer differs between
  the two.

## 0.4.0

### Added
- **`looktap boot [name]`** boots an iOS simulator or Android emulator by name, UDID or AVD name, and waits until
  it's ready to drive (the simulator's boot status; Android's `sys.boot_completed`). It opens the Simulator or
  emulator window unless `--headless`, and says so when the device is already running. `-p` picks a platform.
- **`looktap shutdown [name]`** shuts one down and waits until it's gone.
- **`looktap devices` says what each device is:** simulator, emulator (with its AVD name) or real device, with the
  model, OS version and, for a phone, USB or Wi-Fi; and whether a simulator or emulator has a window or runs headless.
  A phone that's connected but not ready is listed with what to do: accept "Allow USB debugging?", tap Trust, turn on
  Developer Mode. `--all` also lists what `boot` can start, and `--json` gives it all to scripts and agents.
- **Window or headless:** `boot --window` / `--headless`, with a default from `LOOKTAP_HEADLESS=1` or `"headless": true`
  in `looktap.config.json`. `--window` opens a running simulator's window. A running device can't drop its window
  (quitting the Simulator app shuts its simulators down; an emulator starts with or without one), so `--headless`
  then says how to restart it instead of pretending.

### Changed
- `doctor`, the "no booted device" error and the Claude Code `/looktap:setup` command point to `looktap boot`
  instead of `xcrun simctl boot` and `emulator -avd`.

### Docs
- The quick start, the kickstart prompt, the landing page's "Get started", the agent skill and the MCP server's
  instructions boot devices with `looktap boot`, and tell agents to start with `looktap devices`.

## 0.3.0

### Added
- **`looktap stop [app]`** ends an app on both platforms (iOS simulator: `simctl terminate`, Android:
  `am force-stop`, real iPhones: the runner's `XCUIApplication.terminate`, which iOS honours for the app in front). It
  prints "stopped" only once that process is gone, says when the app wasn't running, and names the new process when
  Android starts it again at once (it does for the top screen of another app's task).
- **`looktap home`** presses the Home button on both platforms. On the iOS simulator it's the hardware Home button
  event, which looktap had no way to send before. It prints "home screen" only once the home screen is in front, and
  names the app it left running. `key home` works on iOS too, and `home` takes `--ls`.
- **Android `key selectall` and `key paste`**, as on iOS. Select-all is Ctrl+A; paste uses the focused field's paste
  action (WebViews ignore the paste key) and falls back to the paste key. Without the helper, select-all needs
  Android 13+.
- **`looktap capabilities [--json]`** says what the device in use can't do, or can do only in part, and why. One
  table (`lib/capabilities.js`) drives it, the errors those commands throw, and a new README section, "Platform
  support", comparing the iOS simulator, real iPhones, the Android emulator and Android devices.
- **A locked device says so.** Commands that read or act on the screen stop with "the device is locked: unlock it,
  then run the command again" (exit 2), and `app` names the lock screen. `stop`, `key wakeup` and Android screenshots
  still work while locked.

### Fixed
- **Android acted on the lock screen as if it were the app:** `type` typed into it (a PIN field counts the
  attempts), `launch` opened behind it, and `home` reported the home screen.
- **Android paste into React Native fields:** a React Native `TextInput` reports the accessibility paste action as
  done without pasting, so `type` for text the keyboard can't type (é, emoji, CJK) did nothing there. The helper now
  checks the field changed and otherwise sends the paste key. Checked in native, React Native and WebView fields.
- **Android: a recording stopped right after it started kept no video.** `record start` returned as soon as
  `screenrecord` was running, but it writes nothing for its first ~250 ms (longer on a busy phone). It now returns
  once the file is being written.
- **Real iPhones: a runner that lost permission to drive the UI** ("Not authorized for performing UI testing
  actions") kept being used, so every command failed with that raw XCTest error. looktap now starts a fresh session
  once and retries. A locked iPhone, which gave raw errors or a 3-minute wait for the runner, now answers within
  seconds.
- `bio` on an Android device says it's emulator-only, instead of failing with a raw `adb emu` error.

### Changed
- On Android, `rotate` warns when it's used with the home screen in front: Android 16 doesn't keep that turn, and the
  next app reopens in the orientation it was last shown in.
- The platform table lists the permission names each platform lacks (iOS simulator: camera and notifications).

### Docs
- README, the docs site and the agent skill cover the new commands, a locked device, and three new agent rules: check
  `capabilities`, let a screen settle before typing into it, and turn an Android device back with the app in front.

## 0.2.2

### Benchmark
- **A new benchmark against every agent mobile tool** that runs on one Mac: looktap (CLI and MCP), mobile-mcp, Maestro
  MCP, Appium MCP, raw Appium, ios-simulator-mcp, MobileBuildMCP, raw idb and raw adb. The same 12 steps in the
  Settings app on an iPhone simulator and an Android emulator, 10 runs each.
  - A neutral oracle (`idb`, `dumpsys`) decides whether each step worked, not the tool.
  - Each step records the response time, the reaction time on screen, the tool calls and the bytes returned, along with
    each tool's CPU and RAM on the Mac and on the device.
  - Every tool starts on a rebooted device with the Mac idle.
- `BENCHMARK.md` gives the summary; `bench/results/ios.md` and `bench/results/android.md` hold the full per-step data,
  next to the raw JSON. The old Appium-only benchmark and its scripts are removed.
- The README section and the website's benchmark charts show the new results, including where looktap is slower and
  what it can't do.

### Website
- A "Using Claude Code?" box under the kickstart prompt shows the plugin install and `/looktap:setup`.
- Stylesheet and script links carry a content hash (`styles.css?v=…`), so right after a deploy a browser never
  pairs the new page with a cached stylesheet.

## 0.2.1

### Added
- **Claude Code plugin.** `/plugin install looktap --marketplace lakpriya1s/looktap` installs the looktap skill.
  The repo is its own marketplace.
- **`/looktap:setup`.** It installs the CLI (asking first), runs `looktap doctor` and explains each fix, offers to
  boot a simulator or emulator, walks through a real iPhone's one-time steps, and ends with a working `ls`.
- **`@looktap/mcp`.** The MCP server as its own package (`npx -y @looktap/mcp`), listed in the official MCP
  Registry as `io.github.lakpriya1s/looktap`. `npx -y @looktap/cli mcp` keeps working.

### Changed
- `looktap mcp --config` suggests `npx -y @looktap/mcp` for running without installing.
- The plugin is versioned by git commit, so every push reaches users who update.

### Docs
- README and website: a table of which route fits which agent (plugin, skill file, MCP server), and a Claude Code
  plugin section covering what it adds, its token cost and how it updates.

## 0.2.0

The first release as looktap, renamed from simwright.

### Added
- **Real iPhones and iPads.** A small XCUITest runner, signed with your own Apple ID (a free one works), reached
  over USB or Wi-Fi. It's rebuilt and re-signed before a free account's 7-day profile expires.
- **Android types anything.** Text the keyboard can't type, such as emoji and non-Latin scripts, is pasted.
- A device that already has 3 apps from a free Apple account gets an error naming those apps.

### Changed
- Renamed from simwright: published as `@looktap/cli` (the command is `looktap`), with `LOOKTAP_*` environment
  variables and state in `~/.looktap`.
- Taglines say "iPhone and Android devices" instead of "iOS simulator or Android emulator".
- New preview image and README demo GIF.
