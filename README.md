# YangCi

> Origin and thanks: this project started from [ayedaren/azoria](https://github.com/ayedaren/azoria)
> and has since evolved through substantial changes to the desktop app, hardware
> control, and Touch firmware.

<div align="center">

**A local-first control center for modern desktop displays.**

[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-2f80ed.svg)](LICENSE)
[![CI](https://github.com/Yang-Ci/azoria_Pro/actions/workflows/ci.yml/badge.svg)](https://github.com/Yang-Ci/azoria_Pro/actions/workflows/ci.yml)
[![Electron](https://img.shields.io/badge/Desktop-Electron-47848f.svg)](https://www.electronjs.org/)
[![ESP32-S3](https://img.shields.io/badge/Touch-ESP32--S3-e7352c.svg)](https://www.espressif.com/en/products/socs/esp32-s3)

[English](README.md) · [简体中文](README.zh-CN.md)

</div>

YangCi brings display controls into one desktop experience. It combines an
Electron control center, a native Rust DDC/CI sidecar, and an optional 480×480
ESP32-S3 touch controller called **AZORIA Touch**.

The desktop app works independently; add Touch to keep display controls, music,
lyrics, and wallpapers within reach. Display control and device communication
stay on the host or trusted private network. Online lyric matching and artwork
lookup contact the corresponding music services and require internet access.

## Desktop app

### Display controls

![YangCi desktop: display selection, brightness, audio, input targets, and mute](docs/images/yangci-desktop-control.jpg)

Choose a display, adjust brightness and audio, toggle mute, and select
DisplayPort, HDMI 1, HDMI 2, USB-C, or the laptop's internal panel target. YangCi
probes video-link DDC/CI and vendor USB HID routes and supports built-in or
imported monitor profiles. External-monitor audio and input support depend on
the monitor. For Windows / Linux internal-panel targets, volume and mute control
the system's default playback device, including headphones.

Selecting a screen already using an input changes the control target without
writing to the monitor. Windows matches internal panels by device instance to
avoid duplicate entries. The list updates when you connect or unplug a screen.
If several displays match, choose one in the display picker. USB-C can appear
as DisplayPort, so YangCi uses kernel Type-C associations and connection labels
when available.

Tapping a shortcut with no matching device shows a notice and keeps the current
selection. Some monitors report supported inputs without reporting whether a
cable is present. These inputs remain available for manual switching. YangCi
checks the actual input at the first idle poll after the switch. Wake sleeping
external displays from the Power page. Update both Desktop and Touch for
immediate missing-device feedback on the touchscreen.

### Linked brightness, computer status, and background operation

Select displays on the Display page and save independent brightness baselines.
With baselines of 60% and 40%, an offset of +10 points produces 70% and 50%.
The allowed offset is -40 to +40, preserving the 20-point difference at both
limits. Linking uses each display's video DDC/CI or internal-panel interface;
unsupported or disconnected displays report errors independently. Desktop,
Touch, and shortcut adjustments share these settings. Save actual brightness
values as up to 16 scenes and select them from the UI, tray, or shortcuts.

The linking switch saves immediately; save display selections and baselines
before enabling it for the first time. Disabling limits adjustments to the
selected display, and applying a scene does not turn linking back on. Display
commands start in parallel, with response times determined by each interface.
Touch sends brightness previews every 80 ms and verifies the final value on release.

Computer Status samples CPU usage across all cores, used/total memory, and
aggregate receive/send rates on active interfaces every two seconds, with
one-minute trends. Tap **PC Status** on Touch to view the same metrics over
Wi-Fi or BLE. Offline or expired data shows a waiting state. GPU and temperature
support is planned for a later update.

Settings controls whether closing the window keeps YangCi running in the tray.
The tray offers brightness adjustments, scene selection, hiding, reopening, and exit.
On Ubuntu with AppIndicators enabled, the icon appears in the top panel;
closing the window keeps Touch control running when close-to-tray is enabled.
Global shortcuts are opt-in: Ctrl / Command + Alt + Up / Down adjusts brightness
by five points and Ctrl / Command + Alt + S cycles scenes. Keys are configurable;
conflicts retain the previous settings. Installed Windows / macOS builds also
offer opt-in startup at login, disabled by default.

### Music and lyrics

![YangCi desktop: artwork, track information, playback controls, and synchronized lyrics](docs/images/yangci-desktop-music.jpg)

Read track, artist, album, artwork, and playback progress from system media
sessions, with support for NetEase Cloud Music, QQ Music, and other desktop or
browser players that expose media sessions. Match lyrics through NetEase, QQ
Music, or LRCLIB and highlight the current line as playback advances.

Control previous / next, play / pause, seeking, and playback modes where the
player exposes those capabilities. Click a lyric line to seek; when seeking is
unavailable, clicking can calibrate lyric timing. Connected Touch devices receive
track information, lyrics, and playback state.

Open the **mini player** from the music toolbar or the tray. Drag the window
into place, toggle always-on-top, or expand it to return to the music page.
Both windows share playback progress and the current lyric line. Use the timer
button to shift lyrics for one song in 0.1-second steps, up to 10 seconds in
either direction.

<img src="docs/images/yangci-mini-player.png" alt="Mini player with artwork, current lyric, playback controls and seek bar" width="400">

#### 3D covers and playback queue

On the music page, select **3D covers** (立体封面). Scroll, drag, click a cover,
or use the arrow keys to browse while the song keeps playing. Press `Home` or
select **回到当前歌曲** to return to the current track. Choose **歌词模式** to
switch back to lyrics.

![Demo gallery with listening history on the left, the current track in the center, and upcoming songs on the right](docs/images/yangci-desktop-gallery.jpg)

- **Left** shows up to 12 recent plays, with the newest closest to the center.
  YangCi saves this history locally across restarts.
- **Center** starts on the current track. YangCi fetches and caches NetEase
  artwork in the background at up to 1200 × 1200 pixels, subject to source quality.
- **Right** previews up to six upcoming tracks. On Linux, YangCi uses
  `playerctl` to identify the player and `busctl` to read its MPRIS TrackList
  when available. The right side stays empty during shuffle, single-track
  repeat, or when YangCi cannot determine the order.

The gallery shows each title and artist pair once. The current song takes
priority, followed by upcoming songs and then the most recent play. This
leaves the playback log and the player's queue intact.

**NetEase Cloud Music in Edge on Linux** has an optional **网易云队列** toggle
in the gallery. It defaults to off. Turn it on to let YangCi read the NetEase
web player's saved queue and playback mode locally in Edge's default profile.
The preview requires a unique match for the current track. Click again to
disable it. This feature requires Python 3 and `libsnappy.so.1`. Previews may
lag or disappear if the site delays saving its queue or changes its storage format.

### Information island on Windows and Linux X11

Enable the island in **Settings → Top information island** (顶部信息岛).
Choose the YangCi pill or native Daozai (岛仔原版). Both control the display
selected in the main window and respect linked brightness. In Daozai, expand
the panel and select **屏** to reach display controls. The YangCi tray menu
also opens island settings.

#### Using the GNOME clock on the primary display

In a Linux X11 session, select native Daozai and include the primary display in
the island display selection. The island retracts into the top clock when idle.
Choose multiple displays or all displays to keep lyrics visible on secondary
screens. Each screen keeps its own appearance settings.

![The hovered song card with previous, pause and next buttons](docs/images/yangci-clock-controls.png)

| Action | What appears on the primary display |
| --- | --- |
| Hover over the clock | With a track available, artwork and title appear after about 0.2 seconds. Stay for about 0.8 seconds total to open the full panel. Without a track, the panel opens after about 0.4 seconds. |
| Change tracks or move onto the song card | The card appears for three seconds. Hover over it to keep it open and reveal previous, play or pause, and next. |
| Adjust volume or brightness | One silver bar transitions between controls. While the display responds, an animation takes the place of the brightness reading. |
| Connect headphones or change power source | See the Bluetooth device name and battery level when reported, or the computer battery level when plugging in or unplugging power. |

**Smart Do Not Disturb** is on by default. The primary island checks the active
window title and PipeWire stream activity locally to recognize meetings,
screen recording and presentations. Recognition depends on the application.
Suppressed hints expire without replay. To disable it, open **Island settings** from the tray and choose
**Notifications, mail and calendar → Notifications → System prompts** (系统提示). Fullscreen hiding works per display.

On Linux, media sessions use `playerctl`, system volume uses `pactl`, Bluetooth
uses `bluetoothctl`, and stream detection uses `pw-dump`. The island currently
requires X11. If all selected displays disconnect, it falls back to the primary
display until they reconnect.

The native island is based on [smallmb/Dz](https://github.com/smallmb/Dz).
Its license and asset notices ship with the component.

### Touch setup, wallpaper, and scheduled sleep

![Touch connection, Wi-Fi setup, screen orientation, and weekly sleep schedule](docs/images/yangci-desktop-touch-setup.jpg)

#### Connect Touch to Wi-Fi

**The computer can stay on Ethernet or 5 GHz Wi-Fi.** Touch scans for and connects to a 2.4 GHz network. The computer sends the settings over USB. Both devices need to share a LAN that allows them to communicate.

1. Connect the screen with a USB data cable and open **AZORIA Touch**. If the setup controls are hidden, check **Touch follow mode** on this computer. Turning it off restarts YangCi.
2. Select **Detect USB again**. Only verified Touch devices are eligible for setup. If several are connected, choose the target by USB port.
3. Scan for 2.4 GHz networks. Scanning briefly disconnects Touch from Wi-Fi. Open the network list and use the mouse wheel over it to browse without scrolling the page behind it. If your network is missing, enter its name manually.
4. Enter the password for a secured network. Changing the network name clears the previous password. Selecting an open network disables the password field.
5. Select **Save and connect** and keep USB connected. Touch tests the connection before saving and restarting. If the test fails, Touch tries to reconnect to its previous network.

**If the scan stalls**, YangCi stops waiting after 15 seconds without progress. A retry or a network result from Touch resets the timer. If USB disconnects or Touch restarts during the scan, reconnect the cable if needed, wait for Touch to start, then select **Detect USB again** and rescan. If Touch is still handling the previous request, wait a moment before retrying.

**Settings saved** means Touch has stored the Wi-Fi settings. **Online** means YangCi has received a fresh response from the selected screen after restart. YangCi checks the device ID first, then uses the IP address reported over USB if the ID is unavailable. If both are missing, check the connection on Touch itself.

Touch now reads back new Wi-Fi and Bluetooth pairing settings before activating
them. A failed save preserves the previous settings and skips the restart.
Existing settings remain readable after upgrading. Downgrading may require
setting up Wi-Fi and pairing again.

YangCi searches up to four times and stops at the first matching reply. Cached entries cannot confirm a new connection. If Touch takes longer to start, leave YangCi running. The status updates automatically when the screen registers, without another save. If Touch stays offline, check for guest network restrictions or client isolation on the router.

#### Wallpaper library and other Touch settings

Scroll down to the wallpaper library to preview wallpapers, reorder the playlist, or schedule daily changes.

![Touch wallpaper library, playlist, and daily wallpaper schedule](docs/images/yangci-desktop-touch-wallpapers.jpg)

| Feature | What it does |
| --- | --- |
| Device setup | For BLE, select **Prepare Bluetooth** over USB, then **Connect Bluetooth**. For Wi-Fi, follow the steps above. |
| Still / video wallpaper | Preview the 480×480 crop, adjust its horizontal/vertical position and 1–3× zoom, then save to a local library of up to 100 wallpapers. Preview, display, or delete saved items. Desktop converts up to the first 10 seconds of video at 480×480 and about 6 fps. Reimport older videos to apply these settings. Packages can be up to 24 MB on a TF card and must stay under 3 MB on internal storage. |
| Playlists / scheduled changes | Reorder selected wallpapers, rotate sequentially or randomly at 1-minute to 24-hour intervals, and configure up to 24 daily changes to specific wallpapers. Save settings to apply them. After LAN sync, Touch can rotate the playlist offline from a TF card. Daily schedules run on Desktop. Existing wallpapers migrate automatically. |
| Idle wallpaper | Enter wallpaper after 1, 5, 10, or 30 idle minutes, or disable automatic entry. Tap the wallpaper to return. |
| Scheduled sleep | Choose weekdays and start and end times, including overnight periods. The 23:00–07:00 preset is off by default. Pause the schedule for holidays. Following external display power suspends the independent Touch schedule. |
| Screen orientation | In Touch Settings, rotate clockwise by 90° through 0°, 90°, 180°, and 270°. The saved direction syncs over Wi-Fi or BLE; Touch rotates its interface, touch coordinates, and still / video wallpaper together. Requires the updated Touch firmware. |
| Diagnostics | View control success rate, average / P95 latency, route failures, readback mismatches, and recent events. |
| Profiles and development | Use the profile wizard or import a profile in Settings. Enable the normally hidden Developer page to select an application firmware image, verify device identity and file hash, and flash over USB. |

### External display sleep and the Touch backlight

On Ubuntu GNOME, use **Power** to set a weekly schedule for external displays.
While that schedule is enabled, the independent Touch sleep timer and the
legacy link switch cannot override it. You can still turn external displays
off or restore them manually from the Touch power page.

Enable **Touch follows external displays** in the weekly schedule to keep the
backlight on for 10 minutes after the displays actually turn off. For example,
turning the displays off manually at 18:35 leaves Touch lit until 18:45.
By default, Touch also wakes 10 minutes before the next scheduled display wake.
Set either interval to zero to synchronize that transition. Keep YangCi running
in the desktop session to apply the schedule.

## AZORIA Touch interface

![Touch home brightness and volume controls, Codex quota gauges, and the API balance page waiting for desktop sync](docs/images/azoria-touch-ui-overview.png)

The overview shows Home, Codex quota, and API balance from left to right. The API screenshot was captured on the Touch on December 10, 2026, with the GC9503 panel running at a 16 MHz pixel clock.

| Now playing · highlighted lyric | No music · particles drift around the note |
| --- | --- |
| ![Handwritten Music title above the track, three lyric lines, progress bar, and playback controls](docs/images/azoria-touch-music.png) | ![Teal particles moving horizontally around the music note while the player is idle](docs/images/azoria-touch-music-idle.gif) |

| View | Features and gestures |
| --- | --- |
| Home | Time and connection status, display brightness, audio, mute, and input targets. The selected input scrolls into view on first sync and after a switch. A manual swipe takes priority. Swipe down from the top to adjust the small screen's backlight. |
| Codex / API | Tap **Codex / API** on Home and use the bottom tabs to switch views. Codex shows remaining quota and reset times. Tap the API balance to see the full amount. |
| Music | Tap the **Music** wordmark to see artwork, track information, lyrics, progress, and playback controls. |
| Immersive lyrics | Tap the current lyric to enter a large-text lyric view; tap the page to return to Music. |
| Volume gesture | Swipe down from the top of either music view to adjust volume, synchronized with Home and Desktop. Swipe up or tap × to close and stay on the current page. Home's backlight panel also closes with a swipe up. |
| Wallpaper | Open Wallpaper from Home or wait for the configured idle interval. Tap once to return. With a cached TF playlist, swipe left or right to switch items. Hold to browse thumbnails or pin the current wallpaper. Pinning keeps video playing. |
| Album | Hold **Wallpaper** on Home and tap **动态相册**, or press and hold a playing wallpaper. Swipe or use the arrows to turn pages. Tap a thumbnail to play it. The pin button always shows the number of the currently playing wallpaper. |
| TF card | Hold **Wallpaper** on Home to open the menu for the album, saved island memories, and pixel cat. Scroll vertically to read longer memories. The cat naps after 20 seconds, wakes when touched, and wears headphones during desktop music playback. It occasionally peeks over the bottom of TF wallpapers. Tap the cat to send it back, tap the wallpaper to return Home, or swipe and hold as usual. |

BLE works independently for everyday controls, track information, and lyrics.
**Artwork and wallpaper synchronization require Touch and Desktop on the same
LAN.** Live playback uses artwork from the player or supported music service;
the documentation's demo cover does not replace live track artwork.

Desktop screenshots come from the React interface. The Home, Codex, and Music views come from the December 9 LVGL previews, using sample quota data and the fictional track “星夜” by YangCi Demo. See the [screenshot and asset notes](docs/images/README.md).

## Architecture and device capabilities

- Electron + React desktop UI with allowlisted IPC into local services.
- Native Rust sidecar for DDC/CI, LG USB HID/DDC, and supported internal-panel controls.
- Optional Touch controller with independent BLE and private-LAN connections.
- Coordinated command execution across multiple Desktop instances, including duplicate-command suppression.
- Firmware BLE OTA service with size and SHA-256 checks; Desktop provides USB application-image flashing.

## How it fits together

```text
┌─────────────────────────┐       BLE / trusted LAN       ┌──────────────────────┐
│         YangCi          │ ◀───────────────────────────▶ │     AZORIA Touch     │
│  Electron + React UI    │                               │ ESP32-S3 + LVGL UI   │
└────────────┬────────────┘                               └──────────────────────┘
             │ allowlisted IPC
             ▼
┌─────────────────────────┐
│    Rust DDC Sidecar     │
│ DDC/CI + USB HID bridge │
└────────────┬────────────┘
             │
             ▼
┌─────────────────────────┐
│     External Display    │
│ Brightness · Audio · I/O│
└─────────────────────────┘
```

## Repository layout

```text
azoria-display-control/
├── desktop/
│   ├── profiles/        # Built-in monitor profiles
│   └── src/
│       ├── main/        # Electron main process and hardware orchestration
│       ├── preload/     # Allowlisted IPC bridge
│       ├── renderer/    # React + shadcn/ui interface
│       └── shared/      # Cross-process contracts
├── firmware/
│   ├── assets/          # Source artwork for firmware assets
│   ├── include/         # Board configuration
│   └── src/
│       ├── features/    # AZORIA Touch product features
│       ├── platform/    # Display and touch hardware adapters
│       ├── services/    # Provisioning, BLE, and device configuration
│       └── ui/          # LVGL components and generated assets
└── sidecar/             # Native Rust DDC/CI and USB HID layer
```

## Getting started

### Prerequisites

- Node.js 22 or later
- A stable Rust toolchain
- PlatformIO, only when building AZORIA Touch firmware

### Run the desktop app

```bash
npm install
npm run daozai:build
npm run dev
```

`npm run dev` builds the display sidecar. Run `npm run daozai:build` before
using the native island in development and after changing its Rust code.

On first launch, YangCi creates its local key material and device
configuration inside the application data directory. Wi-Fi credentials, local
keys, and device-specific runtime state are not stored in this repository.

### Build the desktop app

```bash
npm run typecheck
npm run build
```

### macOS packages

On a Mac with Node.js 22, Rust, and Xcode Command Line Tools installed, run:

```bash
npm ci
npm run package:macos
```

The DMG and ZIP in `release/` use the build Mac's architecture: `arm64` for
Apple Silicon and `x64` for Intel. The GitHub Actions Release workflow builds
both separately; manually dispatched builds can be downloaded from Actions.
These builds are not Developer ID signed or notarized, so macOS may require
you to allow the app in Privacy & Security before opening it.

Touch USB, Bluetooth and LAN connections, and external-display DDC/CI or the
supported LG USB HID path need testing on the target Mac and hardware. DDC/CI
availability depends on the Mac, monitor, cable and adapter; a successful build
does not establish video-link DDC/CI support on Apple Silicon. Grant Bluetooth
and music automation permissions when prompted. MacBook internal-panel control,
the Windows information island and Linux power-data collection are not available
on macOS. System-wide music detection optionally uses `nowplaying-cli`; without
it, the app only attempts Apple Music and Spotify.

### Build AZORIA Touch firmware

```bash
cd firmware
pio run -e viewe_uedx48480040e_wb_a
```

The application image is written to:

```text
firmware/.pio/build/viewe_uedx48480040e_wb_a/firmware.bin
```

Select this `firmware.bin` from the **Developer** page in YangCi. Do not
select `bootloader.bin` or `partitions.bin`; those files are not accepted by the
Desktop flashing workflow.

PlatformIO upload can also write the bootloader and partition table. Use it for
initial provisioning or an explicitly requested full recovery. For an existing
device, follow the [application-only update procedure](#touch-application-only-updates)
below and check the real OTA boot slot first. Replace the example port for initial upload:

```bash
cd firmware
pio run -e viewe_uedx48480040e_wb_a -t upload --upload-port /dev/cu.usbmodemXXXX
```

## AI-assisted builds, desktop updates, and Touch flashing

Before asking an AI agent to build, update an installation, or flash Touch, have
it read this section, the [firmware notes](firmware/README.md), and any applicable
`AGENTS.md`. These are the project's operating requirements; ports and drive
letters in examples are not device configuration.

### Scope and environment

- Distinguish source edits, builds, installed desktop updates, Touch flashing,
  GitHub pushes, and Release publication. Carry out steps the user has already
  authorized without repeated confirmation. An application update does not
  authorize a full-chip erase, partition changes, pairing reset, or Wi-Fi
  reprovisioning; those require an explicit request.
- Inspect `git status --short`, the branch, remote, tool versions, installation
  path, and serial devices. Preserve changes from the user and other tasks.
  Select only this task's files or hunks for commits; do not use `git add .`,
  force pushes, `git reset --hard`, or `git clean -fd` to overwrite other work.
- Use locked dependencies. Run `npm ci` when Node dependencies are missing;
  do not upgrade packages or delete lockfiles just to build. Locate existing
  tools before installing replacements. Windows PlatformIO Python usually lives
  at `%USERPROFILE%\.platformio\penv\Scripts\python.exe`, not `penv/bin/python`.
- Check free space on the source, cache, staging, and backup drives.
  `firmware/.pio/build` and `sidecar/target` may be junctions: inspect their
  targets with `Get-Item` before cleanup or migration. A PlatformIO temporary
  directory cleanup warning is not a reason to recursively delete the target;
  inspect the exit code and final build result.
- Use a unique staging / backup directory outside the repository. Record the
  source commit, uncommitted changes, build results, and artifact SHA-256 values.
  Do not mix outputs from tasks concurrently changing the same source or build
  directories; pin the source and artifacts for this update. Routine testing
  does not require a version bump. For a release, coordinate `package.json`,
  `package-lock.json`, `firmware/version.txt`, and `CHANGELOG.md`.

### Builds and artifact checks

Choose checks appropriate to the changes. When both desktop and sidecar change,
run these from the repository root:

```bash
npm run typecheck
npm run sidecar:test
npm run build
```

Build the Touch firmware separately.

```bash
pio run --project-dir firmware -e viewe_uedx48480040e_wb_a
```

On Windows, if `pio` is not on PATH, use the existing Python from the repository root:

```powershell
$pioPython = Join-Path $env:USERPROFILE '.platformio\penv\Scripts\python.exe'
& $pioPython -X utf8 -m platformio run --project-dir firmware -e viewe_uedx48480040e_wb_a
if ($LASTEXITCODE -ne 0) { throw 'Firmware build failed; stop installation and flashing' }
```

`npm run build` refreshes both `out/` and `sidecar/target/release/`.
`npm run desktop:build` refreshes only Electron output and is insufficient after
Rust changes. Use this build's `firmware.bin`; check the ESP32-S3 type, application
description, and integrity with `image-info`, and check its size against the
actual application partition. Bootloader, partition-table, and merged images
are not application images. A version string, cached compilation timestamp, or
filename alone does not establish that an artifact contains the latest source.

### Updating an installed desktop app

1. Identify the running executable and actual installation directory. Back up
   `resources/app.asar`, relevant `app.asar.unpacked` native dependencies, and
   `resources/sidecar/`, plus `app.getPath("userData")` (typically
   `%APPDATA%\YangCi` on Windows). Preserve local keys, API credentials,
   wallpapers and playback, monitor profiles, brightness scenes, sleep,
   orientation, and desktop settings.
2. Prepare a complete package in staging, or repack a compatible installed
   package with the current `out/`, profiles, and icon assets. Reuse native
   modules only when Electron, platform / architecture, and runtime dependencies
   remain compatible; changed dependencies require a complete package rebuild.
   The archive and `app.asar.unpacked` must match, including serial-port modules.
3. Check the sidecar's platform and filename: `azoria-ddc-sidecar.exe` on Windows,
   `azoria-ddc-sidecar` on Linux / macOS. Use `npm run package:windows`,
   `npm run package:linux`, or `npm run package:macos`; the platform
   configuration packages the correctly named sidecar for each target.
4. Exit YangCi from its tray and verify that processes belonging to this
   installation have exited before replacing files. Closing the window can
   simply hide it. If files remain locked, handle only processes belonging to
   the target installation. Replace using staged files, verify installed hashes,
   and restore backups if replacement fails rather than leaving mixed resources.
5. Restart from the actual installation and show its window. Check the new UI,
   monitor state, Touch connection, and preserved settings. Verify tray operation,
   background sync, and BLE polling with the window closed. Restore temporary
   test settings; do not enable startup, hotkeys, or developer mode without a request.

A successful source build and an updated installation are separate outcomes;
report each accurately.

### Touch application-only updates

Update only the application slot **confirmed to boot on this device**, preserving
the bootloader, partition table, NVS, OTA metadata, and LittleFS / SD wallpapers.
Rediscover the device each time; never reuse an old COM port or assume `app0`.

1. Enumerate serial devices, confirm a working Touch with the USB
   `AZORIA_IDENTIFY` → `AZORIA_TOUCH_V1` handshake, and use esptool to check the
   ESP32-S3 identity, MAC, and flash capacity. Recovery of a device that cannot
   respond needs additional board identification. A Windows USB interface
   instance / `serialNumber` is not necessarily the chip MAC; equality is not
   a reliable identity test.
2. Read and back up the real boot-control region. Parse its partition table and
   `otadata`, validate OTA record CRCs, states, and sequences, and establish the
   next boot slot. Normal dual-OTA selection uses a valid `ota_seq`, with slot
   `(ota_seq - 1) % 2`. Investigate blank, damaged, rollback-pending, or ambiguous
   records before choosing an address.
3. Back up the target application partition. Copy the new build into its own
   staging directory, inspect it, and hash it. Recheck that hash immediately
   before writing, then write only the verified application offset.
4. On Windows, invoke Python / esptool with `-X utf8` to avoid GBK failures on
   progress characters. Explicitly use `--flash-mode keep --flash-freq keep
   --flash-size keep`. Validated boards boot with DIO; do not force QIO into the
   image header because `platformio.ini` says QIO, as this can cause boot loops.

The expected [repository partition layout](firmware/partitions.csv) is below.
**Compare it with the table read from the actual device.**

| Partition | Offset | Size | Routine application update |
| --- | --- | --- | --- |
| NVS | `0x9000` | `0x5000` | Preserve Wi-Fi, pairing, and device settings |
| OTA metadata | `0xE000` | `0x2000` | Read and preserve; do not blindly rewrite |
| `app0` | `0x10000` | `0x640000` | Write only if confirmed as the boot slot |
| `app1` | `0x650000` | `0x640000` | Write only if confirmed as the boot slot |
| `spiffs` / LittleFS | `0xC90000` | `0x360000` | Preserve onboard wallpapers |
| Coredump | `0xFF0000` | `0x10000` | Preserve |

This **esptool 5.x / PowerShell** example runs from the repository root. Replace
`COM8` and drive D with verified local values. The first block only stages the
image, checks identity, and reads a backup; it does not flash:

```powershell
$pioPython = Join-Path $env:USERPROFILE '.platformio\penv\Scripts\python.exe'
$port = 'COM8' # Replace with the Touch port verified for this operation
$backupDir = Join-Path 'D:\Touch-Backups' (Get-Date -Format 'yyyyMMdd-HHmmss')
New-Item -ItemType Directory -Path $backupDir -ErrorAction Stop | Out-Null
$builtFirmware = (Resolve-Path -LiteralPath 'firmware/.pio/build/viewe_uedx48480040e_wb_a/firmware.bin').Path
$firmware = Join-Path $backupDir 'firmware-staged.bin'
Copy-Item -LiteralPath $builtFirmware -Destination $firmware -ErrorAction Stop

& $pioPython -X utf8 -m serial.tools.list_ports
& $pioPython -X utf8 -m esptool --chip esp32s3 --port $port flash-id
if ($LASTEXITCODE -ne 0) { throw 'Device verification failed' }
& $pioPython -X utf8 -m esptool image-info $firmware
if ($LASTEXITCODE -ne 0) { throw 'Image inspection failed' }
$firmwareHash = (Get-FileHash -LiteralPath $firmware -Algorithm SHA256).Hash
$bootControl = Join-Path $backupDir 'boot-control.bin'
& $pioPython -X utf8 -m esptool --chip esp32s3 --port $port --baud 921600 read-flash 0x0 0x10000 $bootControl
if ($LASTEXITCODE -ne 0) { throw 'Boot-control backup failed' }
```

Parse `$bootControl` before proceeding; it contains private NVS data and must
stay local. The variables below are deliberately unset until the real device
values have been checked. For the table above, the application size is
`0x640000`, and its offset is the confirmed boot slot at `0x10000` or `0x650000`:

```powershell
$appOffset = $null # Set from the verified device partition table and OTA state
$appSize = $null   # Set to that application partition's size
if ($null -eq $appOffset -or $null -eq $appSize) { throw 'Verify the partition and OTA boot slot first' }
if ((Get-Item -LiteralPath $firmware).Length -gt $appSize) { throw 'Image exceeds application partition' }
$previousApp = Join-Path $backupDir 'previous-app.bin'
& $pioPython -X utf8 -m esptool --chip esp32s3 --port $port --baud 921600 read-flash $appOffset $appSize $previousApp
if ($LASTEXITCODE -ne 0) { throw 'Previous application backup failed' }
if ((Get-FileHash -LiteralPath $firmware -Algorithm SHA256).Hash -ne $firmwareHash) { throw 'Staged image changed' }
& $pioPython -X utf8 -m esptool --chip esp32s3 --port $port --baud 921600 write-flash --flash-mode keep --flash-freq keep --flash-size keep $appOffset $firmware
if ($LASTEXITCODE -ne 0) { throw 'Flash failed; preserve the log and investigate' }
```

Require both exit code zero and successful write verification; 100% progress
alone is insufficient. Use `verify-flash` for an additional check when needed.
After reboot, rediscover serial ports, check the 115200-baud identity handshake,
and verify Wi-Fi / BLE, pairing, wallpapers, and the changed feature. Diagnose
startup logs and port identity before trying another write; repeated erases or
reprovisioning are not a substitute for diagnosis.

The Developer page uses PlatformIO's Python and esptool 5.x to check the board,
16 MB flash capacity, live partition table and OTA records. The desktop app
saves the boot region, previous application and staged image in `touch-backups`
under its user data directory. Keep these files private. The boot region includes
device settings. An ambiguous boot slot, incomplete backup or changed image
stops the write. The updater writes only the verified application slot, checks
the result, and looks for the Touch USB handshake after restart.
During the update, YangCi blocks normal close, quit and follow-mode restart
requests. Keep power and USB connected. If writing or verification fails,
keep the directory shown on the Developer page and check that its backups are complete.
Avoid full erases, filesystem uploads and full PlatformIO uploads for routine updates.

### Verification and delivery

Verify the changed flow end to end: UI → IPC / protocol → sidecar / firmware →
readback or screen. Distinguish simulation from hardware evidence; do not claim
physical dual-display validation without testing two physical displays. Record
the source version, desktop / firmware hashes, backup location, flashed slot,
verification results, and remaining user tests. Documentation-only edits need
command, link, and description checks, not another build, installation, or flash.

When the user requests a GitHub upload, commit only this task's source, tests,
and documentation, then verify the remote commit matches locally. Do not commit
`out/`, `.pio/`, `target/`, installers, private backups, credentials, serial logs,
or temporary verification output. Release firmware belongs in a separate Release
asset. Report built, installed, flashed, and pushed outcomes independently.

## Hardware status

| Component | Validated hardware |
| --- | --- |
| AZORIA Touch board | VIEWE UEDX48480040E-WB-A V1.3 |
| Display panel | 480×480 GC9503 RGB LCD |
| Touch controller | FT6336U |
| Memory | 16 MB Flash / 8 MB PSRAM |
| External monitor | LG 32UQ85R |

Other monitors may work through standard DDC/CI, but model-specific input codes
and USB HID mappings must be verified on real hardware before being added as a
built-in profile.

### Touch enclosure and stands

| Part | 3D print | CAD solid |
| --- | --- | --- |
| 01 Front frame R4.5 | [STL](hardware/STL/01-Front-Frame-R4.5.stl) | [STEP](hardware/STEP/01-Front-Frame-R4.5.step) |
| 02 Magnetic rear cover R4.6 | [STL](hardware/STL/02-Magnetic-Back-R4.6.stl) | [STEP](hardware/STEP/02-Magnetic-Back-R4.6.step) |
| 03 Dock stand V3 (10° tilt) | [STL](hardware/STL/03-Dock-Stand-V3.stl) | [STEP](hardware/STEP/03-Dock-Stand-V3.step) |
| 04 Frame stand V3 (15° tilt) | [STL](hardware/STL/04-Frame-Stand-V3.stl) | [STEP](hardware/STEP/04-Frame-Stand-V3.step) |

Pair the R4.5 front frame with the R4.6 magnetic rear cover. Print the enclosure STLs in millimetres at 100% scale. Tap the front frame for M2 screws and the rear PCB posts for M3 screws. Secure the 43 mm magnetic base before installing the PCB.

The assembled enclosure is approximately 23.22 mm thick. Fit with the two V3 stands has yet to be verified.

## Display transport model

Shared-display handoff is available in Settings on Ubuntu / GNOME. Enable it on
each participating computer, select the shared monitor, and leave its input on
automatic detection. After saving, move YangCi onto that monitor while it shows
this computer and click once. This learns the monitor's actual input source;
neither the OS nor the host connector number is treated as an HDMI socket number.
Click YangCi on that screen again after changing cables to update the mapping.
Ambiguous identical models, mirrored displays, and unreadable source replies do
not establish a mapping. A manual input override is also available.

The background source reader temporarily removes only the shared output from the
local desktop when another computer owns its video, then restores it on return.
Recovery data is saved atomically before changing the OS layout and survives an
app restart. The last active screen is never removed, scheduled display sleep is
respected, and handoff continues in Touch follow mode without a Touch connection.
Settings includes an action to restore suspended screens and stop handoff.

YangCi expresses brightness, volume, mute, and input selection as DDC/CI VCP
features. A monitor can expose those features over either:

- `usb-hid-ddc` — vendor USB HID transport carrying DDC/CI messages;
- `video-ddc` — DDC/CI over HDMI, DisplayPort, or USB-C video links.
- `internal-panel` — native laptop panel controls.

YangCi probes the available transports and selects one verified path for the
entire monitor. It does not mix transport paths between individual controls.
If the active path fails and another path is confirmed, all controls move to
the fallback path together.

The desktop app enumerates DDC/CI-capable displays and native internal panels,
then lets you select the active target in the control view or Profile wizard.
On Windows, brightness reads `WmiMonitorBrightness` and writes through
`WmiSetBrightness`; volume and mute use Core Audio (WASAPI). On Linux, panels are
identified from connected eDP/LVDS/DSI connectors and their system backlight
device, not from monitor model names. Brightness writes try the system backlight
interface and then the desktop's brightness service, while volume and mute use
PipeWire/PulseAudio. Both platforms control the current default playback device
and keep input switching disabled.

Common VCP features:

| Capability | VCP opcode | JSON decimal |
| --- | --- | ---: |
| Brightness | `0x10` | `16` |
| Volume | `0x62` | `98` |
| Mute | `0x8D` | `141` |
| Input source | `0x60` | `96` |

Monitor profiles live in [`desktop/profiles/`](desktop/profiles). They contain
identification rules, transport priority, VCP mappings, and separate input read
and write mappings. Profile files are validated data only: they cannot define
commands, executable paths, dynamic libraries, or network addresses.

### Profile wizard roadmap

| Step | Direction | Status |
| --- | --- | --- |
| 1 | Read the monitor identity and available DDC/CI transports. | Done |
| 2 | Match a validated built-in profile automatically. | Done |
| 3 | Import and validate a custom JSON profile. | Done, basic |
| 4 | Build the interactive step-by-step profile wizard. | Done, first version |
| 5 | Generate a reusable profile file from wizard results. | Planned |
| 6 | Verify on real hardware, then promote it to a built-in or shared profile. | Planned |

See the [Chinese reference](README.zh-CN.md#显示器配置表) for the complete profile
schema and the validated LG 32UQ85R mapping.

## Connectivity and security

- BLE and Wi-Fi can independently connect AZORIA Touch to YangCi.
- LAN coordination uses TCP `8732`, UDP `8733`, and UDP `8734`.
- Network services reject public-source traffic and are intended only for a
  trusted private network.
- The LAN protocol does not provide authentication. Do not expose its ports to
  untrusted networks or the public internet.
- The Electron renderer has no direct Node.js access; hardware operations cross
  an allowlisted IPC boundary.
- Diagnostic logs omit Wi-Fi passwords, local keys, device MAC addresses, and
  complete firmware paths. Logs are stored locally and are not uploaded.

For reporting security issues, see [SECURITY.md](SECURITY.md).

## Development

```bash
npm run typecheck
npm run desktop:build
npm run sidecar:test
```

Contributions that improve monitor compatibility, hardware support, stability,
testing, and documentation are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md)
and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before opening a pull request.

## License

YangCi is licensed under
[GPL-3.0-or-later](LICENSE). Third-party libraries, hardware names, trademarks,
and artwork remain subject to their respective licenses and rights.
