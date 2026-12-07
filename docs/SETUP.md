# Setup & Reference

Detailed configuration, device pairing, security invariants, and deployment reference for **avr-tidbyt**.

## Prerequisites

Install Node.js 22.9 or newer with npm on a computer that can reach your devices. The test suite also needs `python3` on PATH. Apple TV playback uses Python and pyatv at runtime.

## Manual setup

All secondary devices (LG TV, Sonos, Apple TV) are optional — leave their `.env` variables blank if you don't use them. Works with both Tidbyt Cloud (`api.tidbyt.com`) and self-hosted Tronbyt (`TIDBYT_API_BASE`).

```bash
git clone https://github.com/lichliter/avr-tidbyt.git
cd avr-tidbyt
node -v
python3 --version
npm ci
cp examples/.env.example .env
chmod 600 .env
```

Find device addresses in your router’s connected-device list or the device’s network settings. Fill in `TIDBYT_DEVICE_ID` and `TIDBYT_API_TOKEN`. Set `AVR_IP` for a Yamaha MusicCast receiver. With no `displays.json`, leaving both `AVR_IP` and `SONOS_IP` empty selects `yamaha.local`. For a standalone Sonos room with no receiver, set `SONOS_IP` and leave `AVR_IP` empty. Set `SONOS_PORT_INPUT` (for example `audio3`) before a Sonos Port attached to the receiver is polled; leave it empty to skip that poll.

Use `.env` for one display. Add `displays.json` to configure multiple rooms as described in [Displays & Modular Sources](#displays--modular-sources).

If you have an LG TV, set `LG_TV_IP`, review the [pairing permissions](#lg-pairing-permissions), and run `npm run pair-lg`. Accept the prompt on the TV.

`npm run pair-lg` already pins `LG_TV_CERT_FINGERPRINT` (the SHA-256 fingerprint of the LG TV peer certificate) when pairing succeeds. `npm run pin-lg-cert` is only needed to pin an existing `.env`. It leaves a matching pin untouched and refuses to replace a different one. After a TV certificate change, run `npm run pin-lg-cert -- --rotate`. Add `--remote <host>` to also update a remote `.env`. Without `--remote`, only the local file is written. The default remote file is `avr-tidbyt/.env` under the SSH login directory. Set `PIN_REMOTE_ENV` locally to override the path, for example `/opt/avr-tidbyt/.env`. Optional `--host <ip>` or a positional IP selects the TV.

A stored `LG_CLIENT_KEY` is not sent, and no unverified WebSocket is opened, unless `LG_TV_CERT_FINGERPRINT` is a valid SHA-256 pin. When the pin is set, the client checks it with `checkServerIdentity` / `getPeerCertificate(false).fingerprint256` before any SSAP message (including `client-key`).

For Apple TV support, run `python3 -m venv .venv` and `.venv/bin/pip install pyatv "srptools<2"`, then `npm run pair-atv -- <APPLE_TV_IP>`. Set `APPLE_TV_INPUT` to the Yamaha input ID, such as `hdmi1`. The bridge uses the project virtual environment automatically. Set `APPLE_TV_PYTHON` to use another Python interpreter with pyatv installed.

`POLL_MS` (default `4000`) and `TIMEOUT_MS` (default `5000`) must be integers from `1000` to `2147483647`.

### Preview

`npm run probe`, `preview`, `push`, `watch`, and `start` accept `--display <id>` and reject unknown flags. Preview reads live device state and writes a WebP. It does not push to the display. A display in standby exits with an error and writes no file.

Single display (no `displays.json`, or exactly one entry):

```bash
npm run preview
npm run preview -- frame.webp
```

More than one entry in `displays.json` requires `--display`. These ids match [displays.json.example](../examples/displays.json.example):

```bash
npm run preview -- --display living-room
npm run preview -- --display bedroom bedroom.webp
```

`--display=<id>` is accepted as well. The output path is the only positional argument, and it may come before or after the flag. The default path is `frame.webp`.

## Features

- **Yamaha MusicCast AVR** (YXC API): live input name, audio codec (`ATMOS`, `DTS:X`, `DTS-HD`, `TRUEHD`, `DD+`, `DD`, `PCM`, `FLAC`, `DSD`, `ANALOG`), sample rate (`44.1 kHz`–`192 kHz`), bit depth / bitrate (when reported), and NetUSB/Spotify Connect/AirPlay Now Playing metadata.
- **LG webOS TV** *(optional, SSAP `wss://<ip>:3001` with SHA-256 certificate pinning)*: live dynamic range badge (`DV`, `HDR`, `SDR`) derived from `pictureMode` on video inputs.
- **Sonos S2 / Port / 2.1** *(local UPnP)*: a uniform source like Yamaha, LG, and Apple TV. The speaker group coordinator is resolved (including stereo pairs and a Sub), and the footer shows the active service (`APPLE MUSIC`, `SPOTIFY`, `YOUTUBE MUSIC`, `AIRPLAY`, `TIDAL`, `QOBUZ`, `AMAZON MUSIC`, `SONOS RADIO`, `RADIO`, `LINE-IN`, `TV`, or `SONOS`). Pause or stop clears a standalone Sonos display immediately.
- **Apple TV 4K** shows titles and episode or artist details from apps that report playback metadata, and falls back to the app name (or `PLAYING`) when an active app omits the title (such as Netflix). Titles the display font cannot draw also fall back to the app name, or `MEDIA` if neither is readable. When paused or idle, the display shows a dim `NO MEDIA`. If the configured Apple TV cannot supply a playback snapshot, it shows `UNAVAILABLE`. The video badge and audio details share the third row, with `APPLE TV` at bottom right. A gray `?` marks an unknown video format. Apple Music also supports lossless and hi-res audio labels.
- **Color-coded layout:**
  - **Purple:** `DV` / Dolby Atmos
  - **Green:** `SDR` / `PCM` / `ALAC`
  - **Orange:** `HDR` / `FLAC`, `DTS:X`, `DTS-HD`, `TrueHD`, `DD+`, `DD`, `DSD`, `ANALOG`, and other codecs
  - Consistent artist color in music mode, with codec/rate color-coded below it and a right-aligned input bar at the bottom.
- **Alternating marquee:** a Now Playing title or artist/episode line wider than 60px scrolls one line at a time and finishes a full cycle within the 15s Tidbyt slot. Lines that fit stay on a single static frame.
- **Standby cleanup & smooth transitions:** removes the Tidbyt installation automatically when the receiver (or a standalone Sonos room) goes idle, debounces brief HDMI clock re-locks, and only pushes on real state changes (volume changes do not spam pushes).

## Displays & Modular Sources

`yamaha`, `lg`, `appletv`, and `sonos` are uniform sources ([source adapters](../src/sources/adapters.mjs)). Each publishes a normalized observation. An Apple Health–style resolver dedupes those observations and picks one value per field (now playing, input label, video badge, codec, sample rate, bit depth, bitrate) using a fixed priority, then [frame.mjs](../src/display/frame.mjs) renders that single state. Yamaha wins codec and rate when it has them, and Sonos can still fill in a missing bit depth. Apple TV wins the label and title on a shared input. LG supplies `DV` / `HDR` / `SDR`.

Media sources publish a normalized `playbackState`. The resolver accepts a title only when that observation reports `playing`, `seeking`, or `loading`. For `paused`, `stopped`, `idle`, missing, or unrecognized states, it skips the title and tries the next source in priority order. LG and Yamaha inputs without NetUSB playback can omit the field. Live LG video and Yamaha wire audio remain available whenever their sources are active. Apple TV MRP audio requires active playback, and Apple Music catalog lookup requires `playing`. A standalone Sonos room goes to standby on pause, stop, or no media. Those transport states also skip the Sonos position and media requests.

One `avr-tidbyt.service` can drive several Tidbyts. Copy [displays.json.example](../examples/displays.json.example) to `displays.json` (gitignored). Each display requires `deviceId` or `deviceIdEnv`. Point `deviceIdEnv` at `TIDBYT_DEVICE_ID` or `TIDBYT_DEVICE_ID_SUFFIX`, and `tokenEnv` at `TIDBYT_API_TOKEN` or `TIDBYT_API_TOKEN_SUFFIX`. A single-display setup with no `displays.json` still uses `TIDBYT_DEVICE_ID` from `.env`. `TIDBYT_API_BASE` is the only API base (default `https://api.tidbyt.com/v0/devices`). HTTPS is allowed for Tidbyt Cloud or an HTTPS Tronbyt. Plain HTTP is allowed only for loopback, private, link-local, Tailscale, or `.local` hosts. Raw tokens, client keys, credentials, and unknown keys are rejected in `displays.json`. `npm run probe`, `preview`, `push`, `watch`, and `start` accept `--display <id>` and reject unknown flags. Preview with more than one display requires that flag. With no `displays.json`, the service keeps using `.env`: `AVR_IP` (default `yamaha.local`) plus optional LG, Apple TV, and `SONOS_PORT_*`. Set `SONOS_IP` and leave `AVR_IP` empty for a standalone Sonos room with no receiver.

## Apple Music lookup and bit depth

An Apple TV can report the playing track’s audio format directly. A Yamaha receiver reports the signal arriving at its input. These can differ, for example when the Apple TV decodes ALAC and sends PCM over HDMI. An `ALAC` badge can describe the source track while the sample rate comes from the receiver.

When playback metadata is incomplete, the service can query Apple’s US music catalog. A Sonos song ID is sent to `itunes.apple.com` when available. If the ID is missing or the lookup misses, the service can search using the track title and any artist and album text. It then reads the matching song page on `music.apple.com`. These requests also apply when using a self-hosted Tronbyt.

| Reading | How to interpret it |
| --- | --- |
| Apple TV reports ALAC and a bit depth | The display can use the reported depth when the source and receiver rates agree or one rate is unknown. |
| Apple Music on Apple TV shows `24 BIT` | If no applicable depth is available, PCM above 48 kHz or a hi-res catalog badge can supply an assumed 24-bit depth. A catalog badge describes the available recording. |
| Apple Music on Sonos shows `ALAC` | If Sonos omits format details, a lossless catalog match can supply the codec label. The catalog fallback supplies no bit depth. |

## LG pairing permissions

Before accepting the webOS prompt, be aware that the pairing manifest requests TV power and input control, keyboard and mouse access, app launch, and settings writes, among other permissions. The full list is in `PAIRING_MANIFEST`. [LG integration](../src/sources/lg.mjs)

During polling the service reads power state and picture mode. A diagnostic probe also reads the foreground app on an active TV. The minimum permission set for these reads across supported firmware is unverified. Pairing saves the client key in `.env`. Later connections verify the stored certificate pin before sending the key.

## Commands

- `npm test` — run the unit tests
- `npm run probe` — print raw live JSON from every configured display (`-- --display <id>` for one)
- `npm run pin-lg-cert` — pin `LG_TV_CERT_FINGERPRINT` into the local `.env` (no pairing prompt). `-- --rotate` replaces a pin after a TV cert change. `-- --remote <host>` also updates that host's `.env`
- `npm run preview` — render current live state to `frame.webp`. One display: `npm run preview` or `npm run preview -- frame.webp`. Several displays: `npm run preview -- --display <id>` (optional output path after the id). Standby writes no file.
- `npm run push` — push one live frame to Tidbyt now
- `npm run watch` — poll continuously without pushing to Tidbyt
- `npm run start` — poll continuously and push changes to Tidbyt

## 24/7 systemd Deployment
Set `User=` to an existing account that can read `.env` and `WorkingDirectory=` to the checkout containing it. The template uses `avr-tidbyt` and `/opt/avr-tidbyt`. Confirm that Node.js 22.9 or newer is on the service’s PATH, then install the unit. [Service template](../avr-tidbyt.service)

```bash
sudo cp avr-tidbyt.service /etc/systemd/system/avr-tidbyt.service
sudo systemctl daemon-reload
sudo systemctl enable --now avr-tidbyt
journalctl -u avr-tidbyt -f
```

The unit runs with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=read-only`, and a `0077` umask. Journald captures stdout and stderr.
