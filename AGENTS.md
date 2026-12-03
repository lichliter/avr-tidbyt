# Contributor notes

The service polls home A/V devices and renders 64×32 frames for Tidbyt and Tronbyt displays. See [SETUP.md](docs/SETUP.md) for device pairing and configuration.

- Run `npm ci` and `npm test` with Node.js 22.9 or newer and Python 3.
- Implement source adapters in `src/sources/adapters.mjs`, field selection in `src/display/resolver.mjs`, and layout in `src/display/frame.mjs`. Check long titles, missing metadata, and standby cleanup when changing display behavior.
- Keep device credentials in the ignored `.env` file. Use environment variable names for secret references in `displays.json`.
- Verify the LG TV’s SHA-256 certificate pin before opening a WebSocket or sending any SSAP message, including a stored client key.
