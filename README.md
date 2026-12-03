# avr-tidbyt

Turn a 64×32 Tidbyt or Tronbyt into a Now Playing display for your home theater or a standalone Sonos room. See the track and artist, audio codec, sample rate and bit depth when available, and the Dolby Vision, HDR, or SDR mode reported by an LG TV.

![Demo cycling through music and movie playback on the display](assets/demo.gif)

## Get started

Use a computer that can reach your A/V gear, with Node.js 22.9 or newer and npm. Install Python 3 as `python3` for the test suite or the optional Apple TV bridge. The service supports Yamaha MusicCast receivers, Sonos S2, Apple TV 4K, and LG webOS. Pick the devices you have. [Manual setup and pairing](SETUP.md#manual-setup)

```sh
git clone https://github.com/lichliter/avr-tidbyt.git
cd avr-tidbyt
npm ci
cp .env.example .env
chmod 600 .env
```

For a single display, edit `.env`. Set `AVR_IP` for a Yamaha receiver, or clear it and set `SONOS_IP` for a standalone speaker. Add the device ID and API token for your Tidbyt or Tronbyt. Start playback, then run:

```sh
npm test
npm run preview    # Writes frame.webp
npm run push       # Sends the current frame to your display
```

For multiple displays, copy and adapt the room definitions in `displays.json.example`. Preview a room by its configured ID, for example `npm run preview -- --display living-room`. [Multi-display configuration](SETUP.md#displays--modular-sources)

## Set it up with your coding agent

Paste this into your coding agent from inside the checkout:

```text
Set up avr-tidbyt for my home. Ask which A/V devices and displays I have and whether I use Tidbyt Cloud or Tronbyt. Follow SETUP.md for device discovery, pairing, and configuration. Keep credentials in .env and reference them by variable name in displays.json. If I have unsupported gear, help me add an adapter using sources.mjs and resolver.mjs. Run npm test. Verify one display with npm run preview, or select a room with npm run preview -- --display <id> for a multi-display setup. Help me install the background service once the preview looks right.
```

Apple Music can use catalog data to fill in a lossless badge. See [how to read the audio labels](SETUP.md#apple-music-lookup-and-bit-depth) and [which permissions LG pairing requests](SETUP.md#lg-pairing-permissions).

[MIT license](LICENSE)
