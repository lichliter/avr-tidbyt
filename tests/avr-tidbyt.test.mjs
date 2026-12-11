import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import tls from 'node:tls';
import { parseEnv } from 'node:util';
import { EventEmitter } from 'node:events';
import sharp from 'sharp';
import { WebSocketServer } from 'ws';
import {
  appleMusicAudioOverride,
  createAppleMusicLookup,
  normalizeAppleMusicKey,
  parseAppleMusicBadges,
  pickBestItunesMatch,
} from '../src/services/apple-music.mjs';
import {
  AppleTvClient,
  appleMusicNowPlaying,
  appleTvNowPlaying,
  isAppleMusicApp,
  parseAppleTvLine,
  pairAppleTv,
  readAppleTvOnce,
  shouldPollAppleTv,
} from '../src/sources/appletv.mjs';
import {
  annotateNetError,
  buildRemoteEnvScript,
  cleanBitDepth,
  cleanBitrate,
  cleanSampleRate,
  codecBadge,
  createStateStabilizer,
  createWakeableSleep,
  displayInputName,
  parseDisplayArgs,
  parseMillisEnv,
  parsePinLgCertArgs,
  prefixLogger,
  publishChanged,
  pushDisplays,
  runControllers,
  runWatch,
  readState,
  selectDisplays,
  startControllers,
  shouldPollSonos,
  upsertRemoteEnv,
  normalizeDeviceHost,
  tidbytClient,
} from '../avr-tidbyt.mjs';
import { assertTidbytApiBase, loadDisplayConfigs } from '../src/config.mjs';
import {
  DEFAULT_PRIORITIES,
  matchesInput,
  resolveDisplayState,
  SOURCE_TYPES,
} from '../src/display/resolver.mjs';
import { createDisplayController } from '../src/services/display-controller.mjs';
import { appleTvObservation, createLgSource, createSonosSource, createYamahaSource } from '../src/sources/adapters.mjs';
import { readBoundedBody, readBoundedJson } from '../src/http.mjs';
import { buildMarqueePlan, formatMusicFooter, formatRateLine, renderFrame } from '../src/display/frame.mjs';
import {
  LgClient,
  LG_PIN_REQUIRED,
  assertClientKeyPinned,
  checkLgFingerprint,
  classifyDynamicRange,
  openSocket,
  lgPowerStatus,
  pairLg,
  pinLgCert,
  readPeerFingerprint,
  readLgOnce,
  upsertEnvFile,
  validateClientKey,
} from '../src/sources/lg.mjs';
import {
  decodeXml,
  detectSonosService,
  extractAppleMusicTrackId,
  extractXmlTag,
  inferSonosAudio,
  parseSonosPosition,
  parseSonosStreamInfo,
  readSonosNowPlaying,
  resolveSonosCoordinator,
  trackFromPositionXml,
  xmlTag,
} from '../src/sources/sonos.mjs';

const fingerprint = 'AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89';
const atvBridgePath = fileURLToPath(new URL('../src/sources/atv-bridge.py', import.meta.url));

function fakeWs(seen) {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.peerFingerprint256 = fingerprint;
  ws.send = (raw, cb) => {
    const msg = JSON.parse(String(raw));
    seen?.push(msg.uri || msg.type);
    let reply;
    if (msg.type === 'register') reply = { id: msg.id, type: 'registered' };
    else if (String(msg.uri).includes('tvpower')) {
      reply = { id: msg.id, type: 'response', payload: { state: 'Active' } };
    } else if (String(msg.uri).includes('getSystemSettings')) {
      reply = { id: msg.id, type: 'response', payload: { settings: { pictureMode: 'cinema' } } };
    } else {
      reply = { id: msg.id, type: 'error', error: `unexpected ${msg.uri}` };
    }
    queueMicrotask(() => ws.emit('message', JSON.stringify(reply)));
    if (typeof cb === 'function') cb();
  };
  ws.close = () => {
    ws.readyState = 3;
  };
  ws.terminate = ws.close;
  return ws;
}

test('LG cooldown polls do not extend the deadline and a later poll retries', async () => {
  let now = 1_000_000;
  let connects = 0;
  const seen = [];
  const logs = [];
  const client = new LgClient({
    host: 'lg.example',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    retryCooldownMs: 15000,
    timeoutMs: 1000,
    now: () => now,
    log: (level, message) => logs.push([level, message]),
    openSocket: async () => {
      connects += 1;
      if (connects === 1) throw new Error('connect refused');
      return fakeWs(seen);
    },
  });

  try {
    assert.equal(await client.readVideoState(), null);
    assert.equal(connects, 1);
    const deadline = client.nextConnectAt;
    assert.equal(deadline, now + 15000);

    for (const step of [4000, 8000, 12000]) {
      now = 1_000_000 + step;
      assert.equal(await client.readVideoState(), null);
      assert.equal(connects, 1, `poll at +${step}ms must not reconnect`);
      assert.equal(client.nextConnectAt, deadline, `poll at +${step}ms must not extend cooldown`);
    }

    now = 1_000_000 + 16000;
    const state = await client.readVideoState();
    assert.equal(connects, 2);
    assert.equal(state?.dynamicRange, 'SDR');
    assert.equal(state?.pictureMode, 'cinema');
    assert.equal(state?.appId, null);
    assert.deepEqual(seen, [
      'register',
      'ssap://com.webos.service.tvpower/power/getPowerState',
      'ssap://settings/getSystemSettings',
    ]);
    assert.equal(logs.filter(([level]) => level === 'error').length, 1);
    assert.equal(logs.at(-1)[0], 'info');
    assert.match(logs.at(-1)[1], /LG recovered/);
  } finally {
    client.close();
  }
});

test('classifyDynamicRange maps known picture modes and logs unknown modes once', (t) => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  assert.equal(classifyDynamicRange('Dolby Vision'), 'DV');
  assert.equal(classifyDynamicRange('dolbyHdrCinema'), 'DV');
  assert.equal(classifyDynamicRange('HDR10'), 'HDR');
  assert.equal(classifyDynamicRange('hdrCinema'), 'HDR');
  for (const mode of ['cinema', 'expert', 'expert1', 'expert2', 'filmMaker', 'game', 'standard', 'vivid', 'eco', 'aps', 'sports', 'photo', 'isf-dark', 'normal']) {
    assert.equal(classifyDynamicRange(mode), 'SDR', mode);
  }
  assert.equal(classifyDynamicRange(''), null);
  assert.equal(classifyDynamicRange(null), null);
  assert.equal(classifyDynamicRange('custom-bright'), null);
  assert.equal(classifyDynamicRange('custom-bright'), null);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /custom-bright/);
});

test('validateClientKey accepts only the LG key alphabet', () => {
  assert.equal(validateClientKey('abcd1234'), 'abcd1234');
  assert.equal(validateClientKey('ok_key-1'), 'ok_key-1');
  assert.equal(validateClientKey('a'.repeat(128)), 'a'.repeat(128));
  assert.throws(() => validateClientKey('short'), /Invalid LG client key/);
  assert.throws(() => validateClientKey('bad key!'), /Invalid LG client key/);
  assert.throws(() => validateClientKey(`${'a'.repeat(129)}`), /Invalid LG client key/);
  assert.throws(() => validateClientKey('line\nbreak'), /Invalid LG client key/);
});

test('upsertEnvFile treats only ENOENT as empty and writes mode 0600', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-env-'));
  try {
    await assert.rejects(() => upsertEnvFile(dir, { LG_TV_IP: '192.0.2.51' }));
    const envPath = path.join(dir, '.env');
    await writeFile(envPath, 'FOO=bar\nLG_CLIENT_KEY=old-key-value\n', { mode: 0o644 });
    await chmod(envPath, 0o644);
    await upsertEnvFile(envPath, {
      LG_CLIENT_KEY: 'abcdefgh',
      LG_TV_CERT_FINGERPRINT: fingerprint,
    });
    const text = await readFile(envPath, 'utf8');
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, /^LG_CLIENT_KEY=abcdefgh$/m);
    assert.doesNotMatch(text, /old-key-value/);
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.equal((await stat(envPath)).mode & 0o777, 0o600);
    const missing = path.join(dir, 'missing.env');
    await upsertEnvFile(missing, { LG_TV_IP: '192.0.2.51' });
    assert.match(await readFile(missing, 'utf8'), /^LG_TV_IP=192\.0\.2\.51$/m);
    assert.equal((await stat(missing)).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sonos XML decodes hex, decimal, named entities, and surrogate pairs', () => {
  assert.equal(decodeXml('Caf&#xE9; &#233; &amp; &lt;&gt;&quot;&apos;'), 'Café é & <>"\'');
  assert.equal(decodeXml('&#x1F600;'), '\u{1F600}');
  assert.equal(decodeXml('&#xD83D;&#xDE00;'), '\u{1F600}');
  assert.equal(decodeXml('&#55357;&#56832;'), '\u{1F600}');
  assert.equal(decodeXml('&#55357;X&#56832; &unknown; &#x110000;'), '\ud83dX\ude00 &unknown; &#x110000;');
  assert.equal(decodeXml('&#x1F600;'), String.fromCodePoint(0x1F600));

  const soap = '<s:Envelope><TrackMetaData>'
    + '&lt;DIDL-Lite&gt;&lt;item&gt;'
    + '&lt;dc:title&gt;Caf&amp;#x1F600;&lt;/dc:title&gt;'
    + '&lt;dc:creator&gt;A &amp;amp; B&lt;/dc:creator&gt;'
    + '&lt;upnp:album&gt;Live &amp;amp; Rare&lt;/upnp:album&gt;'
    + '&lt;/item&gt;&lt;/DIDL-Lite&gt;'
    + '</TrackMetaData></s:Envelope>';
  assert.deepEqual(trackFromPositionXml(soap), {
    track: 'Caf\u{1F600}',
    artist: 'A & B',
    album: 'Live & Rare',
  });
});

test('Sonos streamInfo extracts bit depth and sample rate when present', () => {
  assert.deepEqual(parseSonosStreamInfo('bd:24,sr:44100,c:0,l:1,d:0'), {
    bitDepth: '24 BIT',
    sampleRate: '44.1 KHZ',
  });
  assert.deepEqual(parseSonosStreamInfo('bd:16,sr:48000,c:0,l:1,d:0'), {
    bitDepth: '16 BIT',
    sampleRate: '48 KHZ',
  });
  assert.deepEqual(parseSonosStreamInfo('bd:0,sr:44100,c:0,l:0,d:0'), {
    bitDepth: null,
    sampleRate: '44.1 KHZ',
  });
  assert.equal(parseSonosStreamInfo('bd:0,sr:0'), null);
  assert.equal(parseSonosStreamInfo(''), null);

  const soap = '<s:Envelope><TrackMetaData>'
    + '&lt;DIDL-Lite&gt;&lt;item&gt;'
    + '&lt;dc:title&gt;Nature Boy&lt;/dc:title&gt;'
    + '&lt;dc:creator&gt;Nils Landgren&lt;/dc:creator&gt;'
    + '&lt;upnp:album&gt;Sentimental Journey&lt;/upnp:album&gt;'
    + '&lt;r:streamInfo&gt;bd:24,sr:44100,c:0,l:1,d:0&lt;/r:streamInfo&gt;'
    + '&lt;/item&gt;&lt;/DIDL-Lite&gt;'
    + '</TrackMetaData></s:Envelope>';
  assert.deepEqual(trackFromPositionXml(soap), {
    track: 'Nature Boy',
    artist: 'Nils Landgren',
    album: 'Sentimental Journey',
    bitDepth: '24 BIT',
    sampleRate: '44.1 KHZ',
  });
});

test('POLL_MS and TIMEOUT_MS must be integers from 1000 to 2147483647', () => {
  assert.equal(parseMillisEnv('POLL_MS', undefined, 4000), 4000);
  assert.equal(parseMillisEnv('POLL_MS', '', 4000), 4000);
  assert.equal(parseMillisEnv('TIMEOUT_MS', '5000', 5000), 5000);
  assert.equal(parseMillisEnv('POLL_MS', '1000', 4000), 1000);
  assert.equal(parseMillisEnv('TIMEOUT_MS', '2147483647', 5000), 2147483647);
  assert.throws(() => parseMillisEnv('POLL_MS', '999', 4000), /POLL_MS must be an integer from 1000 to 2147483647/);
  assert.throws(() => parseMillisEnv('TIMEOUT_MS', 'nope', 5000), /TIMEOUT_MS must be an integer from 1000 to 2147483647/);
  assert.throws(() => parseMillisEnv('TIMEOUT_MS', 'Infinity', 5000), /TIMEOUT_MS must be an integer from 1000 to 2147483647/);
  assert.throws(() => parseMillisEnv('POLL_MS', '1000.5', 4000), /POLL_MS must be an integer from 1000 to 2147483647/);
  assert.throws(() => parseMillisEnv('TIMEOUT_MS', '2147483648', 5000), /TIMEOUT_MS must be an integer from 1000 to 2147483647/);
});

test('timeout errors name the endpoint', () => {
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  assert.equal(annotateNetError(timeout, 'Yamaha main/getStatus').message, 'Yamaha main/getStatus timed out');
  assert.equal(annotateNetError(timeout, 'Tidbyt push').message, 'Tidbyt push timed out');
  const refused = new Error('connect ECONNREFUSED');
  assert.equal(annotateNetError(refused, 'Yamaha main/getStatus').message, 'Yamaha main/getStatus failed: connect ECONNREFUSED');
});

test('DSD is orange, PCM is green, and Atmos is purple', () => {
  assert.equal(codecBadge({ format: 'DSD 2.8 MHz' }, 'hdmi1').family, 'orange');
  assert.equal(codecBadge({ format: 'DSD' }, 'hdmi1').codec, 'DSD');
  assert.equal(codecBadge({ format: 'PCM' }, 'hdmi1').family, 'pcm');
  assert.equal(codecBadge({ format: 'DOLBY ATMOS' }, 'hdmi1').family, 'atmos');
  assert.equal(codecBadge({ format: 'DTS:X' }, 'hdmi1').family, 'orange');
});

test('AirPlay drops generic Digital codec while keeping real formats and errors', () => {
  assert.deepEqual(codecBadge({ error: 0, format: 'Digital' }, 'airplay'), { codec: null, family: 'other' });
  assert.deepEqual(codecBadge({ error: 0, format: 'Digital' }, 'AIRPLAY'), { codec: null, family: 'other' });
  assert.deepEqual(codecBadge({ error: 1, format: 'Digital' }, 'airplay'), { codec: 'NO SIGNAL', family: 'other' });
  assert.deepEqual(codecBadge({ error: 0, format: 'ALAC' }, 'airplay'), { codec: 'ALAC', family: 'orange' });
  assert.deepEqual(codecBadge({ error: 0, format: 'PCM' }, 'airplay'), { codec: 'PCM', family: 'pcm' });
  assert.deepEqual(codecBadge({ error: 0, format: 'Digital' }, 'hdmi1'), { codec: 'DIGITAL', family: 'orange' });
});

test('bit depth, bitrate, and sample rate parsers ignore placeholders and normalize values', () => {
  assert.equal(cleanSampleRate('---'), null);
  assert.equal(cleanSampleRate('48 kHz'), '48 KHZ');
  assert.equal(cleanBitDepth('---'), null);
  assert.equal(cleanBitDepth('0'), null);
  assert.equal(cleanBitDepth('0 bit'), null);
  assert.equal(cleanBitDepth(0), null);
  assert.equal(cleanBitDepth('16 bit'), '16 BIT');
  assert.equal(cleanBitDepth('24bit'), '24 BIT');
  assert.equal(cleanBitDepth('24-bit'), '24 BIT');
  assert.equal(cleanBitDepth(24), '24 BIT');
  assert.equal(cleanBitrate(0), null);
  assert.equal(cleanBitrate('---'), null);
  assert.equal(cleanBitrate('0 kbps'), null);
  assert.equal(cleanBitrate(320), '320 KBPS');
  assert.equal(cleanBitrate('1411'), '1411 KBPS');
  assert.equal(cleanBitrate('256 kbps'), '256 KBPS');
});

test('rate line and music footer show bit depth and bitrate next to frequency only when present', () => {
  assert.equal(formatRateLine({ sampleRate: null, bitDepth: null, bitrate: null }), '');
  assert.equal(formatRateLine({ sampleRate: '48 KHZ', bitDepth: null, bitrate: null }), '48 KHZ');
  assert.equal(formatRateLine({ sampleRate: '96 KHZ', bitDepth: '24 BIT', bitrate: null }), '24/96 KHZ');
  assert.equal(formatRateLine({ sampleRate: '44.1 KHZ', bitDepth: '16 BIT', bitrate: null }), '16/44.1 KHZ');
  assert.equal(formatRateLine({ sampleRate: '44.1 KHZ', bitDepth: null, bitrate: '320 KBPS' }), '44.1K 320KBPS');
  assert.equal(formatRateLine({ sampleRate: '96 KHZ', bitDepth: '24 BIT', bitrate: '2800 KBPS' }), '24/96K 2800K');
  assert.equal(formatRateLine({ sampleRate: null, bitDepth: '24 BIT', bitrate: null }), '24 BIT');
  assert.equal(formatRateLine({ sampleRate: null, bitDepth: null, bitrate: '320 KBPS' }), '320 KBPS');

  assert.equal(formatMusicFooter({ codec: null, sampleRate: null, bitDepth: null, bitrate: null }), '');
  assert.equal(formatMusicFooter({ codec: 'FLAC', sampleRate: '96 KHZ', bitDepth: '24 BIT', bitrate: null }), 'FLAC 24/96K');
  assert.equal(formatMusicFooter({ codec: 'PCM', sampleRate: '44.1 KHZ', bitDepth: '16 BIT', bitrate: '1411 KBPS' }), 'PCM 16/44.1K');
  assert.equal(formatMusicFooter({ codec: 'MP3', sampleRate: '44.1 KHZ', bitDepth: null, bitrate: '320 KBPS' }), 'MP3 44.1K 320K');
  assert.equal(formatMusicFooter({ codec: 'MP3', sampleRate: '48 KHZ', bitDepth: null, bitrate: '320 KBPS' }), 'MP3 48K 320KBPS');
  assert.equal(formatMusicFooter({ codec: null, sampleRate: '44.1 KHZ', bitDepth: null, bitrate: '256 KBPS' }), '44.1K 256KBPS');
});

test('Apple TV ALAC keeps bit depth and truncates fractional kHz only when space requires it', async () => {
  const state = { input: 'APPLE TV', family: 'pcm', codec: 'ALAC', bitDepth: '24 BIT' };
  const pixels = frame => sharp(frame).removeAlpha().raw().toBuffer();
  const cases = [
    ['HDR', '192', '24/192'],
    ['HDR', '96', '24/96'],
    ['HDR', '176.4', '24/176'],
    ['HDR', '88.2', '24/88'],
    ['DV', '88.2', '24/88.2'],
    ['?', '176.4', '24/176.4'],
  ];
  for (const [video, rate, label] of cases) {
    const actual = await pixels(await renderFrame({ ...state, video, sampleRate: rate + ' KHZ' }));
    const expected = await pixels(await renderFrame({ ...state, video, bitDepth: null }));
    const labelOnly = await pixels(await renderFrame({ ...state, video, codec: label, bitDepth: null }));
    const audioX = 9 + video.length * 4;
    const rateX = audioX + 18;
    for (let y = 16; y < 21; y++) {
      const row = y * 64;
      labelOnly.copy(expected, (row + rateX) * 3, (row + audioX) * 3, (row + audioX + 62 - rateX) * 3);
    }
    assert.deepEqual(actual, expected);
  }
});

test('AirPlay renders no generic Digital footer or badge when codec and rates are missing', async () => {
  const airplay = codecBadge({ error: 0, format: 'Digital' }, 'airplay');
  const musicWebp = await renderFrame({
    power: 'on',
    input: 'AirPlay',
    mute: false,
    ...airplay,
    sampleRate: null,
    bitDepth: null,
    bitrate: null,
    video: null,
    nowPlaying: { track: 'Sparkle Tape Break Up', artist: 'Hiatus Kaiyote', album: 'Mood Valiant' },
  });
  assert.equal(await hasColorInRows(musicWebp, [148, 170, 190], 15, 23), false);
  assert.equal(await hasColor(musicWebp, [255, 168, 72]), false);

  const idleWebp = await renderFrame({
    power: 'on',
    input: 'AirPlay',
    mute: false,
    ...airplay,
    sampleRate: null,
    bitDepth: null,
    bitrate: null,
    video: null,
    nowPlaying: null,
  });
  assert.equal(await hasNonBackgroundInRows(idleWebp, [6, 10, 16], 0, 23), false);
  assert.equal(await hasColorInRows(idleWebp, [34, 46, 60], 23, 24), true);
  assert.equal(await hasColorInRect(idleWebp, [228, 236, 244], 0, 32, 25, 30), false);
  assert.equal(await hasColorInRect(idleWebp, [228, 236, 244], 32, 64, 25, 30), true);
});

test('bottom bar draws divider above right-aligned input and puts MUTE on the left', async () => {
  const webp = await renderFrame({
    power: 'on',
    input: 'TV',
    mute: true,
    codec: 'PCM',
    family: 'pcm',
    sampleRate: '48 KHZ',
    bitDepth: null,
    bitrate: null,
    video: 'SDR',
    nowPlaying: null,
  });
  assert.equal(await hasColorInRows(webp, [34, 46, 60], 23, 24), true);
  assert.equal(await hasColorInRect(webp, [255, 158, 74], 2, 20, 25, 30), true);
  assert.equal(await hasColorInRect(webp, [228, 236, 244], 0, 50, 25, 30), false);
  assert.equal(await hasColorInRect(webp, [228, 236, 244], 54, 63, 25, 30), true);
});

test('Sonos polling requires an explicit input list', () => {
  assert.equal(shouldPollSonos('audio1', '192.0.2.52', ''), false);
  assert.equal(shouldPollSonos('audio2', '192.0.2.52', undefined), false);
  assert.equal(shouldPollSonos('audio1', '', 'audio1'), false);
  assert.equal(shouldPollSonos('audio1', '192.0.2.52', 'audio1'), true);
  assert.equal(shouldPollSonos('AUDIO2', '192.0.2.52', 'audio1, audio2'), true);
  assert.equal(shouldPollSonos('audio3', '192.0.2.52', 'audio1'), false);
});

test('displayInputName uses the active Sonos service and falls back to SONOS', () => {
  const playing = { track: 'Say It.', artist: 'FKJ', album: '', service: 'SPOTIFY' };
  assert.equal(displayInputName({ input: 'audio3', input_text: 'SONOS PORT' }, playing), 'SPOTIFY');
  assert.equal(displayInputName({ input: 'audio3', input_text: 'AUDIO3' }, { track: 'Say It.' }), 'SONOS');
  assert.equal(displayInputName({ input: 'audio3', input_text: 'SONOS PORT' }, null), 'SONOS PORT');
  assert.equal(displayInputName({ input: 'hdmi1', input_text: 'APPLE TV' }, null), 'APPLE TV');
  assert.equal(displayInputName({ input: 'hdmi1', input_text: 'HDMI1' }, playing, true), 'APPLE TV');
});

test('music mode keeps artist color consistent and colors the codec line instead', async () => {
  const artistRgb = [160, 188, 214];
  const atmosWebp = await renderFrame({
    power: 'on',
    input: 'APPLE MUSIC',
    mute: false,
    codec: 'DOLBY ATMOS',
    family: 'atmos',
    sampleRate: '48 KHZ',
    bitDepth: null,
    bitrate: null,
    video: null,
    nowPlaying: { track: 'Riders on the Storm', artist: 'The Doors', album: 'L.A. Woman' },
  });
  assert.equal(await hasColorInRows(atmosWebp, artistRgb, 9, 14), true);
  assert.equal(await hasColorInRows(atmosWebp, [208, 134, 255], 9, 14), false);
  assert.equal(await hasColorInRows(atmosWebp, [208, 134, 255], 16, 21), true);

  const pcmWebp = await renderFrame({
    power: 'on',
    input: 'SONOS PORT',
    mute: false,
    codec: 'PCM',
    family: 'pcm',
    sampleRate: '44.1 KHZ',
    bitDepth: '24 BIT',
    bitrate: null,
    video: null,
    nowPlaying: { track: 'Fragile', artist: 'Nils Landgren', album: 'Sentimental Journey' },
  });
  assert.equal(await hasColorInRows(pcmWebp, artistRgb, 9, 14), true);
  assert.equal(await hasColorInRows(pcmWebp, [104, 224, 152], 9, 14), false);
  assert.equal(await hasColorInRows(pcmWebp, [104, 224, 152], 16, 21), true);
});

test('Apple Music catalog matching, audioBadges parsing, overrides, and caching work', async () => {
  assert.equal(
    normalizeAppleMusicKey({ track: 'Get Lucky (feat. Pharrell)', artist: 'Daft Punk', album: 'Random Access Memories' }),
    'daft punk|get lucky|random access memories',
  );
  const picked = pickBestItunesMatch([
    { trackName: 'Other Song', artistName: 'Daft Punk', collectionName: 'RAM', trackViewUrl: 'https://music.apple.com/us/album/x/1' },
    { trackName: 'So What', artistName: 'Miles Davis', collectionName: 'Kind of Blue', trackViewUrl: 'https://music.apple.com/us/album/so-what/1?i=2' },
    { trackName: 'So What', artistName: 'Miles Davis', collectionName: 'Kind of Blue', trackViewUrl: 'https://evil.example/so-what' },
  ], { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' });
  assert.equal(picked?.trackViewUrl, 'https://music.apple.com/us/album/so-what/1?i=2');

  const html = '<script id="serialized-server-data">{"id":"2","audioBadges":{"dolbyAtmos":true,"dolbyAudio":false,"lossless":true,"hiResLossless":true,"digitalMaster":true}}</script>';
  assert.deepEqual(parseAppleMusicBadges(html), {
    dolbyAtmos: true,
    lossless: true,
    hiResLossless: true,
  });
  assert.equal(parseAppleMusicBadges('<html>no badges</html>'), null);

  assert.deepEqual(
    appleMusicAudioOverride({ dolbyAtmos: true, lossless: true, hiResLossless: true }, { codec: 'PCM', family: 'pcm', bitDepth: null }),
    { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT' },
  );
  assert.deepEqual(
    appleMusicAudioOverride({ dolbyAtmos: false, lossless: true, hiResLossless: false }, { codec: 'PCM', family: 'pcm', bitDepth: null }),
    { codec: 'ALAC', family: 'pcm' },
  );
  assert.deepEqual(
    appleMusicAudioOverride({ dolbyAtmos: false, lossless: true, hiResLossless: false }, { codec: 'PCM', family: 'pcm', sampleRate: '192 KHZ', bitDepth: null }),
    { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT' },
  );
  assert.deepEqual(
    appleMusicAudioOverride(null, { codec: 'PCM', family: 'pcm', sampleRate: '96 KHZ', bitDepth: null }),
    { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT' },
  );
  assert.deepEqual(
    appleMusicAudioOverride({ dolbyAtmos: true, lossless: true, hiResLossless: true }, { codec: 'DOLBY ATMOS', family: 'atmos', bitDepth: null }),
    {},
  );

  let fetches = 0;
  const lookup = createAppleMusicLookup({
    fetchImpl: async (url) => {
      fetches += 1;
      if (url.startsWith('https://itunes.apple.com/search')) {
        return new Response(JSON.stringify({
          results: [{
            trackName: 'So What',
            artistName: 'Miles Davis',
            collectionName: 'Kind of Blue',
            trackViewUrl: 'https://music.apple.com/us/album/so-what/1?i=2',
          }],
        }));
      }
      return new Response(html);
    },
  });
  const first = await lookup.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' });
  const second = await lookup.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' });
  assert.equal(fetches, 2);
  assert.deepEqual(first, { dolbyAtmos: true, lossless: true, hiResLossless: true });
  assert.deepEqual(second, first);
});

test('Apple TV keeps the format row and source across playing, paused and idle frames', async () => {
  const resolveTrack = async (metadata, state) => {
    const observation = appleTvObservation({ ok: true, ...metadata, state });
    return (await resolveDisplayState([observation])).nowPlaying;
  };
  const show = { appId: 'com.amazon.aiv.AIVApp', track: 'The Expanse', artist: 'S4 E5 Oppressor' };
  const playing = await resolveTrack(show, 'playing');
  const paused = await resolveTrack(show, 'paused');
  assert.deepEqual(playing, { track: show.track, artist: show.artist, album: '' });
  assert.equal(paused, null);
  assert.deepEqual(await resolveTrack(show, 'seeking'), playing);
  assert.deepEqual(await resolveTrack(show, 'loading'), playing);

  const netflix = { appId: 'com.netflix.Netflix', appName: 'Netflix' };
  const netflixPlaying = await resolveTrack(netflix, 'playing');
  assert.deepEqual(netflixPlaying, { track: 'Netflix', artist: '', album: '' });
  assert.equal(await resolveTrack(netflix, 'paused'), null);
  assert.deepEqual(await resolveTrack(netflix, 'seeking'), netflixPlaying);
  assert.equal(await resolveTrack(netflix, 'idle'), null);
  assert.equal(await resolveTrack(netflix, 'stopped'), null);
  assert.deepEqual(await resolveTrack({}, 'playing'), { track: 'PLAYING', artist: '', album: '' });
  assert.equal(await resolveTrack({}, 'loading'), null);
  // Apple Music fallback app name must not trigger Apple Music track lookup
  assert.equal(
    appleMusicNowPlaying({ ok: true, appId: 'com.apple.TVMusic', appName: 'Music', state: 'playing', track: '', artist: '', album: '' }),
    null,
  );

  const state = { input: 'APPLE TV', codec: 'PCM', family: 'pcm', sampleRate: '48 KHZ', video: 'HDR' };
  const frame = nowPlaying => renderFrame({ ...state, nowPlaying });
  const [active, stopped, appOnly, idle] = await Promise.all([
    frame(playing), frame(paused), frame(netflixPlaying), frame(null),
  ]);
  assert.deepEqual(stopped, idle);
  assert.equal(await hasColorInRows(appOnly, [242, 246, 250], 2, 7), true);
  assert.equal(await hasNonBackgroundInRows(appOnly, [6, 10, 16], 9, 14), false);
  assert.equal(await hasColorInRows(idle, [148, 170, 190], 2, 7), true);
  assert.equal(await hasNonBackgroundInRows(idle, [6, 10, 16], 9, 14), false);
  assert.equal(await hasColorInRows(idle, [68, 36, 12], 15, 22), true);
  assert.equal(await hasColorInRows(idle, [104, 224, 152], 16, 21), true);
  const unknown = await renderFrame({ ...state, video: null, nowPlaying: null });
  assert.equal(await hasColorInRows(unknown, [28, 38, 50], 15, 22), true);
  const footer = webp => sharp(webp).extract({ left: 0, top: 15, width: 64, height: 17 }).raw().toBuffer();
  assert.deepEqual(await footer(active), await footer(idle));
  assert.deepEqual(await footer(stopped), await footer(idle));
  assert.deepEqual(await footer(appOnly), await footer(idle));
});

test('Apple TV renders the app name when the title has no supported glyphs', async () => {
  const state = { input: 'APPLE TV', video: 'HDR', codec: 'PCM' };
  const render = (track, appName) => renderFrame({
    ...state, nowPlaying: appleTvNowPlaying({ state: 'playing', track, appName }),
  });
  assert.deepEqual(await render('東京', 'Netflix'), await render('Netflix'));
  assert.deepEqual(await render('東京', '映画'), await render('MEDIA'));
  assert.deepEqual(await render('Amélie', 'Netflix'), await render('AMELIE'));
});

test('unavailable Apple TV metadata has a distinct dim title and keeps the format and source rows', async () => {
  const state = { input: 'APPLE TV', video: 'DV', codec: 'ATMOS', sampleRate: '48 KHZ' };
  const idle = await renderFrame(state);
  const missing = await renderFrame({ ...state, mediaUnavailable: true });
  const expected = await renderFrame({ ...state, nowPlaying: { track: 'UNAVAILABLE' } });
  const pixels = frame => sharp(frame).raw().removeAlpha().toBuffer();
  const [missingPx, idlePx, expectedPx] = await Promise.all([missing, idle, expected].map(pixels));
  const titleEnd = 64 * 7 * 3;
  const titleMask = rgb => rgb.subarray(0, titleEnd).map((v, i) => Number(v !== [6, 10, 16][i % 3]));
  assert.deepEqual(titleMask(missingPx), titleMask(expectedPx));
  assert.notDeepEqual(titleMask(missingPx), titleMask(idlePx));
  assert.deepEqual(missingPx.subarray(titleEnd), idlePx.subarray(titleEnd));
  assert.equal(await hasColorInRows(missing, [148, 170, 190], 2, 7), true);
});

test('Apple TV helper gates on input, filters to Apple Music app, and reconnects after cooldown', () => {
  assert.equal(shouldPollAppleTv('hdmi1', '192.0.2.53', 'hdmi1'), true);
  assert.equal(shouldPollAppleTv('hdmi2', '192.0.2.53', 'hdmi1'), false);
  assert.equal(shouldPollAppleTv('hdmi1', '192.0.2.53', ''), false);
  assert.equal(isAppleMusicApp('com.apple.TVMusic'), true);
  assert.equal(isAppleMusicApp('com.netflix.Netflix'), false);

  const musicState = parseAppleTvLine('{"ok":true,"appId":"com.apple.TVMusic","state":"playing","track":"So What","artist":"Miles Davis","album":"Kind of Blue"}');
  assert.deepEqual(appleMusicNowPlaying(musicState), { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' });
  assert.equal(appleMusicNowPlaying({ ...musicState, state: 'paused' }), null);
  assert.equal(appleMusicNowPlaying({ ...musicState, appId: 'com.netflix.Netflix' }), null);

  let now = 1_000_000;
  const stabilize = createStateStabilizer({ noSignalGraceMs: 4500, rateSkewGraceMs: 2500, now: () => now });
  const songA = {
    power: 'on', input: 'APPLE TV', appleMusicPlaying: true, codec: 'ALAC', family: 'pcm',
    sampleRate: '96 KHZ', bitDepth: '24 BIT',
    nowPlaying: { track: 'Journey', artist: 'FKJ', album: 'Tyber' },
  };
  assert.deepEqual(stabilize(songA), songA);
  now += 1500;
  // Brief HDMI NO SIGNAL during sample-rate switch is held
  assert.deepEqual(stabilize({ ...songA, codec: 'NO SIGNAL', family: 'other', sampleRate: null, bitDepth: null }), songA);
  now += 1500;
  // Rate flips to 192 KHZ before MRP sends the new track title -> held briefly
  assert.deepEqual(stabilize({ ...songA, sampleRate: '192 KHZ' }), songA);
  now += 1000;
  // New track arrives with 192 KHZ -> commits immediately as one clean transition
  const songB = {
    ...songA, sampleRate: '192 KHZ',
    nowPlaying: { track: 'Freddie Freeloader', artist: 'Miles Davis', album: 'Kind of Blue' },
  };
  assert.deepEqual(stabilize(songB), songB);
  // Sustained NO SIGNAL eventually commits once grace window elapses
  const noSig = { ...songB, codec: 'NO SIGNAL', family: 'other', sampleRate: null, bitDepth: null };
  now += 1000;
  assert.deepEqual(stabilize(noSig), songB);
  now += 5000;
  assert.deepEqual(stabilize(noSig), noSig);
  // Standby always commits immediately
  assert.deepEqual(stabilize({ power: 'standby' }), { power: 'standby' });

  let spawns = 0;
  const children = [];
  const client = new AppleTvClient({
    host: '192.0.2.53',
    airplayCredentials: 'cred-a',
    retryCooldownMs: 15000,
    now: () => now,
    log: () => {},
    spawnImpl: () => {
      spawns += 1;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new EventEmitter();
      child.stdin = { end() {} };
      child.kill = () => {};
      children.push(child);
      return child;
    },
  });
  try {
    assert.equal(client.readState(), null);
    assert.equal(spawns, 1);
    children[0].stdout.write(Buffer.from('{"ok":true,"appId":"com.apple.TVMusic","state":"playing","track":"So What","artist":"Miles Davis","album":"Kind of Blue"}\n'));
    assert.equal(client.readState()?.track, 'So What');
    children[0].emit('close', 1);
    assert.equal(client.readState(), null);
    assert.equal(spawns, 1);
    now += 16000;
    client.readState();
    assert.equal(spawns, 2);
  } finally {
    client.close();
  }
});

test('production watch republishes after a failed push when state returns to the last success', async () => {
  const stateA = { power: 'on', input: 'HDMI' };
  const stateB = { power: 'standby' };
  const states = [stateA, stateB, stateA];
  const published = [];
  const errors = [];
  const signal = { aborted: false };
  let reads = 0;
  await runWatch({
    readState: async () => states[reads++],
    publish: async (state) => {
      published.push(structuredClone(state));
      if (published.length === 2) throw new Error('Tidbyt push timed out');
    },
    sleep: async () => {
      if (reads >= states.length) signal.aborted = true;
    },
    signal,
    logger: {
      log() {},
      error(_stamp, message) { errors.push(message); },
    },
    pollMs: 1000,
    now: () => 0,
  });
  assert.equal(reads, 3);
  assert.deepEqual(published, [stateA, stateB, stateA]);
  assert.deepEqual(errors, ['Tidbyt push timed out']);
});

test('a failed Tidbyt publish invalidates the previous key so the next poll retries', async () => {
  let previous = await publishChanged(undefined, { power: 'on', input: 'HDMI' }, async () => {});
  assert.equal(previous, JSON.stringify({ power: 'on', input: 'HDMI' }));
  await assert.rejects(
    () => publishChanged(previous, { power: 'standby' }, async () => {
      throw new Error('Tidbyt delete timed out');
    }),
    /Tidbyt delete timed out/,
  );
  previous = undefined;
  let calls = 0;
  previous = await publishChanged(previous, { power: 'standby' }, async () => {
    calls += 1;
  });
  assert.equal(calls, 1);
  assert.equal(previous, JSON.stringify({ power: 'standby' }));
});

test('renders a 64x32 frame and paints DSD orange instead of PCM green', async () => {
  const dsd = codecBadge({ format: 'DSD' }, 'hdmi1');
  const pcm = codecBadge({ format: 'PCM' }, 'hdmi1');
  const dsdWebp = await renderFrame({
    power: 'on',
    input: 'HDMI1',
    mute: false,
    ...dsd,
    sampleRate: '2.8 MHz',
    video: 'HDR',
  });
  const pcmWebp = await renderFrame({
    power: 'on',
    input: 'HDMI1',
    mute: false,
    ...pcm,
    sampleRate: '48 kHz',
    video: 'SDR',
  });
  for (const webp of [dsdWebp, pcmWebp]) {
    const meta = await sharp(webp).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, 64);
    assert.equal(meta.height, 32);
  }
  assert.equal(await hasColor(dsdWebp, [68, 36, 12]), true);
  assert.equal(await hasColor(pcmWebp, [18, 52, 34]), true);
  assert.equal(await hasColor(pcmWebp, [68, 36, 12]), false);
});

test('checkLgFingerprint compares SHA-256 fingerprints before use', () => {
  assert.equal(checkLgFingerprint({ fingerprint256: fingerprint.toLowerCase() }, fingerprint), undefined);
  const error = checkLgFingerprint({ fingerprint256: fingerprint.replace(/^AB/, '00') }, fingerprint);
  assert.match(error.message, /fingerprint mismatch/);
  assert.equal(checkLgFingerprint({ fingerprint256: 'nope' }, ''), undefined);
});

test('openSocket rejects a certificate mismatch before any SSAP message', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lg-tls-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-nodes', '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });
  const server = https.createServer({
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  });
  const wss = new WebSocketServer({ server });
  let messages = 0;
  wss.on('connection', socket => {
    socket.on('message', () => {
      messages += 1;
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    const actual = await new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: '127.0.0.1',
        port,
        rejectUnauthorized: false,
        servername: 'localhost',
      }, () => {
        const value = socket.getPeerCertificate(false).fingerprint256;
        socket.end();
        resolve(value);
      });
      socket.once('error', reject);
    });
    const wrong = actual.startsWith('00') ? actual.replace(/^00/, '11') : actual.replace(/^[0-9A-F]{2}/, '00');
    await assert.rejects(
      () => openSocket({ host: '127.0.0.1', port, certFingerprint: wrong, timeoutMs: 2000 }),
      /fingerprint mismatch/,
    );
    assert.equal(messages, 0);
    const ws = await openSocket({ host: '127.0.0.1', port, certFingerprint: actual, timeoutMs: 2000 });
    assert.equal(messages, 0);
    assert.equal(ws.peerFingerprint256.toUpperCase(), actual.toUpperCase());
    ws.close();
  } finally {
    wss.close();
    server.close();
    await once(server, 'close');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remote env script updates only requested keys and does not print them', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-remote-env-'));
  const envPath = path.join(dir, '.env');
  const secret = 'super-secret-client-key';
  await writeFile(envPath, `FOO=bar\nLG_CLIENT_KEY=${secret}\n`, { mode: 0o644 });
  const script = buildRemoteEnvScript({
    remotePath: envPath,
    updates: { LG_TV_CERT_FINGERPRINT: fingerprint },
  });
  const child = spawn(process.execPath, ['--input-type=module'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [];
  const err = [];
  child.stdout.on('data', chunk => out.push(chunk));
  child.stderr.on('data', chunk => err.push(chunk));
  child.stdin.end(script);
  const [code] = await once(child, 'close');
  try {
    const stdout = Buffer.concat(out).toString('utf8');
    const stderr = Buffer.concat(err).toString('utf8');
    assert.equal(code, 0, stderr);
    assert.equal(stdout.trim(), 'remote-env-updated');
    assert.equal(stdout.includes(fingerprint), false);
    assert.equal(stdout.includes(secret), false);
    assert.equal(stderr.includes(secret), false);
    const text = await readFile(envPath, 'utf8');
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, new RegExp(`^LG_CLIENT_KEY=${secret}$`, 'm'));
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.equal((await stat(envPath)).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function runRemoteEnvScript(script) {
  const child = spawn(process.execPath, ['--input-type=module'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [];
  const err = [];
  child.stdout.on('data', chunk => out.push(chunk));
  child.stderr.on('data', chunk => err.push(chunk));
  child.stdin.end(script);
  const [code] = await once(child, 'close');
  return {
    code,
    stdout: Buffer.concat(out).toString('utf8'),
    stderr: Buffer.concat(err).toString('utf8'),
  };
}

test('remote env script leaves a matching pin unchanged and refuses a different one unless rotate is set', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-remote-pin-'));
  const envPath = path.join(dir, '.env');
  const other = fingerprint.replace(/^AB/, '00');
  const updates = { LG_TV_CERT_FINGERPRINT: fingerprint };
  try {
    const matching = [
      `FOO=bar\nLG_TV_CERT_FINGERPRINT=${fingerprint}\nLG_CLIENT_KEY=abcdefgh\n`,
      `FOO=bar\nexport LG_TV_CERT_FINGERPRINT=${fingerprint}\n`,
      `  export LG_TV_CERT_FINGERPRINT="${fingerprint.toLowerCase()}"\nFOO=bar\n`,
      `export LG_TV_CERT_FINGERPRINT='${fingerprint}'\n`,
      `LG_TV_CERT_FINGERPRINT=${other}\nexport LG_TV_CERT_FINGERPRINT="${fingerprint}"\n`,
    ];
    for (const original of matching) {
      await writeFile(envPath, original, { mode: 0o644 });
      await chmod(envPath, 0o644);
      const result = await runRemoteEnvScript(buildRemoteEnvScript({
        remotePath: envPath,
        updates,
        rotate: false,
      }));
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.trim(), 'remote-env-unchanged');
      assert.equal(result.stdout.includes(fingerprint), false);
      assert.equal(result.stderr.includes(fingerprint), false);
      assert.equal(await readFile(envPath, 'utf8'), original);
      assert.equal((await stat(envPath)).mode & 0o777, 0o644);
    }

    const mismatched = [
      `FOO=bar\nLG_TV_CERT_FINGERPRINT=${other}\n`,
      `export LG_TV_CERT_FINGERPRINT=${other}\n`,
      `export LG_TV_CERT_FINGERPRINT="${other}"\n`,
      `  export LG_TV_CERT_FINGERPRINT='${other}'  \n`,
      `LG_TV_CERT_FINGERPRINT=${fingerprint}\nexport LG_TV_CERT_FINGERPRINT=${other}\n`,
      `export LG_TV_CERT_FINGERPRINT=not-a-fingerprint\n`,
    ];
    for (const original of mismatched) {
      await writeFile(envPath, original, { mode: 0o644 });
      await chmod(envPath, 0o644);
      const rejected = await runRemoteEnvScript(buildRemoteEnvScript({
        remotePath: envPath,
        updates,
        rotate: false,
      }));
      assert.notEqual(rejected.code, 0, original);
      assert.match(rejected.stderr, /Refusing to overwrite LG_TV_CERT_FINGERPRINT/);
      assert.match(rejected.stderr, /--rotate/);
      assert.equal(rejected.stdout.includes(fingerprint), false);
      assert.equal(await readFile(envPath, 'utf8'), original);
      assert.equal((await stat(envPath)).mode & 0o777, 0o644);
    }

    const beforeRotate = [
      'FOO=bar',
      `export LG_TV_CERT_FINGERPRINT="${other}"`,
      'LG_CLIENT_KEY=abcdefgh',
      `  export LG_TV_CERT_FINGERPRINT='${other}'`,
      '',
    ].join('\n');
    await writeFile(envPath, beforeRotate, { mode: 0o644 });
    const rotated = await runRemoteEnvScript(buildRemoteEnvScript({
      remotePath: envPath,
      updates,
      rotate: true,
    }));
    assert.equal(rotated.code, 0, rotated.stderr);
    assert.equal(rotated.stdout.trim(), 'remote-env-updated');
    assert.equal(rotated.stdout.includes(fingerprint), false);
    const text = await readFile(envPath, 'utf8');
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, /^LG_CLIENT_KEY=abcdefgh$/m);
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.doesNotMatch(text, /export /);
    assert.doesNotMatch(text, new RegExp(other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal((text.match(/LG_TV_CERT_FINGERPRINT/g) || []).length, 1);
    assert.equal((await stat(envPath)).mode & 0o777, 0o600);

    await writeFile(envPath, 'FOO=bar\nexport LG_TV_CERT_FINGERPRINT=""\n', { mode: 0o644 });
    const missing = await runRemoteEnvScript(buildRemoteEnvScript({
      remotePath: envPath,
      updates,
      rotate: false,
    }));
    assert.equal(missing.code, 0, missing.stderr);
    assert.equal(missing.stdout.trim(), 'remote-env-updated');
    const filled = await readFile(envPath, 'utf8');
    assert.match(filled, /^FOO=bar$/m);
    assert.match(filled, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.doesNotMatch(filled, /export /);
    assert.equal((filled.match(/LG_TV_CERT_FINGERPRINT/g) || []).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LgClient refuses to connect or send client-key without a valid certificate pin', async () => {
  const sent = [];
  let connects = 0;
  const logs = [];
  const openSocketImpl = async () => {
    connects += 1;
    const ws = fakeWs();
    const send = ws.send;
    ws.send = (raw, cb) => {
      const msg = JSON.parse(String(raw));
      if (msg.payload && Object.hasOwn(msg.payload, 'client-key')) sent.push(msg.payload['client-key']);
      return send(raw, cb);
    };
    return ws;
  };
  const client = new LgClient({
    host: 'lg.example',
    clientKey: 'abcdefgh',
    certFingerprint: '',
    timeoutMs: 1000,
    log: (level, message) => logs.push([level, message]),
    openSocket: openSocketImpl,
  });
  try {
    assert.equal(await client.readVideoState(), null);
    assert.equal(await client.readVideoState(), null);
    assert.equal(connects, 0);
    assert.deepEqual(sent, []);
    assert.deepEqual(logs, [['error', LG_PIN_REQUIRED]]);
    await assert.rejects(() => client.ensureConnected(), new RegExp(LG_PIN_REQUIRED.replace(/[()]/g, '\\$&')));
    assert.equal(connects, 0);
  } finally {
    client.close();
  }

  const invalid = new LgClient({
    host: 'lg.example',
    clientKey: 'abcdefgh',
    certFingerprint: 'not-a-fingerprint',
    timeoutMs: 1000,
    log: () => {},
    openSocket: openSocketImpl,
  });
  try {
    assert.equal(await invalid.readVideoState(), null);
    assert.equal(connects, 0);
    assert.deepEqual(sent, []);
  } finally {
    invalid.close();
  }

  await assert.rejects(
    () => readLgOnce({ host: 'lg.example', clientKey: 'abcdefgh', certFingerprint: '' }),
    new RegExp(LG_PIN_REQUIRED.replace(/[()]/g, '\\$&')),
  );
  await assert.rejects(
    () => readLgOnce({ host: 'lg.example', clientKey: 'abcdefgh', certFingerprint: 'nope' }),
    new RegExp(LG_PIN_REQUIRED.replace(/[()]/g, '\\$&')),
  );
  assert.throws(
    () => assertClientKeyPinned({ host: 'lg.example', clientKey: 'abcdefgh', certFingerprint: '' }),
    new RegExp(LG_PIN_REQUIRED.replace(/[()]/g, '\\$&')),
  );
  assert.doesNotThrow(() => assertClientKeyPinned({
    host: 'lg.example',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
  }));

  const pinned = new LgClient({
    host: 'lg.example',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    timeoutMs: 1000,
    retryCooldownMs: 0,
    log: () => {},
    openSocket: openSocketImpl,
  });
  try {
    const state = await pinned.readVideoState();
    assert.equal(state?.dynamicRange, 'SDR');
    assert.equal(connects, 1);
    assert.deepEqual(sent, ['abcdefgh']);
  } finally {
    pinned.close();
  }
});

test('pinLgCert keeps a matching pin and refuses a different one unless rotate is set', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-pin-'));
  const envPath = path.join(dir, '.env');
  const other = fingerprint.replace(/^AB/, '00');
  const readFingerprint = async () => fingerprint;
  try {
    await writeFile(envPath, `FOO=bar\nLG_TV_CERT_FINGERPRINT=${fingerprint}\nLG_CLIENT_KEY=abcdefgh\n`, { mode: 0o600 });
    const before = await readFile(envPath, 'utf8');
    const beforeStat = await stat(envPath);
    const matched = await pinLgCert({
      host: '192.0.2.51',
      envPath,
      readFingerprint,
    });
    assert.equal(matched.updated, false);
    assert.equal(matched.fingerprint, fingerprint);
    assert.equal(await readFile(envPath, 'utf8'), before);
    assert.equal((await stat(envPath)).mtimeMs, beforeStat.mtimeMs);

    await writeFile(envPath, `FOO=bar\nLG_TV_CERT_FINGERPRINT=${other}\nLG_CLIENT_KEY=abcdefgh\n`, { mode: 0o600 });
    const mismatched = await readFile(envPath, 'utf8');
    await assert.rejects(
      () => pinLgCert({ host: '192.0.2.51', envPath, readFingerprint, rotate: false }),
      /Refusing to overwrite LG_TV_CERT_FINGERPRINT/,
    );
    assert.equal(await readFile(envPath, 'utf8'), mismatched);

    const rotated = await pinLgCert({
      host: '192.0.2.51',
      envPath,
      rotate: true,
      readFingerprint,
    });
    assert.equal(rotated.updated, true);
    assert.equal(rotated.fingerprint, fingerprint);
    const text = await readFile(envPath, 'utf8');
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, /^LG_CLIENT_KEY=abcdefgh$/m);
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.doesNotMatch(text, new RegExp(other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pinLgCert rotation check honors export assignments, quotes, and the last value', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-pin-export-'));
  const envPath = path.join(dir, '.env');
  const other = fingerprint.replace(/^AB/, '00');
  const readFingerprint = async () => fingerprint;
  try {
    const matching = [
      `FOO=bar\nexport LG_TV_CERT_FINGERPRINT=${fingerprint}\nLG_CLIENT_KEY=abcdefgh\n`,
      `  export LG_TV_CERT_FINGERPRINT="${fingerprint}"\n`,
      `export LG_TV_CERT_FINGERPRINT='${fingerprint.toLowerCase()}'\n`,
      `export LG_TV_CERT_FINGERPRINT=${other}\nLG_TV_CERT_FINGERPRINT="${fingerprint}"\n`,
    ];
    for (const original of matching) {
      await writeFile(envPath, original, { mode: 0o600 });
      const beforeStat = await stat(envPath);
      const matched = await pinLgCert({
        host: '192.0.2.51',
        envPath,
        readFingerprint,
        rotate: false,
      });
      assert.equal(matched.updated, false);
      assert.equal(matched.fingerprint, fingerprint);
      assert.equal(await readFile(envPath, 'utf8'), original);
      assert.equal((await stat(envPath)).mtimeMs, beforeStat.mtimeMs);
    }

    const mismatched = [
      `export LG_TV_CERT_FINGERPRINT=${other}\n`,
      `export LG_TV_CERT_FINGERPRINT="${other}"\n`,
      `  export LG_TV_CERT_FINGERPRINT='${other}'\n`,
      `LG_TV_CERT_FINGERPRINT=${fingerprint}\nexport LG_TV_CERT_FINGERPRINT=${other}\n`,
      `export LG_TV_CERT_FINGERPRINT=not-a-fingerprint\n`,
    ];
    for (const original of mismatched) {
      await writeFile(envPath, original, { mode: 0o600 });
      await assert.rejects(
        () => pinLgCert({ host: '192.0.2.51', envPath, readFingerprint, rotate: false }),
        /Refusing to overwrite LG_TV_CERT_FINGERPRINT/,
      );
      assert.equal(await readFile(envPath, 'utf8'), original);
    }

    await writeFile(envPath, [
      'FOO=bar',
      `export LG_TV_CERT_FINGERPRINT="${other}"`,
      'LG_CLIENT_KEY=abcdefgh',
      `LG_TV_CERT_FINGERPRINT='${other}'`,
      '',
    ].join('\n'), { mode: 0o644 });
    const rotated = await pinLgCert({
      host: '192.0.2.51',
      envPath,
      readFingerprint,
      rotate: true,
    });
    assert.equal(rotated.updated, true);
    const text = await readFile(envPath, 'utf8');
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, /^LG_CLIENT_KEY=abcdefgh$/m);
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.doesNotMatch(text, /export /);
    assert.doesNotMatch(text, new RegExp(other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal((text.match(/LG_TV_CERT_FINGERPRINT/g) || []).length, 1);
    assert.equal((await stat(envPath)).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pinLgCert parses CRLF env lines and rewrites them without a carriage return', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-pin-crlf-'));
  const envPath = path.join(dir, '.env');
  const other = fingerprint.replace(/^AB/, '00');
  const readFingerprint = async () => fingerprint;
  const matching = ['FOO=bar', `export LG_TV_CERT_FINGERPRINT="${fingerprint}"`, 'LG_CLIENT_KEY=abcdefgh', ''].join('\r\n');
  const mismatched = ['FOO=bar', `export LG_TV_CERT_FINGERPRINT="${other}"`, 'LG_CLIENT_KEY=abcdefgh', ''].join('\r\n');
  try {
    await writeFile(envPath, matching, { mode: 0o600 });
    const beforeStat = await stat(envPath);
    const matched = await pinLgCert({
      host: '192.0.2.51',
      envPath,
      readFingerprint,
      rotate: false,
    });
    assert.equal(matched.updated, false);
    assert.equal(matched.fingerprint, fingerprint);
    assert.equal(await readFile(envPath, 'utf8'), matching);
    assert.equal((await stat(envPath)).mtimeMs, beforeStat.mtimeMs);

    await writeFile(envPath, `FOO=bar\r\nexport LG_TV_CERT_FINGERPRINT="${fingerprint}"\r\nKEEP=yes\r\n`, { mode: 0o644 });
    await upsertEnvFile(envPath, { KEEP: 'yes' });
    const kept = await readFile(envPath, 'utf8');
    assert.equal(kept.includes('\r'), false);
    assert.match(kept, /^FOO=bar$/m);
    assert.match(kept, /^KEEP=yes$/m);
    assert.match(kept, new RegExp(`^export LG_TV_CERT_FINGERPRINT="${fingerprint}"$`, 'm'));

    await writeFile(envPath, mismatched, { mode: 0o600 });
    await assert.rejects(
      () => pinLgCert({ host: '192.0.2.51', envPath, readFingerprint, rotate: false }),
      /Refusing to overwrite LG_TV_CERT_FINGERPRINT/,
    );
    assert.equal(await readFile(envPath, 'utf8'), mismatched);

    const rotated = await pinLgCert({
      host: '192.0.2.51',
      envPath,
      readFingerprint,
      rotate: true,
    });
    assert.equal(rotated.updated, true);
    const text = await readFile(envPath, 'utf8');
    assert.equal(text.includes('\r'), false);
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, /^LG_CLIENT_KEY=abcdefgh$/m);
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.equal((text.match(/LG_TV_CERT_FINGERPRINT/g) || []).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pinLgCert refuses a hyphenated pin unless rotate repairs it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-pin-hyphen-'));
  const envPath = path.join(dir, '.env');
  const hyphen = fingerprint.replaceAll(':', '-');
  const readFingerprint = async () => fingerprint;
  try {
    const stored = [
      `FOO=bar\nLG_TV_CERT_FINGERPRINT=${hyphen}\nLG_CLIENT_KEY=abcdefgh\n`,
      `export LG_TV_CERT_FINGERPRINT="${hyphen}"\n`,
    ];
    for (const original of stored) {
      await writeFile(envPath, original, { mode: 0o600 });
      await assert.rejects(
        () => pinLgCert({ host: '192.0.2.51', envPath, readFingerprint, rotate: false }),
        /Refusing to overwrite LG_TV_CERT_FINGERPRINT/,
      );
      assert.equal(await readFile(envPath, 'utf8'), original);
    }

    await writeFile(
      envPath,
      `FOO=bar\nexport LG_TV_CERT_FINGERPRINT="${hyphen}"\nLG_CLIENT_KEY=abcdefgh\n`,
      { mode: 0o600 },
    );
    const rotated = await pinLgCert({
      host: '192.0.2.51',
      envPath,
      readFingerprint,
      rotate: true,
    });
    assert.equal(rotated.updated, true);
    const text = await readFile(envPath, 'utf8');
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, /^LG_CLIENT_KEY=abcdefgh$/m);
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.doesNotMatch(text, /-/);
    assert.equal((text.match(/LG_TV_CERT_FINGERPRINT/g) || []).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remote env script parses CRLF env lines and rewrites them without a carriage return', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-remote-crlf-'));
  const envPath = path.join(dir, '.env');
  const other = fingerprint.replace(/^AB/, '00');
  const updates = { LG_TV_CERT_FINGERPRINT: fingerprint };
  const matching = ['FOO=bar', `export LG_TV_CERT_FINGERPRINT="${fingerprint}"`, 'LG_CLIENT_KEY=abcdefgh', ''].join('\r\n');
  const mismatched = ['FOO=bar', `export LG_TV_CERT_FINGERPRINT="${other}"`, 'LG_CLIENT_KEY=abcdefgh', ''].join('\r\n');
  try {
    await writeFile(envPath, matching, { mode: 0o644 });
    const matched = await runRemoteEnvScript(buildRemoteEnvScript({
      remotePath: envPath,
      updates,
      rotate: false,
    }));
    assert.equal(matched.code, 0, matched.stderr);
    assert.equal(matched.stdout.trim(), 'remote-env-unchanged');
    assert.equal(await readFile(envPath, 'utf8'), matching);
    assert.equal((await stat(envPath)).mode & 0o777, 0o644);

    await writeFile(envPath, mismatched, { mode: 0o644 });
    const rejected = await runRemoteEnvScript(buildRemoteEnvScript({
      remotePath: envPath,
      updates,
      rotate: false,
    }));
    assert.notEqual(rejected.code, 0);
    assert.match(rejected.stderr, /Refusing to overwrite LG_TV_CERT_FINGERPRINT/);
    assert.equal(await readFile(envPath, 'utf8'), mismatched);

    const rotated = await runRemoteEnvScript(buildRemoteEnvScript({
      remotePath: envPath,
      updates,
      rotate: true,
    }));
    assert.equal(rotated.code, 0, rotated.stderr);
    assert.equal(rotated.stdout.trim(), 'remote-env-updated');
    const text = await readFile(envPath, 'utf8');
    assert.equal(text.includes('\r'), false);
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, /^LG_CLIENT_KEY=abcdefgh$/m);
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.equal((text.match(/LG_TV_CERT_FINGERPRINT/g) || []).length, 1);
    assert.equal((await stat(envPath)).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remote env script refuses a hyphenated pin unless rotate repairs it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-remote-hyphen-'));
  const envPath = path.join(dir, '.env');
  const hyphen = fingerprint.replaceAll(':', '-');
  const updates = { LG_TV_CERT_FINGERPRINT: fingerprint };
  const original = `FOO=bar\nexport LG_TV_CERT_FINGERPRINT="${hyphen}"\nLG_CLIENT_KEY=abcdefgh\n`;
  try {
    await writeFile(envPath, original, { mode: 0o644 });
    const rejected = await runRemoteEnvScript(buildRemoteEnvScript({
      remotePath: envPath,
      updates,
      rotate: false,
    }));
    assert.notEqual(rejected.code, 0);
    assert.notEqual(rejected.stdout.trim(), 'remote-env-unchanged');
    assert.match(rejected.stderr, /Refusing to overwrite LG_TV_CERT_FINGERPRINT/);
    assert.match(rejected.stderr, /--rotate/);
    assert.equal(await readFile(envPath, 'utf8'), original);
    assert.equal((await stat(envPath)).mode & 0o777, 0o644);

    const rotated = await runRemoteEnvScript(buildRemoteEnvScript({
      remotePath: envPath,
      updates,
      rotate: true,
    }));
    assert.equal(rotated.code, 0, rotated.stderr);
    assert.equal(rotated.stdout.trim(), 'remote-env-updated');
    assert.notEqual(rotated.stdout.trim(), 'remote-env-unchanged');
    const text = await readFile(envPath, 'utf8');
    assert.match(text, /^FOO=bar$/m);
    assert.match(text, /^LG_CLIENT_KEY=abcdefgh$/m);
    assert.match(text, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
    assert.doesNotMatch(text, /-/);
    assert.equal((text.match(/LG_TV_CERT_FINGERPRINT/g) || []).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pin-lg-cert remote host is opt-in', () => {
  assert.deepEqual(parsePinLgCertArgs([]), { host: '', remote: '', rotate: false });
  assert.deepEqual(parsePinLgCertArgs(['--rotate']), { host: '', remote: '', rotate: true });
  assert.deepEqual(
    parsePinLgCertArgs(['--host', '192.0.2.51', '--rotate']),
    { host: '192.0.2.51', remote: '', rotate: true },
  );
  assert.deepEqual(
    parsePinLgCertArgs(['192.0.2.51', '--remote', 'example.test', '--rotate']),
    { host: '192.0.2.51', remote: 'example.test', rotate: true },
  );
  assert.throws(() => parsePinLgCertArgs(['--remote']), /--remote requires a host/);
});

test('a stalled Sonos response body reports the action timeout', async () => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    res.write('<s:Envelope>');
    req.on('aborted', () => {
      res.end();
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    await assert.rejects(
      () => readSonosNowPlaying({ host: '127.0.0.1', port, timeoutMs: 300 }),
      /Sonos GetTransportInfo timed out/,
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, 'close');
  }
});

async function hasColor(webp, rgb) {
  return hasColorInRows(webp, rgb, 0, 32);
}

async function hasColorInRows(webp, rgb, yStart, yEnd) {
  return hasColorInRect(webp, rgb, 0, 64, yStart, yEnd);
}

async function hasColorInRect(webp, rgb, xStart, xEnd, yStart, yEnd) {
  const { data, info } = await sharp(webp).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 64);
  assert.equal(info.height, 32);
  assert.equal(info.channels, 3);
  for (let row = yStart; row < yEnd; row++) {
    for (let col = xStart; col < xEnd; col++) {
      const offset = (row * info.width + col) * 3;
      if (data[offset] === rgb[0] && data[offset + 1] === rgb[1] && data[offset + 2] === rgb[2]) {
        return true;
      }
    }
  }
  return false;
}

async function hasNonBackgroundInRows(webp, bg, yStart, yEnd) {
  const { data, info } = await sharp(webp).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 64);
  assert.equal(info.height, 32);
  assert.equal(info.channels, 3);
  for (let row = yStart; row < yEnd; row++) {
    for (let col = 0; col < info.width; col++) {
      const offset = (row * info.width + col) * 3;
      if (data[offset] !== bg[0] || data[offset + 1] !== bg[1] || data[offset + 2] !== bg[2]) {
        return true;
      }
    }
  }
  return false;
}

test('LG reads share registration and discard sockets opened after close', async () => {
  const seen = [];
  let sockets = 0;
  let finish;
  const open = () => {
    sockets++;
    return new Promise(resolve => { finish = resolve; });
  };
  const client = new LgClient({
    host: 'lg.test', clientKey: 'abcdefgh', certFingerprint: fingerprint, openSocket: open, log() {},
  });
  const stale = client.readVideoState();
  client.close();
  const staleWs = fakeWs(seen);
  finish(staleWs);
  assert.equal(await stale, null);
  assert.equal(staleWs.readyState, 3);
  assert.deepEqual(seen, []);

  const first = client.readVideoState();
  const ws = fakeWs(seen);
  finish(ws);
  await Promise.resolve(); // Registration has started, but its reply is still queued.
  ws.emit('message', 'null');
  const second = client.readVideoState();
  try {
    const states = await Promise.all([first, second]);
    assert.deepEqual(states.map(s => s.dynamicRange), ['SDR', 'SDR']);
    assert.equal(sockets, 2);
    ws.emit('close');
    assert.equal(await client.readVideoState(), null);
    assert.equal(sockets, 2);
    assert.equal(seen.filter(x => x === 'register').length, 1);
  } finally {
    client.close();
  }
});

test('LG sockets bracket IPv6 addresses before opening TLS', async (t) => {
  t.mock.method(https, 'request', options => {
    assert.equal(options.host, '::1');
    assert.equal(options.port, '3001');
    throw new Error('intercepted local TLS request');
  });
  await assert.rejects(
    () => openSocket({ host: '::1', certFingerprint: fingerprint }),
    /intercepted local TLS request/,
  );
  assert.throws(() => openSocket({ host: '127.0.0.1' }), /Invalid LG TV certificate fingerprint/);
});

test('LG pairing handles unexpected frames, socket errors and conflicting pins', async (t) => {
  assert.throws(() => openSocket({ host: 'lg.test', certFingerprint: fingerprint.replaceAll(':', '-') }), /Invalid.*fingerprint/);
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-pair-lg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  const stored = fingerprint.replace(/^AB/, '00');
  const original = `LG_TV_CERT_FINGERPRINT=${stored}\n`;
  await writeFile(envPath, original);

  let opened = 0;
  let probed = 0;
  await assert.rejects(() => pairLg({
    host: 'lg.test',
    envPath,
    certFingerprint: fingerprint,
    openSocket: async () => { opened += 1; return fakeWs(); },
    readFingerprint: async () => { probed += 1; return fingerprint; },
  }), /Refusing to overwrite LG_TV_CERT_FINGERPRINT/);
  assert.equal(opened, 0);
  assert.equal(probed, 0);
  assert.equal(await readFile(envPath, 'utf8'), original);

  await writeFile(envPath, 'LG_TV_CERT_FINGERPRINT=not-a-pin\n');
  await assert.rejects(() => pairLg({
    host: 'lg.test',
    envPath,
    openSocket: async () => { opened += 1; return fakeWs(); },
    readFingerprint: async () => { probed += 1; return fingerprint; },
  }), /Refusing to overwrite LG_TV_CERT_FINGERPRINT/);
  assert.equal(opened, 0);
  assert.equal(probed, 0);
  assert.equal(await readFile(envPath, 'utf8'), 'LG_TV_CERT_FINGERPRINT=not-a-pin\n');

  await writeFile(envPath, original);
  const conflict = fakeWs();
  let sent = 0;
  conflict.peerFingerprint256 = fingerprint;
  conflict.send = () => { sent += 1; };
  await assert.rejects(() => pairLg({
    host: 'lg.test',
    envPath,
    openSocket: async (opts) => {
      opened += 1;
      assert.equal(opts.certFingerprint, stored);
      return conflict;
    },
    readFingerprint: async () => { probed += 1; return fingerprint; },
  }), /fingerprint mismatch/);
  assert.equal(opened, 1);
  assert.equal(probed, 0);
  assert.equal(sent, 0);
  assert.equal(conflict.readyState, 3);
  assert.equal(await readFile(envPath, 'utf8'), original);

  const matching = `LG_TV_CERT_FINGERPRINT=${fingerprint}\n`;
  await writeFile(envPath, matching);
  const interrupted = fakeWs();
  let registerMessages = 0;
  interrupted.send = () => {
    registerMessages += 1;
    queueMicrotask(() => {
      interrupted.emit('message', 'null');
      interrupted.emit('error', new Error('pairing interrupted'));
    });
  };
  await assert.rejects(() => pairLg({
    host: 'lg.test',
    envPath,
    openSocket: async () => interrupted,
    readFingerprint: async () => { probed += 1; return fingerprint; },
  }), /pairing interrupted/);
  assert.equal(registerMessages, 1);
  assert.equal(probed, 0);
  assert.equal(interrupted.readyState, 3);
  assert.equal(await readFile(envPath, 'utf8'), matching);

  await writeFile(envPath, 'OTHER=keep\n');
  const unpinned = fakeWs();
  registerMessages = 0;
  unpinned.send = () => {
    registerMessages += 1;
    queueMicrotask(() => {
      unpinned.emit('message', 'not-json');
      unpinned.emit('error', new Error('pairing interrupted'));
    });
  };
  await assert.rejects(() => pairLg({
    host: 'lg.test',
    envPath,
    openSocket: async () => unpinned,
    readFingerprint: async () => { probed += 1; return fingerprint; },
  }), /pairing interrupted/);
  assert.equal(registerMessages, 1);
  assert.equal(probed, 1);
  assert.equal(unpinned.readyState, 3);
  assert.equal(await readFile(envPath, 'utf8'), 'OTHER=keep\n');
});

test('pin checks use dotenv comments and ignore assignment-like lines inside quoted values', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-env-comments-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  for (const pin of [fingerprint, '"' + fingerprint + '"']) {
    const original = 'LG_TV_CERT_FINGERPRINT=' + pin + ' # paired TV\n'
      + 'NOTE="first\nLG_TV_CERT_FINGERPRINT=inside\nLG_CLIENT_KEY=keep this line\nlast"\n';
    await writeFile(envPath, original);
    const result = await pinLgCert({ host: 'lg.test', envPath, readFingerprint: async () => fingerprint });
    assert.equal(result.updated, false);
    const remote = await runRemoteEnvScript(buildRemoteEnvScript({
      remotePath: envPath, updates: { LG_TV_CERT_FINGERPRINT: fingerprint, LG_CLIENT_KEY: 'new-key' },
    }));
    assert.equal(remote.code, 0, remote.stderr);
    assert.equal(await readFile(envPath, 'utf8'), original + 'LG_CLIENT_KEY=new-key\n');
  }
});

test('competing env writers preserve completed updates and can retry', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-env-race-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  const updates = [{ FIRST: 'one' }, { SECOND: 'two' }];
  const writes = await Promise.allSettled(updates.map(values => upsertEnvFile(envPath, values)));
  assert.ok(writes.some(w => w.status === 'fulfilled'));
  for (const [i, w] of writes.entries()) {
    if (w.status === 'rejected') {
      assert.match(w.reason.message, /Another .env update/);
      await upsertEnvFile(envPath, updates[i]);
    }
  }
  const saved = await readFile(envPath, 'utf8');
  assert.match(saved, /^FIRST=one$/m);
  assert.match(saved, /^SECOND=two$/m);
  await assert.rejects(upsertEnvFile(envPath, { NAME: 'line one\nline two' }), /single-line/);
  await assert.rejects(upsertEnvFile(envPath, { 'bad key': 'x' }), /single-line/);
  assert.equal(await readFile(envPath, 'utf8'), saved);
  await writeFile(envPath, 'NOTE="unfinished\n');
  await assert.rejects(upsertEnvFile(envPath, updates[0]), /Unterminated/);
  await assert.rejects(stat(envPath + '.lock'), { code: 'ENOENT' });
});

test('SSH destinations are validated at CLI and subprocess boundaries', async () => {
  for (const host of ['-v', 'bad host', 'bad\nhost']) {
    assert.throws(() => parsePinLgCertArgs(['--remote', host]), /Invalid SSH destination/);
    assert.throws(() => upsertRemoteEnv({ sshHost: host }), /Invalid SSH destination/);
  }
  assert.equal(parsePinLgCertArgs(['--remote', 'user@example.test']).remote, 'user@example.test');
  await assert.rejects(upsertRemoteEnv({
    sshHost: 'user@example.test', remotePath: '.env', updates: {},
    spawnImpl(name, args) {
      assert.equal(name, 'ssh');
      assert.deepEqual(args.slice(-3), ['--', 'user@example.test', 'node --input-type=module']);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      queueMicrotask(() => child.stdin.destroy(new Error('SSH input pipe closed')));
      return child;
    },
  }), /SSH input pipe closed/);
});

test('the Apple TV client handles partial UTF-8, late process errors and sync startup failure', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  const updates = [];
  const client = new AppleTvClient({
    host: 'tv.test', airplayCredentials: 'example', spawnImpl: () => child,
    onUpdate: state => updates.push(state?.track ?? null), log() {},
  });
  assert.equal(parseAppleTvLine('[]'), null);
  assert.equal(parseAppleTvLine('{}'), null);
  const pending = client.readState({ waitMs: 1000 });
  const bytes = Buffer.from(JSON.stringify({ ok: true, track: 'Café' }) + '\n');
  const cut = bytes.indexOf(Buffer.from('é')) + 1;
  child.stdout.write(bytes.subarray(0, cut));
  child.stdout.write(bytes.subarray(cut));
  assert.equal((await pending).track, 'Café');
  child.emit('close');
  assert.deepEqual(updates, ['Café', null]);
  client.nextConnectAt = 0;
  const closing = client.readState({ waitMs: 1000 });
  client.close();
  child.emit('error', new Error('late child error'));
  assert.equal(await closing, null);
  let attempts = 0;
  const unavailable = new AppleTvClient({
    host: 'tv.test', companionCredentials: 'example', log() {},
    spawnImpl() { attempts++; throw new Error('startup failed'); },
  });
  assert.equal(unavailable.readState(), null);
  assert.equal(unavailable.readState(), null);
  assert.equal(attempts, 1);
});

test('one-shot Apple TV reads accept maximum timeout and re-pairing replaces both credentials', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-atv-once-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bridgePath = path.join(dir, 'bridge.mjs');
  const envPath = path.join(dir, '.env');
  const options = { bridgePath, pythonBin: process.execPath, host: 'tv.test', envPath };
  await writeFile(bridgePath, "console.log(JSON.stringify({ok:true, track:'Song', airplay:'new'}));");
  assert.equal((await readAppleTvOnce({ ...options, timeoutMs: 2147483647 })).track, 'Song');
  await writeFile(envPath, 'APPLE_TV_COMPANION_CREDENTIALS=old\n');
  await pairAppleTv(options);
  assert.match(await readFile(envPath, 'utf8'), /^APPLE_TV_COMPANION_CREDENTIALS=$/m);
  assert.match(await readFile(envPath, 'utf8'), /^APPLE_TV_AIRPLAY_CREDENTIALS=new$/m);
  await writeFile(bridgePath, "console.log(JSON.stringify({ok:true, host:'bad host', airplay:'new'}));");
  await assert.rejects(pairAppleTv(options), /Invalid Apple TV host/);
});

test('Apple Music matches international titles and ignores incomplete results', async () => {
  const song = { track: '春', artist: '音', album: '光' };
  assert.equal(normalizeAppleMusicKey(song), '音|春|光');
  const item = { trackViewUrl: 'https://music.apple.com/us/album/1', trackName: '春', artistName: '音' };
  assert.equal(pickBestItunesMatch([{ ...item, trackName: '' }, { ...item, artistName: '' }], song), null);
  const otherAlbum = { ...item, collectionName: 'Other' };
  assert.equal(pickBestItunesMatch([otherAlbum, item], song), otherAlbum);
  assert.throws(() => createAppleMusicLookup({ maxEntries: -1 }), /maxEntries/);
  const urls = [];
  const lookup = createAppleMusicLookup({ maxEntries: 0, fetchImpl: async url => {
    urls.push(url);
    return { ok: false };
  } });
  const metadata = { track: 'Song\ud800' };
  await lookup.lookup(metadata);
  await lookup.lookup(metadata);
  assert.equal(urls.length, 2);
  assert.equal(new URL(urls[0]).searchParams.get('term'), 'Song\ufffd');
});

test('Sonos CDATA keeps literal title text through both XML layers', () => {
  const meta = '<dc:title>A &amp;lt; B</dc:title><dc:creator><![CDATA[C &amp; D]]></dc:creator>';
  const escaped = meta.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  assert.deepEqual(trackFromPositionXml('<TrackMetaData>' + escaped + '</TrackMetaData>'),
    { track: 'A &lt; B', artist: 'C &amp; D', album: '' });
  assert.equal(trackFromPositionXml('<TrackMetaData><![CDATA[<dc:title>A &amp;lt; B</dc:title>]]></TrackMetaData>').track, 'A &lt; B');
  const split = meta.replaceAll(']]>', ']]]]><![CDATA[>');
  assert.equal(trackFromPositionXml('<TrackMetaData><![CDATA[' + split + ']]></TrackMetaData>').artist, 'C &amp; D');
});

test('Yamaha malformed text fields fall back and compact music rates retain their unit', () => {
  assert.equal(codecBadge({ format: 123 }, 'hdmi1').codec, 'NO SIGNAL');
  assert.equal(displayInputName({ input: 'hdmi1', input_text: 4 }), 'hdmi1');
  assert.equal(formatMusicFooter({ codec: 'DSD', sampleRate: '2.8 MHz' }), 'DSD 2.8M');
  assert.equal(formatMusicFooter({ codec: 'PCM', sampleRate: '800 HZ' }), 'PCM 800 HZ');
});

test('each signal-loss and consecutive Apple Music rate change gets its own grace interval', () => {
  let now = 0;
  const stabilize = createStateStabilizer({ now: () => now, noSignalGraceMs: 5, rateSkewGraceMs: 5 });
  const song = { power: 'on', input: 'APPLE TV', appleMusicPlaying: true, codec: 'PCM', sampleRate: '48 KHZ', nowPlaying: { track: 'A' } };
  const lost = { ...song, codec: 'NO SIGNAL', sampleRate: null };
  stabilize(song);
  assert.deepEqual(stabilize(lost), song);
  now = 5;
  assert.deepEqual(stabilize(lost), lost);
  stabilize(song);
  const higher = { ...song, sampleRate: '96 KHZ' };
  assert.deepEqual(stabilize(higher), song);
  now += 5;
  assert.deepEqual(stabilize(higher), higher);
  assert.deepEqual(stabilize(song), higher);
  now += 5;
  assert.deepEqual(stabilize(song), song);
});

test('watch remembers updates during reads and shutdown skips an outstanding publish', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sleep, wake } = createWakeableSleep();
  wake();
  wake();
  await sleep(120_000);
  let woke = false;
  const pending = sleep(120_000).then(() => { woke = true; });
  await Promise.resolve();
  assert.equal(woke, false);
  wake();
  await pending;
  const signal = { aborted: false };
  let published = false;
  await runWatch({
    signal,
    readState: async () => { signal.aborted = true; return { power: 'standby' }; },
    publish: async () => { published = true; },
  });
  assert.equal(published, false);
});

test('pyatv bridge keeps listeners alive, awaits cleanup and exits on discovery failure or parent EOF', () => {
  const fixture = `
import asyncio, os, runpy, sys, types, weakref
bridge = runpy.run_path(sys.argv[1])
fake = types.ModuleType('pyatv')
fake.interface = types.SimpleNamespace(PushListener=object, DeviceListener=object)
sys.modules['pyatv'] = fake
outputs = []
closed = []
class Producer:
    @property
    def listener(self):
        return self.ref()
    @listener.setter
    def listener(self, target):
        self.ref = weakref.ref(target)
class Updater(Producer):
    def start(self):
        self.listener.playstatus_update(self, types.SimpleNamespace(title='Pushed'))
        device.listener.connection_lost(RuntimeError('disconnected'))
    def stop(self):
        pass
class Device(Producer):
    push_updater = Updater()
    def close(self):
        async def cleanup():
            await asyncio.sleep(0.001)
            closed.append(True)
        return {asyncio.create_task(cleanup())}
device = Device()
async def playing():
    return types.SimpleNamespace(title='Initial')
device.metadata = types.SimpleNamespace(app=None, playing=playing)
async def scan(host, timeout):
    return object()
async def connect(config, loop):
    return device
fake.connect = connect
state = bridge['cmd_watch'].__globals__
state.update(scan_host=scan, apply_credentials=lambda config: None, emit=outputs.append)

async def check():
    reader, writer = os.pipe()
    sys.stdin = os.fdopen(reader)
    try:
        await bridge['cmd_read']('mock', 1)
        await bridge['cmd_watch']('mock', 1)
        assert [o.get('track') for o in outputs] == ['Initial', 'Initial', 'Pushed', None], outputs
        assert closed == [True, True], closed

        async def unavailable(host, timeout):
            raise RuntimeError('discovery failed')
        state['scan_host'] = unavailable
        try:
            await bridge['cmd_watch']('mock', 1)
        except RuntimeError as error:
            assert str(error) == 'discovery failed'
        else:
            raise AssertionError('expected discovery error')

        async def stalled(host, timeout):
            os.close(writer)
            await asyncio.Future()
        state['scan_host'] = stalled
        await bridge['cmd_watch']('mock', 1)
    finally:
        sys.stdin.close()
asyncio.run(check())
`;
  execFileSync('python3', ['-c', fixture, atvBridgePath], {
    timeout: 3000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
});

test('Tidbyt releases ignored bodies and bounds and redacts error details', async (t) => {
  const old = { ...process.env };
  const token = 'test-only-token';
  Object.assign(process.env, { TIDBYT_DEVICE_ID: 'unit-test', TIDBYT_API_TOKEN: token, TIDBYT_BACKGROUND: 'true' });
  t.after(() => {
    for (const key of ['TIDBYT_DEVICE_ID', 'TIDBYT_API_TOKEN', 'TIDBYT_BACKGROUND']) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  let status = 403;
  let body = 'invalid ' + token;
  let cancelled = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      if (body) controller.enqueue(Buffer.from(body));
      if (body.length > 0 && body.length <= 1024) controller.close();
    },
    cancel() { cancelled++; },
  }), { status }));
  const publish = tidbytClient();
  const standby = { power: 'standby' };
  await assert.rejects(publish(standby), { message: 'Tidbyt delete: HTTP 403 (invalid [redacted])' });
  body = 'x'.repeat(1025);
  await assert.rejects(publish(standby), { message: 'Tidbyt delete: HTTP 403' });
  body = '';
  status = 404;
  await publish(standby);
  status = 200;
  await publish({ power: 'on', input: 'AVR' });
  assert.equal(cancelled, 3);
});

test('systemd uses the CLI dotenv syntax for an existing installation', async (t) => {
  const unit = await readFile(new URL('../avr-tidbyt.service', import.meta.url), 'utf8');
  const exec = unit.match(/^ExecStart=(.*)$/m)[1].split(' ');
  const flag = exec.find(arg => arg.startsWith('--env-file='));
  assert.equal(flag, '--env-file=.env');
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-service-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, '.env'), 'export AVR_TEST_PIN="' + fingerprint + '" # existing pin\n');
  const printed = execFileSync(process.execPath, [flag, '-p', 'process.env.AVR_TEST_PIN'], { cwd: dir, env: {}, encoding: 'utf8' });
  assert.equal(printed.trim(), fingerprint);
});

const MARQUEE_BG = [6, 10, 16];
const MARQUEE_TITLE = [242, 246, 250];
const MARQUEE_ARTIST = [160, 188, 214];

function marqueeState(track, artist, extra = {}) {
  return {
    power: 'on',
    input: 'SONOS PORT',
    mute: true,
    codec: 'PCM',
    family: 'pcm',
    sampleRate: '44.1 KHZ',
    bitDepth: '24 BIT',
    bitrate: null,
    video: null,
    nowPlaying: { track, artist, album: '' },
    ...extra,
  };
}

function marqueeTextPx(text) {
  return text ? text.length * 4 - 1 : 0;
}

function assertMarqueeCycle(plan, slotMs = 15000) {
  assert.equal(plan.animated, true);
  const titleOver = marqueeTextPx(plan.title) > 60;
  const artistOver = marqueeTextPx(plan.subtitle) > 60;
  assert.equal(titleOver || artistOver, true);
  let index = 0;
  const walk = (axis) => {
    const text = axis === 'title' ? plan.title : plan.subtitle;
    const period = marqueeTextPx(text) + 16;
    for (let step = 0; step < period; step++) {
      const frame = plan.frames[index++];
      assert.ok(frame, `missing ${axis} frame ${step}`);
      assert.equal(frame.tOff, axis === 'title' ? step : 0);
      assert.equal(frame.aOff, axis === 'artist' ? step : 0);
      assert.equal(frame.tWrap, axis === 'title' ? period : 0);
      assert.equal(frame.aWrap, axis === 'artist' ? period : 0);
      assert.equal(frame.delay, step === 0 ? plan.holdMs : plan.stepMs);
    }
  };
  if (titleOver) walk('title');
  if (artistOver) walk('artist');
  assert.equal(index, plan.frames.length);
  const holds = titleOver && artistOver ? 2 : 1;
  const scrollFrames = plan.frames.length - holds;
  assert.equal(plan.totalMs, holds * plan.holdMs + scrollFrames * plan.stepMs);
  assert.equal(plan.frames.reduce((sum, frame) => sum + frame.delay, 0), plan.totalMs);
  assert.ok(plan.totalMs > 0);
  assert.ok(plan.totalMs <= slotMs);
  assert.ok(plan.frames.length <= 500);
}

function marqueeBlend(color, alpha) {
  return [
    Math.round(MARQUEE_BG[0] + (color[0] - MARQUEE_BG[0]) * alpha),
    Math.round(MARQUEE_BG[1] + (color[1] - MARQUEE_BG[1]) * alpha),
    Math.round(MARQUEE_BG[2] + (color[2] - MARQUEE_BG[2]) * alpha),
  ];
}

function marqueeRgb(data, width, x, y) {
  const offset = (y * width + x) * 3;
  return [data[offset], data[offset + 1], data[offset + 2]];
}

async function readMarquee(webp) {
  const meta = await sharp(webp, { animated: true }).metadata();
  const { data, info } = await sharp(webp, { animated: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pages = meta.pages ?? 1;
  const pageHeight = meta.pageHeight ?? info.height;
  assert.equal(info.width, 64);
  assert.equal(info.channels, 3);
  assert.equal(pageHeight, 32);
  assert.equal(info.height, pageHeight * pages);
  return { meta, data, info, pages, pageHeight };
}

function marqueePixel(anim, frame, x, y) {
  return marqueeRgb(anim.data, anim.info.width, x, frame * anim.pageHeight + y);
}

function assertRgb(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
}

test('short title and artist stay on one static WebP', async () => {
  const state = marqueeState('Hello', 'World');
  const plan = buildMarqueePlan('Hello', 'World');
  assert.equal(plan.animated, false);
  assert.equal(plan.trimmed, false);
  assert.equal(plan.totalMs, 0);
  assert.deepEqual(plan.frames, [{ tOff: 0, aOff: 0, tWrap: 0, aWrap: 0, delay: 0 }]);
  assert.equal(plan.title, 'HELLO');
  assert.equal(plan.subtitle, 'WORLD');

  const webp = await renderFrame(state);
  const withOptions = await renderFrame(state, { slotMs: 1, edgeFade: false });
  assert.deepEqual(webp, withOptions);
  const meta = await sharp(webp).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 64);
  assert.equal(meta.height, 32);
  assert.ok(meta.pages === undefined || meta.pages === 1);

  const idle = await renderFrame({ input: 'APPLE TV', video: 'HDR', codec: 'PCM', sampleRate: '48 KHZ' });
  const unavailable = await renderFrame({
    input: 'APPLE TV', video: 'HDR', codec: 'PCM', mediaUnavailable: true,
  });
  const cinema = await renderFrame({
    input: 'HDMI1', codec: 'DOLBY ATMOS', family: 'atmos', video: 'DV', sampleRate: '48 KHZ',
  });
  for (const frame of [idle, unavailable, cinema]) {
    const frameMeta = await sharp(frame).metadata();
    assert.equal(frameMeta.width, 64);
    assert.equal(frameMeta.height, 32);
    assert.ok(frameMeta.pages === undefined || frameMeta.pages === 1);
  }
});

test('one overflowing line becomes a lossless marquee inside the slot', async () => {
  const title = 'M'.repeat(16);
  const titlePlan = buildMarqueePlan(title, 'Hi');
  assert.equal(titlePlan.trimmed, false);
  assert.equal(titlePlan.holdMs, 1400);
  assert.equal(titlePlan.stepMs, 65);
  assert.equal(titlePlan.subtitle, 'HI');
  assertMarqueeCycle(titlePlan);

  const artistPlan = buildMarqueePlan('Hi', title);
  assert.equal(artistPlan.title, 'HI');
  assert.equal(artistPlan.frames[0].aWrap > 0, true);
  assert.equal(artistPlan.frames[0].tWrap, 0);
  assertMarqueeCycle(artistPlan);

  for (const [track, artist, color, y] of [
    [title, 'Hi', MARQUEE_TITLE, 2],
    ['Hi', title, MARQUEE_ARTIST, 9],
  ]) {
    const state = marqueeState(track, artist);
    const plan = buildMarqueePlan(track, artist);
    const webp = await renderFrame(state);
    const plain = await readMarquee(await renderFrame(state, { edgeFade: false }));
    const anim = await readMarquee(webp);
    assert.equal(anim.meta.format, 'webp');
    assert.equal(anim.meta.width, 64);
    assert.equal(anim.meta.pageHeight, 32);
    assert.equal(anim.meta.loop, 0);
    assert.equal(anim.pages, plan.frames.length);
    assert.ok(anim.pages > 1);
    const delaySum = anim.meta.delay.reduce((sum, delay) => sum + delay, 0);
    assert.equal(delaySum, plan.totalMs);
    assert.ok(delaySum <= 15000);

    const footer = anim.data.subarray(15 * 64 * 3, anim.pageHeight * 64 * 3);
    for (let frame = 0; frame < anim.pages; frame++) {
      const origin = frame * anim.pageHeight * 64 * 3;
      assert.deepEqual(anim.data.subarray(origin + 15 * 64 * 3, origin + anim.pageHeight * 64 * 3), footer);
      for (let row = 2; row <= 13; row++) {
        for (const col of [0, 1, 62, 63]) {
          assertRgb(marqueePixel(anim, frame, col, row), MARQUEE_BG, `bleed ${frame},${col},${row}`);
        }
      }
      for (let row = y; row < y + 5; row++) {
        for (let col = 4; col <= 59; col++) {
          const pixel = marqueePixel(anim, frame, col, row);
          const solid = marqueePixel(plain, frame, col, row);
          assertRgb(pixel, solid, `interior fade ${frame},${col},${row}`);
          if (pixel[0] !== MARQUEE_BG[0] || pixel[1] !== MARQUEE_BG[1] || pixel[2] !== MARQUEE_BG[2]) {
            assertRgb(pixel, color, `interior ink ${frame},${col},${row}`);
          }
        }
      }
    }
    assert.equal(await hasColorInRows(webp, [255, 158, 74], 25, 30), true);
    assert.equal(await hasColorInRows(webp, [34, 46, 60], 23, 24), true);
  }
});

test('dual overflowing lines alternate and the other line stays put', async () => {
  const plan = buildMarqueePlan('Nunca Vas a Comprender', 'Rita Payés & Elisabeth Roma');
  assert.equal(plan.trimmed, false);
  assert.equal(plan.holdMs, 1400);
  assert.equal(plan.stepMs, 54);
  assert.equal(plan.title, 'NUNCA VAS A COMPRENDER');
  assert.equal(plan.subtitle, 'RITA PAYES & ELISABETH ROMA');
  assertMarqueeCycle(plan);
  assert.equal(plan.totalMs, 14896);

  const state = marqueeState(plan.title, 'Rita Payés & Elisabeth Roma');
  const anim = await readMarquee(await renderFrame(state));
  assert.equal(anim.meta.loop, 0);
  assert.equal(anim.meta.pageHeight, 32);
  assert.equal(anim.meta.width, 64);
  assert.equal(anim.pages, plan.frames.length);
  assert.equal(anim.meta.delay.reduce((sum, delay) => sum + delay, 0), plan.totalMs);
  assert.ok(plan.totalMs <= 15000);

  const titleFrames = marqueeTextPx(plan.title) + 16;
  const artistHold = titleFrames;
  const bands = (frame, y, rows) => {
    const parts = [];
    for (let row = y; row < y + rows; row++) {
      for (let col = 0; col < 64; col++) parts.push(marqueePixel(anim, frame, col, row));
    }
    return parts;
  };
  assert.deepEqual(bands(artistHold, 2, 12), bands(0, 2, 12));
  assert.notDeepEqual(bands(5, 2, 5), bands(0, 2, 5));
  assert.deepEqual(bands(5, 9, 5), bands(0, 9, 5));
  assert.deepEqual(bands(artistHold + 5, 2, 5), bands(0, 2, 5));
  assert.notDeepEqual(bands(artistHold + 5, 9, 5), bands(0, 9, 5));
  for (const frame of [0, 5, artistHold, artistHold + 5, anim.pages - 1]) {
    for (let row = 2; row <= 13; row++) {
      for (const col of [0, 1, 62, 63]) {
        assertRgb(marqueePixel(anim, frame, col, row), MARQUEE_BG, `dual bleed ${frame}`);
      }
    }
    for (let row = 15; row < 32; row++) {
      assert.deepEqual(
        anim.data.subarray((frame * anim.pageHeight + row) * 192, (frame * anim.pageHeight + row + 1) * 192),
        anim.data.subarray(row * 192, (row + 1) * 192),
      );
    }
  }
});

test('slot pacing trims extreme lines without crushing the shorter one', () => {
  const mixed = buildMarqueePlan('A'.repeat(300), 'B'.repeat(27));
  assert.equal(mixed.trimmed, true);
  assert.equal(mixed.subtitle, 'B'.repeat(27));
  assert.ok(mixed.title.length < 80);
  assert.ok(mixed.title.length > 27);
  assert.equal(mixed.holdMs, 800);
  assert.equal(mixed.stepMs, 35);
  assertMarqueeCycle(mixed);

  const both = buildMarqueePlan('C'.repeat(300), 'D'.repeat(300));
  assert.equal(both.trimmed, true);
  assert.ok(both.title.length >= 40);
  assert.ok(both.subtitle.length >= 40);
  assert.ok(Math.abs(both.title.length - both.subtitle.length) <= 1);
  assertMarqueeCycle(both);

  const titleOnly = buildMarqueePlan('E'.repeat(300), 'Hi');
  assert.equal(titleOnly.subtitle, 'HI');
  assert.ok(titleOnly.title.length < 120);
  assert.ok(marqueeTextPx(titleOnly.title) > 60);
  assertMarqueeCycle(titleOnly);

  const tier3 = buildMarqueePlan('M'.repeat(16), 'Hi', { slotMs: 4000 });
  assert.equal(tier3.trimmed, false);
  assert.equal(tier3.holdMs, 800);
  assert.equal(tier3.stepMs, 41);
  assert.equal(tier3.totalMs, 3998);
  assertMarqueeCycle(tier3, 4000);
});

test('a tiny or invalid slot falls back to one truncated static frame', async () => {
  for (const slotMs of [0, -20, Number.NaN, 100]) {
    const plan = buildMarqueePlan('A'.repeat(40), 'B'.repeat(40), { slotMs });
    assert.equal(plan.animated, false);
    assert.equal(plan.trimmed, true);
    assert.equal(plan.totalMs, 0);
    assert.ok(plan.title.length <= 15);
    assert.ok(plan.subtitle.length <= 15);
    assert.equal(plan.title.endsWith('.'), true);
  }

  const state = marqueeState('A'.repeat(40), 'B'.repeat(40));
  const plan = buildMarqueePlan(state.nowPlaying.track, state.nowPlaying.artist, { slotMs: 50 });
  const webp = await renderFrame(state, { slotMs: 50 });
  const fitted = await renderFrame({
    ...state,
    nowPlaying: { track: plan.title, artist: plan.subtitle, album: '' },
  });
  assert.deepEqual(webp, fitted);
  const meta = await sharp(webp).metadata();
  assert.equal(meta.width, 64);
  assert.equal(meta.height, 32);
  assert.ok(meta.pages === undefined || meta.pages === 1);
});

test('edge fade touches only clipped edges and leaves fitting lines solid', async () => {
  const state = marqueeState('M'.repeat(16), 'Hi');
  const faded = await readMarquee(await renderFrame(state));
  const plain = await readMarquee(await renderFrame(state, { edgeFade: false }));
  assertRgb(marqueePixel(plain, 0, 60, 2), MARQUEE_TITLE, 'plain right edge');
  assertRgb(marqueePixel(faded, 0, 60, 2), marqueeBlend(MARQUEE_TITLE, 0.65), 'faded right edge');
  assertRgb(marqueePixel(faded, 0, 2, 2), MARQUEE_TITLE, 'resting left edge stays solid');
  assertRgb(marqueePixel(plain, 1, 61, 2), MARQUEE_TITLE, 'plain incoming wrap');
  assertRgb(marqueePixel(faded, 1, 61, 2), marqueeBlend(MARQUEE_TITLE, 0.28), 'faded incoming wrap');
  assertRgb(marqueePixel(faded, 1, 2, 3), marqueeBlend(MARQUEE_TITLE, 0.28), 'faded left edge');
  assertRgb(marqueePixel(faded, 1, 3, 3), marqueeBlend(MARQUEE_TITLE, 0.65), 'faded inner left edge');
  assertRgb(marqueePixel(faded, 3, 61, 2), MARQUEE_TITLE, 'copy that ends on the viewport stays solid');
  assertRgb(marqueePixel(plain, 3, 61, 2), MARQUEE_TITLE, 'plain copy that ends on the viewport');
  assertRgb(marqueePixel(faded, 78, 3, 2), MARQUEE_TITLE, 'incoming copy clear of the left edge stays solid');
  assertRgb(marqueePixel(plain, 78, 3, 2), MARQUEE_TITLE, 'plain incoming copy clear of the left edge');

  for (let frame = 0; frame < faded.pages; frame++) {
    for (let row = 9; row < 14; row++) {
      for (let col = 0; col < 64; col++) {
        assertRgb(
          marqueePixel(faded, frame, col, row),
          marqueePixel(plain, frame, col, row),
          `artist row ${frame},${col},${row}`,
        );
      }
    }
    const pixel = marqueePixel(faded, frame, 2, 9);
    if (pixel[0] !== MARQUEE_BG[0] || pixel[1] !== MARQUEE_BG[1] || pixel[2] !== MARQUEE_BG[2]) {
      assertRgb(pixel, MARQUEE_ARTIST, `fitting artist ${frame}`);
    }
  }

  const fitting = marqueeState('Hello', 'World');
  assert.deepEqual(await renderFrame(fitting), await renderFrame(fitting, { edgeFade: true }));
  const still = await readMarquee(await renderFrame(fitting));
  for (let row = 2; row < 14; row++) {
    for (let col = 0; col < 64; col++) {
      const pixel = marqueePixel(still, 0, col, row);
      if (pixel[0] === MARQUEE_BG[0] && pixel[1] === MARQUEE_BG[1] && pixel[2] === MARQUEE_BG[2]) continue;
      const expected = row < 8 ? MARQUEE_TITLE : MARQUEE_ARTIST;
      assertRgb(pixel, expected, `static ink ${col},${row}`);
    }
  }
});

test('marquee timing options reject malformed values and honor valid integers', async () => {
  const malformed = [
    { gapPx: '16' },
    { baseStepMs: 0 },
    { baseStepMs: 10, minStepMs: 10 },
    { minStepMs: 10 },
    { baseHoldMs: 10, minHoldMs: 10 },
    { minHoldMs: 10 },
    { baseHoldMs: 65536 },
    { baseStepMs: 65536 },
    { baseStepMs: 65.5 },
    { minStepMs: 80 },
    { minHoldMs: 2000 },
    { gapPx: -1 },
    { maxFrames: 1000 },
  ];
  for (const options of malformed) {
    assert.throws(() => buildMarqueePlan('M'.repeat(16), 'Hi', options), RangeError);
  }
  for (const slotMs of ['15000', 15000.5]) {
    const plan = buildMarqueePlan('A'.repeat(40), 'Hi', { slotMs });
    assert.equal(plan.animated, false);
    assert.equal(plan.trimmed, true);
    assert.equal(plan.totalMs, 0);
  }

  // Boundary check: 11 ms is the lowest delay libwebp round-trips without promoting to 100 ms.
  const floorOpts = { slotMs: 1658, baseStepMs: 11, minStepMs: 11, baseHoldMs: 800, minHoldMs: 800 };
  const floorPlan = buildMarqueePlan('M'.repeat(16), 'Hi', floorOpts);
  assert.equal(floorPlan.animated, true);
  assert.equal(floorPlan.totalMs, 1658);
  const floorAnim = await readMarquee(await renderFrame(marqueeState('M'.repeat(16), 'Hi'), floorOpts));
  assert.equal(floorAnim.meta.delay.reduce((sum, delay) => sum + delay, 0), floorPlan.totalMs);
  assert.ok(floorAnim.meta.delay.reduce((sum, delay) => sum + delay, 0) <= floorOpts.slotMs);

  // Boundary check: 65535 ms is the maximum delay Sharp accepts.
  const ceilOpts = { slotMs: 70000, baseHoldMs: 65535, minHoldMs: 800, baseStepMs: 35, minStepMs: 35 };
  const ceilPlan = buildMarqueePlan('M'.repeat(16), 'Hi', ceilOpts);
  assert.equal(ceilPlan.animated, true);
  assert.equal(ceilPlan.holdMs, 65535);
  const ceilAnim = await readMarquee(await renderFrame(marqueeState('M'.repeat(16), 'Hi'), ceilOpts));
  assert.equal(ceilAnim.meta.delay.reduce((sum, delay) => sum + delay, 0), ceilPlan.totalMs);

  const options = {
    slotMs: 8000,
    baseStepMs: 40,
    minStepMs: 20,
    baseHoldMs: 900,
    minHoldMs: 500,
    gapPx: 12,
    maxFrames: 200,
  };
  const plan = buildMarqueePlan('M'.repeat(16), 'Hi', options);
  assert.equal(plan.animated, true);
  assert.equal(plan.trimmed, false);
  assert.equal(plan.holdMs, 900);
  assert.equal(plan.stepMs, 40);
  assert.equal(plan.frames.length, 75);
  assert.equal(plan.totalMs, 3860);
  assert.ok(plan.frames.length <= options.maxFrames);
  assert.ok(plan.totalMs <= options.slotMs);
  const anim = await readMarquee(await renderFrame(marqueeState('M'.repeat(16), 'Hi'), options));
  assert.equal(anim.meta.loop, 0);
  assert.equal(anim.meta.delay.reduce((sum, delay) => sum + delay, 0), plan.totalMs);
  assert.ok(plan.totalMs <= options.slotMs);
});

test('the frame cap trims a huge line before any pixels are allocated', () => {
  for (const options of [
    { baseStepMs: 11, minStepMs: 11 },
    { baseStepMs: 11, minStepMs: 11, slotMs: 100000 },
  ]) {
    const slotMs = options.slotMs ?? 15000;
    const plan = buildMarqueePlan('A'.repeat(4000), 'Hi', options);
    assert.equal(plan.animated, true);
    assert.equal(plan.trimmed, true);
    assert.ok(plan.frames.length <= 500);
    assert.ok(plan.frames.length >= 2);
    assert.ok(plan.totalMs <= slotMs);
    assert.equal(plan.totalMs > 0, true);
    assertMarqueeCycle(plan, slotMs);
  }
});

test('a dual line that cannot share the slot scrolls the full title alone', () => {
  const plan = buildMarqueePlan('M'.repeat(16), 'M'.repeat(16), { slotMs: 5000 });
  assert.equal(plan.animated, true);
  assert.equal(plan.trimmed, true);
  assert.equal(plan.title, 'M'.repeat(16));
  assert.equal(plan.subtitle, `${'M'.repeat(14)}.`);
  assert.ok(marqueeTextPx(plan.subtitle) <= 60);
  assert.equal(plan.totalMs, 4988);
  assert.ok(plan.totalMs <= 5000);
  assertMarqueeCycle(plan, 5000);

  const tooSmall = buildMarqueePlan('M'.repeat(16), 'M'.repeat(16), { slotMs: 3529 });
  assert.equal(tooSmall.animated, false);
  assert.equal(tooSmall.trimmed, true);
  assert.equal(tooSmall.totalMs, 0);
  assert.ok(marqueeTextPx(tooSmall.title) <= 60);
  assert.ok(marqueeTextPx(tooSmall.subtitle) <= 60);

  const oneLine = buildMarqueePlan('M'.repeat(16), 'M'.repeat(16), { slotMs: 3530 });
  assert.equal(oneLine.animated, true);
  assert.equal(oneLine.title, 'M'.repeat(16));
  assert.equal(oneLine.trimmed, true);
  assert.equal(oneLine.totalMs, 3530);
  assert.ok(oneLine.totalMs <= 3530);

  // If trimming the title lands on a space and leaves it static, fall back to scrolling the artist.
  const artistFallback = buildMarqueePlan(`${'A'.repeat(14)} LONG TITLE`, 'M'.repeat(16), { slotMs: 3530 });
  assert.equal(artistFallback.animated, true);
  assert.equal(artistFallback.trimmed, true);
  assert.equal(artistFallback.title, `${'A'.repeat(14)}.`);
  assert.equal(artistFallback.subtitle, 'M'.repeat(16));
  assert.equal(artistFallback.totalMs, 3530);
  assertMarqueeCycle(artistFallback, 3530);

  // If an even paired split hits a space at the 16-char boundary, shift one glyph so both lines still scroll.
  const shiftedTitle = buildMarqueePlan(`${'A'.repeat(14)} LONG TITLE`, 'M'.repeat(24), { slotMs: 7200 });
  assert.equal(shiftedTitle.animated, true);
  assert.equal(shiftedTitle.trimmed, true);
  assert.equal(shiftedTitle.title, `${'A'.repeat(14)} L.`);
  assert.equal(shiftedTitle.subtitle, `${'M'.repeat(15)}.`);
  assert.equal(shiftedTitle.totalMs, 7200);
  assertMarqueeCycle(shiftedTitle, 7200);

  const shiftedArtist = buildMarqueePlan('M'.repeat(24), `${'A'.repeat(14)} LONG ARTIST`, { slotMs: 7200 });
  assert.equal(shiftedArtist.animated, true);
  assert.equal(shiftedArtist.trimmed, true);
  assert.equal(shiftedArtist.title, `${'M'.repeat(15)}.`);
  assert.equal(shiftedArtist.subtitle, `${'A'.repeat(14)} L.`);
  assert.equal(shiftedArtist.totalMs, 7200);
  assertMarqueeCycle(shiftedArtist, 7200);
});

function marqueeElapsedPage(anim, timeMs) {
  let elapsed = 0;
  for (let page = 0; page < anim.pages; page++) {
    elapsed += anim.meta.delay[page];
    if (timeMs < elapsed) return page;
  }
  return 0;
}

function marqueePlanFrame(plan, timeMs) {
  let elapsed = 0;
  for (const frame of plan.frames) {
    elapsed += frame.delay;
    if (timeMs < elapsed) return frame;
  }
  return plan.frames[0];
}

function underscoreInk(offset, length, gapPx) {
  const period = length * 4 - 1 + gapPx;
  const ink = new Set();
  for (const origin of [2 - offset, 2 - offset + period]) {
    for (let index = 0; index < length; index++) {
      for (let col = 0; col < 3; col++) {
        const x = origin + index * 4 + col;
        if (x >= 2 && x < 62) ink.add(x);
      }
    }
  }
  return ink;
}

test('identical blank marquee frames coalesce without changing the timeline', async () => {
  const track = '_'.repeat(16);
  const options = { gapPx: 100, edgeFade: false };
  const plan = buildMarqueePlan(track, 'Hi', options);
  assert.equal(plan.animated, true);
  assert.equal(plan.frames.length, 163);
  const anim = await readMarquee(await renderFrame(marqueeState(track, 'Hi'), options));
  assert.ok(anim.pages < plan.frames.length);
  assert.equal(anim.meta.delay.length, anim.pages);
  assert.equal(anim.meta.delay.reduce((sum, delay) => sum + delay, 0), plan.totalMs);
  assert.equal(anim.meta.loop, 0);

  const timeAt = (offset) => {
    let elapsed = 0;
    for (const frame of plan.frames) {
      if (frame.tOff === offset) return elapsed;
      elapsed += frame.delay;
    }
    throw new Error(`missing offset ${offset}`);
  };
  const samples = [0, timeAt(30), timeAt(80), timeAt(104), plan.totalMs];
  const gapPage = marqueeElapsedPage(anim, timeAt(63));
  assert.equal(marqueeElapsedPage(anim, timeAt(80)), gapPage);
  assert.equal(marqueeElapsedPage(anim, timeAt(103)), gapPage);
  assert.notEqual(marqueeElapsedPage(anim, timeAt(104)), gapPage);

  for (const time of samples) {
    const frame = marqueePlanFrame(plan, time);
    const page = marqueeElapsedPage(anim, time);
    const ink = underscoreInk(frame.tOff, 16, 100);
    for (let x = 2; x < 62; x++) {
      const pixel = marqueePixel(anim, page, x, 6);
      assertRgb(pixel, ink.has(x) ? MARQUEE_TITLE : MARQUEE_BG, `underscore t=${time} x=${x}`);
    }
    for (let y = 2; y < 6; y++) {
      for (let x = 2; x < 62; x++) {
        assertRgb(marqueePixel(anim, page, x, y), MARQUEE_BG, `blank title row t=${time}`);
      }
    }
  }
});

test('unknown video question mark stays visible and a 16-character title ending in ? marquees', async () => {
  const webp = await renderFrame({
    input: 'APPLE TV',
    video: null,
    codec: 'PCM',
    family: 'pcm',
    sampleRate: '48 KHZ',
  });
  const { data, info } = await sharp(webp).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let glyph = false;
  for (let y = 16; y <= 20; y += 1) {
    for (let x = 5; x <= 7; x += 1) {
      const offset = (y * info.width + x) * 3;
      if (data[offset] === 176 && data[offset + 1] === 192 && data[offset + 2] === 208) glyph = true;
    }
  }
  assert.equal(glyph, true);
  const title = `${'A'.repeat(15)}?`;
  const plan = buildMarqueePlan(title, '');
  assert.equal(plan.title, title);
  assert.equal(plan.animated, true);
});

test('HDMI grace keeps fresh mute and video while holding audio fields', () => {
  let now = 0;
  const stabilize = createStateStabilizer({ now: () => now, noSignalGraceMs: 50, rateSkewGraceMs: 50 });
  const song = {
    power: 'on',
    input: 'APPLE TV',
    appleMusicPlaying: true,
    codec: 'PCM',
    family: 'pcm',
    sampleRate: '48 KHZ',
    bitDepth: '16 BIT',
    mute: false,
    video: 'SDR',
    nowPlaying: { track: 'A' },
  };
  stabilize(song);
  const lost = {
    ...song,
    codec: 'NO SIGNAL',
    family: 'other',
    sampleRate: null,
    bitDepth: null,
    bitrate: '320 KBPS',
    mute: true,
    video: 'HDR',
  };
  const heldLoss = stabilize(lost);
  assert.equal(heldLoss.mute, true);
  assert.equal(heldLoss.video, 'HDR');
  assert.equal(heldLoss.codec, 'PCM');
  assert.equal(heldLoss.family, 'pcm');
  assert.equal(heldLoss.sampleRate, '48 KHZ');
  assert.equal(heldLoss.bitDepth, '16 BIT');
  assert.equal(Object.hasOwn(heldLoss, 'bitrate'), false);
  now = 50;
  assert.equal(stabilize(lost).codec, 'NO SIGNAL');
  stabilize(song);
  const skewed = { ...song, sampleRate: '96 KHZ', mute: true, video: 'DV' };
  const heldRate = stabilize(skewed);
  assert.equal(heldRate.mute, true);
  assert.equal(heldRate.video, 'DV');
  assert.equal(heldRate.sampleRate, '48 KHZ');
  assert.equal(heldRate.codec, 'PCM');
  assert.equal(heldRate.bitDepth, '16 BIT');
});

test('Sonos tag extraction ignores closing tags hidden in CDATA and comments', () => {
  assert.equal(
    xmlTag('<dc:title><![CDATA[Literal </dc:title> text]]></dc:title>', 'dc:title'),
    'Literal </dc:title> text',
  );
  assert.equal(
    xmlTag('<TrackMetaData><![CDATA[keep </TrackMetaData> inside]]></TrackMetaData>', 'TrackMetaData'),
    'keep </TrackMetaData> inside',
  );
  const hidden = '<DIDL-Lite><![CDATA[<dc:title>Fake</dc:title>]]>'
    + '<!-- <dc:title>Nope</dc:title> -->'
    + '<item><dc:title foo=">">Real?</dc:title></item></DIDL-Lite>';
  assert.equal(xmlTag(hidden, 'dc:title'), 'Real?');
});

test('Apple Music badges follow the selected track instead of the album', async () => {
  const albumOnly = '<script id="serialized-server-data">'
    + '{"id":"268443092","audioBadges":{"lossless":true,"hiResLossless":true}}'
    + '</script>';
  assert.equal(parseAppleMusicBadges(albumOnly, '268443097'), null);
  const mixed = `<script id="serialized-server-data">${JSON.stringify([
    { id: '268443092', audioBadges: { lossless: true, hiResLossless: true } },
    { id: '268443097', audioBadges: { lossless: true, hiResLossless: false } },
  ])}</script>`;
  assert.deepEqual(parseAppleMusicBadges(mixed, '268443097'), {
    dolbyAtmos: false,
    lossless: true,
    hiResLossless: false,
  });
  const nestedAlbum = `<script id="serialized-server-data">${JSON.stringify({
    id: '268443097',
    album: { audioBadges: { lossless: true, hiResLossless: true } },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(nestedAlbum, '268443097'), null);
  const songAttributes = `<script id="serialized-server-data">${JSON.stringify({
    id: '268443097',
    type: 'songs',
    attributes: { audioBadges: { lossless: true, hiResLossless: false } },
  })}</script>`;
  assert.deepEqual(parseAppleMusicBadges(songAttributes, '268443097'), {
    dolbyAtmos: false,
    lossless: true,
    hiResLossless: false,
  });
  let nestedFetches = 0;
  const nestedLookup = createAppleMusicLookup({
    fetchImpl: async (url) => {
      nestedFetches += 1;
      if (String(url).includes('itunes.apple.com')) {
        return new Response(JSON.stringify({
          results: [{
            trackName: 'So What',
            artistName: 'Miles Davis',
            collectionName: 'Kind of Blue',
            trackId: 268443097,
            trackViewUrl: 'https://music.apple.com/us/album/so-what/268443092?i=268443097',
          }],
        }));
      }
      return new Response(nestedAlbum);
    },
  });
  assert.equal(await nestedLookup.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' }), null);
  assert.equal(await nestedLookup.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' }), null);
  assert.equal(nestedFetches, 2);

  const measured = { codec: 'PCM', family: 'pcm', sampleRate: '44.1 KHZ', bitDepth: '16 BIT' };
  assert.deepEqual(appleMusicAudioOverride(null, measured), {});
  assert.deepEqual(
    appleMusicAudioOverride(null, { ...measured, sampleRate: '96 KHZ', bitDepth: null }),
    { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT' },
  );

  const albumLookup = createAppleMusicLookup({
    fetchImpl: async (url) => {
      if (String(url).includes('itunes.apple.com')) {
        return new Response(JSON.stringify({
          results: [{
            trackName: 'So What',
            artistName: 'Miles Davis',
            collectionName: 'Kind of Blue',
            trackId: 268443097,
            trackViewUrl: 'https://music.apple.com/us/album/so-what/268443092?i=268443097',
          }],
        }));
      }
      return new Response(albumOnly);
    },
  });
  assert.equal(
    await albumLookup.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' }),
    null,
  );

  const mixedLookup = createAppleMusicLookup({
    fetchImpl: async (url) => {
      if (String(url).includes('itunes.apple.com')) {
        return new Response(JSON.stringify({
          results: [{
            trackName: 'So What',
            artistName: 'Miles Davis',
            collectionName: 'Kind of Blue',
            trackViewUrl: 'https://music.apple.com/us/album/so-what/268443092?i=268443097',
          }],
        }));
      }
      return new Response(mixed);
    },
  });
  assert.deepEqual(
    await mixedLookup.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' }),
    { dolbyAtmos: false, lossless: true, hiResLossless: false },
  );
});

test('device reads are bounded and non-OK bodies are cancelled', async () => {
  let yamahaCancels = 0;
  await assert.rejects(() => readState(null, {
    fetchImpl: async (url) => {
      if (String(url).includes('getStatus')) {
        const body = JSON.stringify({ response_code: 0, power: 'on', input: 'audio1', mute: false });
        return new Response(body);
      }
      return {
        ok: false,
        status: 503,
        body: { cancel: async () => { yamahaCancels += 1; } },
      };
    },
  }), /Yamaha main\/getSignalInfo: HTTP 503/);
  assert.equal(yamahaCancels, 1);

  let streamCancels = 0;
  await assert.rejects(() => readState(null, {
    fetchImpl: async (url) => {
      if (String(url).includes('getStatus')) {
        const body = JSON.stringify({ response_code: 0, power: 'on', input: 'audio1', mute: false });
        return new Response(body);
      }
      let sent = 0;
      return {
        ok: true,
        headers: { get: () => null },
        body: {
          getReader() {
            return {
              async read() {
                sent += 1;
                if (sent > 2) return { done: true, value: undefined };
                return { done: false, value: Buffer.alloc(200000) };
              },
              async cancel() { streamCancels += 1; },
            };
          },
          async cancel() { streamCancels += 1; },
        },
      };
    },
  }), /Yamaha main\/getSignalInfo failed: response exceeded/);
  assert.ok(streamCancels > 0);

  let sonosCancels = 0;
  await assert.rejects(() => readSonosNowPlaying({
    host: '127.0.0.1',
    maxBytes: 16,
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      body: { cancel: async () => { sonosCancels += 1; } },
    }),
  }), /Sonos GetTransportInfo: HTTP 503/);
  assert.equal(sonosCancels, 1);
  await assert.rejects(() => readSonosNowPlaying({
    host: '127.0.0.1',
    maxBytes: 16,
    fetchImpl: async () => ({
      ok: true,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? '1000' : null) },
      body: { cancel: async () => { sonosCancels += 1; } },
      text: async () => 'x'.repeat(1000),
    }),
  }), /Sonos GetTransportInfo failed: response exceeded 16 bytes/);
  assert.equal(sonosCancels, 2);

  let musicCancels = 0;
  const lookup = createAppleMusicLookup({
    maxSearchBytes: 32,
    maxPageBytes: 32,
    fetchImpl: async (url) => {
      if (String(url).includes('itunes.apple.com')) {
        return {
          ok: false,
          status: 500,
          body: { cancel: async () => { musicCancels += 1; } },
        };
      }
      return new Response('x'.repeat(64));
    },
  });
  assert.equal(await lookup.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' }), null);
  assert.equal(musicCancels, 1);
  const oversized = createAppleMusicLookup({
    maxPageBytes: 16,
    fetchImpl: async (url) => {
      if (String(url).includes('itunes.apple.com')) {
        return new Response(JSON.stringify({
          results: [{
            trackName: 'So What',
            artistName: 'Miles Davis',
            collectionName: 'Kind of Blue',
            trackViewUrl: 'https://music.apple.com/us/album/so-what/1?i=2',
          }],
        }));
      }
      return {
        ok: true,
        headers: { get: () => null },
        body: {
          getReader() {
            return {
              async read() {
                return { done: false, value: Buffer.alloc(64) };
              },
              async cancel() { musicCancels += 1; },
            };
          },
          async cancel() { musicCancels += 1; },
        },
      };
    },
  });
  assert.equal(await oversized.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' }), null);
  assert.ok(musicCancels > 1);
});

test('a failed Yamaha signal read aborts and settles sibling device reads', async () => {
  let active = 0;
  let maxActive = 0;
  let aborted = 0;
  const slowSonos = (_inputId, ctx) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise((_resolve, reject) => {
      const timer = setTimeout(() => {
        active -= 1;
        reject(new Error('sibling was not aborted'));
      }, 1000);
      const stop = () => {
        clearTimeout(timer);
        active -= 1;
        aborted += 1;
        reject(new DOMException('The operation was aborted', 'AbortError'));
      };
      if (ctx.signal.aborted) stop();
      else ctx.signal.addEventListener('abort', stop, { once: true });
    });
  };
  const read = () => readState(null, {
    readStatus: async () => ({ power: 'on', input: 'hdmi1', mute: false }),
    readSignal: async () => { throw new Error('signal down'); },
    readYamahaNowPlaying: async () => null,
    readSonos: slowSonos,
    readAppleTv: async () => null,
    readVideo: async () => null,
  });
  const started = Date.now();
  await assert.rejects(read(), /signal down/);
  assert.equal(active, 0);
  assert.equal(aborted, 1);
  await assert.rejects(read(), /signal down/);
  assert.equal(active, 0);
  assert.equal(aborted, 2);
  assert.equal(maxActive, 1);
  assert.ok(Date.now() - started < 500);
});

test('stalled Apple TV shutdown does not start a second bridge', async () => {
  const kills = [];
  let spawns = 0;
  let current;
  const client = new AppleTvClient({
    host: 'tv.test',
    airplayCredentials: 'cred',
    stopTimeoutMs: 40,
    log() {},
    spawnImpl() {
      spawns += 1;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = { end() {} };
      child.kill = (signal) => { kills.push(signal); };
      current = child;
      return child;
    },
  });
  try {
    assert.equal(client.readState(), null);
    assert.equal(spawns, 1);
    client.close();
    assert.deepEqual(kills, ['SIGTERM']);
    assert.equal(client.readState(), null);
    assert.equal(spawns, 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
    assert.equal(spawns, 1);
    current.emit('close');
    client.readState();
    assert.equal(spawns, 2);
  } finally {
    client.close();
  }
});

test('Apple TV bridge errors redact credentials from stdout and stderr', async (t) => {
  const airplay = 'airplay-secret-token';
  const companion = 'companion-secret-token';
  const blob = 'ab'.repeat(20);
  const logs = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = { end() {} };
  child.kill = () => {};
  const client = new AppleTvClient({
    host: 'tv.test',
    airplayCredentials: airplay,
    companionCredentials: companion,
    log: (_level, message) => logs.push(message),
    spawnImpl: () => child,
  });
  try {
    client.readState();
    child.stdout.write(`${JSON.stringify({ ok: false, error: `stdout ${airplay} ${blob}` })}\n`);
    assert.equal(client.lastError.includes(airplay), false);
    assert.equal(client.lastError.includes(blob), false);
    child.stderr.write(`boom ${companion} ${blob}\n`);
    assert.equal(client.lastError.includes(airplay), false);
    assert.equal(client.lastError.includes(companion), false);
    assert.equal(client.lastError.includes(blob), false);
    assert.ok(client.lastError.length <= 160);
    child.emit('close');
    const logged = logs.join('\n');
    assert.equal(logged.includes(airplay), false);
    assert.equal(logged.includes(companion), false);
    assert.equal(logged.includes(blob), false);
  } finally {
    client.close();
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'avr-atv-redact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bridgePath = path.join(dir, 'bridge.mjs');
  const options = {
    bridgePath,
    pythonBin: process.execPath,
    host: 'tv.test',
    airplayCredentials: airplay,
    companionCredentials: companion,
    timeoutMs: 2000,
  };
  await writeFile(bridgePath, `
    const airplay = process.env.APPLE_TV_AIRPLAY_CREDENTIALS;
    const companion = process.env.APPLE_TV_COMPANION_CREDENTIALS;
    console.error('stderr ' + companion);
    console.log(JSON.stringify({ ok: false, error: 'stdout ' + airplay + ' ${blob}' }));
  `);
  await assert.rejects(() => readAppleTvOnce(options), (error) => {
    assert.equal(error.message.includes(airplay), false);
    assert.equal(error.message.includes(companion), false);
    assert.equal(error.message.includes(blob), false);
    assert.ok(error.message.length <= 160);
    return true;
  });
  await writeFile(bridgePath, `
    console.error('stderr ' + process.env.APPLE_TV_COMPANION_CREDENTIALS + ' ${blob}');
    process.exit(1);
  `);
  await assert.rejects(() => readAppleTvOnce(options), (error) => {
    assert.equal(error.message.includes(companion), false);
    assert.equal(error.message.includes(blob), false);
    assert.ok(error.message.length <= 160);
    return true;
  });
});

test('pyatv bridge sanitizes credential errors, ignores unsupported app metadata, and bounds cleanup', () => {
  const fixture = String.raw`
import asyncio, json, os, runpy, sys, time, types
bridge = runpy.run_path(sys.argv[1])
secret = 'airplay-secret-token'
companion = 'companion-secret-token'
os.environ['APPLE_TV_AIRPLAY_CREDENTIALS'] = secret
os.environ['APPLE_TV_COMPANION_CREDENTIALS'] = companion

class InvalidCredentialsError(Exception):
    pass
class AuthenticationError(Exception):
    pass
code, message = bridge['classify_error'](InvalidCredentialsError('bad ' + secret))
assert code == 'invalid_credentials' and message == 'Apple TV authentication failed' and secret not in message
code, message = bridge['classify_error'](AuthenticationError(companion))
assert code == 'invalid_credentials' and message == 'Apple TV authentication failed' and companion not in message
outputs = []
bridge['emit_error'].__globals__['emit'] = outputs.append
bridge['emit_error'](RuntimeError('frag-9xK2 ' + secret + ' ' + companion))
assert outputs[-1]['code'] == 'bridge_error', outputs[-1]
assert outputs[-1]['error'] == 'Apple TV bridge error', outputs[-1]
encoded = json.dumps(outputs[-1])
assert 'frag-9xK2' not in encoded and secret not in encoded and companion not in encoded

class NotSupportedError(Exception):
    pass
fake = types.ModuleType('pyatv')
fake.interface = types.SimpleNamespace(PushListener=object, DeviceListener=object)
exceptions = types.ModuleType('pyatv.exceptions')
exceptions.NotSupportedError = NotSupportedError
fake.exceptions = exceptions
sys.modules['pyatv'] = fake
sys.modules['pyatv.exceptions'] = exceptions

class Meta:
    @property
    def app(self):
        raise NotSupportedError('FeatureName.App')
    async def playing(self):
        return types.SimpleNamespace(title='Song')

class Producer:
    @property
    def listener(self):
        return self.ref()
    @listener.setter
    def listener(self, target):
        self.ref = weakref.ref(target)

import weakref
class Updater(Producer):
    def start(self):
        self.listener.playstatus_update(self, types.SimpleNamespace(title='Pushed'))
    def stop(self):
        pass
class Device(Producer):
    def __init__(self):
        self.push_updater = Updater()
        self.metadata = Meta()
    def close(self):
        async def cleanup():
            await asyncio.sleep(0)
        return {asyncio.create_task(cleanup())}

device = Device()
async def scan(host, timeout):
    return object()
async def connect(config, loop):
    return device
fake.connect = connect
state = bridge['cmd_read'].__globals__
playback = []
def capture(payload):
    playback.append(payload)
state.update(scan_host=scan, apply_credentials=lambda config: None, emit=capture)

original_sleep = asyncio.sleep
sleeps = []
async def fast_sleep(delay, *args, **kwargs):
    sleeps.append(delay)
    if len([item for item in sleeps if item >= 4]) >= 2:
        try:
            os.close(writer)
        except OSError:
            pass
    await original_sleep(0)
asyncio.sleep = fast_sleep

async def check():
    reader, writer_fd = os.pipe()
    global writer
    writer = writer_fd
    sys.stdin = os.fdopen(reader)
    try:
        await bridge['cmd_read']('mock', 1)
        await bridge['cmd_watch']('mock', 1)
    finally:
        sys.stdin.close()
    ok = [item for item in playback if item.get('ok')]
    assert all(item.get('appId') is None and item.get('appName') is None for item in ok), ok
    assert len([item for item in ok if item.get('track') == 'Song']) >= 3, ok
    assert any(item.get('track') == 'Pushed' for item in ok), ok

    started = time.monotonic()
    slow = Device()
    async def close_slow():
        await original_sleep(30)
    slow.close = lambda: {asyncio.create_task(close_slow())}
    async def connect_slow(config, loop):
        return slow
    state['fake_connect'] = connect_slow
    fake.connect = connect_slow
    await bridge['cmd_read']('mock', 0.25)
    assert time.monotonic() - started < 1.5

    async def hung(host, timeout, stop_event, close_tasks=None):
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            await original_sleep(30)
    state['watch_device'] = hung
    reader, writer_fd = os.pipe()
    sys.stdin = os.fdopen(reader)
    os.close(writer_fd)
    started = time.monotonic()
    try:
        await bridge['cmd_watch']('mock', 0.25)
    finally:
        sys.stdin.close()
    assert time.monotonic() - started < 1.5

asyncio.run(check())
`;
  execFileSync('python3', ['-c', fixture, atvBridgePath], {
    timeout: 8000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
});

test('pin guard uses the value Node would load when export is tab-separated', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-pin-tab-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  const oldPin = fingerprint.replace(/^AB/, '00');
  const original = `LG_TV_CERT_FINGERPRINT=${oldPin}\nexport\tLG_TV_CERT_FINGERPRINT=${fingerprint}\n`;
  await writeFile(envPath, original, { mode: 0o600 });
  await assert.rejects(
    () => pinLgCert({
      host: '192.0.2.51',
      envPath,
      readFingerprint: async () => fingerprint,
      rotate: false,
    }),
    /Refusing to overwrite LG_TV_CERT_FINGERPRINT/,
  );
  assert.equal(await readFile(envPath, 'utf8'), original);
  const rotated = await pinLgCert({
    host: '192.0.2.51',
    envPath,
    readFingerprint: async () => fingerprint,
    rotate: true,
  });
  assert.equal(rotated.updated, true);
  const text = await readFile(envPath, 'utf8');
  assert.equal(parseEnv(text).LG_TV_CERT_FINGERPRINT, fingerprint);
  const printed = execFileSync(process.execPath, ['--env-file', envPath, '-p', 'process.env.LG_TV_CERT_FINGERPRINT'], {
    encoding: 'utf8',
  });
  assert.equal(printed.trim(), fingerprint);

  const remoteDir = mkdtempSync(path.join(tmpdir(), 'avr-remote-tab-'));
  t.after(() => rmSync(remoteDir, { recursive: true, force: true }));
  const remotePath = path.join(remoteDir, '.env');
  await writeFile(remotePath, original, { mode: 0o644 });
  const rejected = await runRemoteEnvScript(buildRemoteEnvScript({
    remotePath,
    updates: { LG_TV_CERT_FINGERPRINT: fingerprint },
    rotate: false,
  }));
  assert.notEqual(rejected.code, 0);
  assert.match(rejected.stderr, /Refusing to overwrite LG_TV_CERT_FINGERPRINT/);
  assert.equal(await readFile(remotePath, 'utf8'), original);
  const remoteRotated = await runRemoteEnvScript(buildRemoteEnvScript({
    remotePath,
    updates: { LG_TV_CERT_FINGERPRINT: fingerprint },
    rotate: true,
  }));
  assert.equal(remoteRotated.code, 0, remoteRotated.stderr);
  const remoteText = await readFile(remotePath, 'utf8');
  assert.equal(parseEnv(remoteText).LG_TV_CERT_FINGERPRINT, fingerprint);
  const remotePrinted = execFileSync(
    process.execPath,
    ['--env-file', remotePath, '-p', 'process.env.LG_TV_CERT_FINGERPRINT'],
    { encoding: 'utf8' },
  );
  assert.equal(remotePrinted.trim(), fingerprint);
});

test('first-time LG pairing pins the certificate before any SSAP register', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-pair-order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  let sent = 0;
  const mismatched = fakeWs();
  mismatched.peerFingerprint256 = fingerprint.replace(/^AB/, '00');
  mismatched.send = () => { sent += 1; };
  await assert.rejects(() => pairLg({
    host: 'lg.test',
    envPath,
    certFingerprint: fingerprint,
    openSocket: async () => mismatched,
  }), /fingerprint mismatch/);
  assert.equal(sent, 0);

  const certFor = (name) => {
    const keyPath = path.join(dir, `${name}.key`);
    const certPath = path.join(dir, `${name}.crt`);
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath,
      '-days', '1', '-nodes', '-subj', `/CN=${name}`,
    ], { stdio: 'ignore' });
    return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  };
  const certA = certFor('a');
  const certB = certFor('b');
  const server = https.createServer({ key: certA.key, cert: certA.cert });
  const wss = new WebSocketServer({ server });
  const order = [];
  let ssap = 0;
  server.on('upgrade', () => order.push('upgrade'));
  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      ssap += 1;
      order.push('ssap');
      const msg = JSON.parse(String(raw));
      socket.send(JSON.stringify({
        id: msg.id,
        type: 'registered',
        payload: { 'client-key': 'abcdefgh' },
      }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  try {
    await assert.rejects(() => pairLg({
      host: '127.0.0.1',
      port,
      envPath,
      timeoutMs: 4000,
      readFingerprint: async (opts) => {
        const value = await readPeerFingerprint(opts);
        order.push('probe-done');
        assert.equal(order.includes('upgrade'), false);
        server.setSecureContext({ key: certB.key, cert: certB.cert });
        return value;
      },
    }), /fingerprint mismatch/);
    assert.equal(ssap, 0);
    assert.equal(order.includes('upgrade'), false);
    assert.ok(order.includes('probe-done'));
    assert.equal(await readFile(envPath, 'utf8').catch(() => ''), '');

    server.setSecureContext({ key: certA.key, cert: certA.cert });
    order.length = 0;
    const pairedPath = path.join(dir, 'paired.env');
    const key = await pairLg({
      host: '127.0.0.1',
      port,
      envPath: pairedPath,
      timeoutMs: 4000,
      readFingerprint: async (opts) => {
        const value = await readPeerFingerprint(opts);
        order.push('probe-done');
        assert.equal(order.includes('upgrade'), false);
        return value;
      },
    });
    assert.equal(key, 'abcdefgh');
    assert.equal(ssap, 1);
    assert.ok(order.indexOf('probe-done') < order.indexOf('upgrade'));
    assert.ok(order.indexOf('upgrade') < order.indexOf('ssap'));
    const probed = (await readPeerFingerprint({ host: '127.0.0.1', port, timeoutMs: 2000 })).trim().toUpperCase();
    const saved = parseEnv(await readFile(pairedPath, 'utf8'));
    assert.equal(saved.LG_TV_IP, '127.0.0.1');
    assert.equal(saved.LG_CLIENT_KEY, 'abcdefgh');
    assert.equal(saved.LG_TV_CERT_FINGERPRINT, probed);
    assert.equal((await stat(pairedPath)).mode & 0o777, 0o600);
  } finally {
    wss.close();
    server.close();
    await once(server, 'close');
  }
});

test('env rewrites keep a stored LG pin and unrelated values across tabbed multiline quotes', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-env-tab-quote-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  const original = [
    'OTHER=keep',
    `LG_TV_CERT_FINGERPRINT=${fingerprint}`,
    'export\tNOTE="first',
    'LG_CLIENT_KEY=inside',
    'last"',
    'UNRELATED=yes',
    '',
  ].join('\n');
  await writeFile(envPath, original, { mode: 0o600 });
  const pinned = await pinLgCert({
    host: 'lg.test',
    envPath,
    readFingerprint: async () => fingerprint,
  });
  assert.equal(pinned.updated, false);
  assert.equal(await readFile(envPath, 'utf8'), original);

  const updated = await upsertEnvFile(envPath, {
    LG_CLIENT_KEY: 'new-key-value',
    LG_TV_CERT_FINGERPRINT: fingerprint,
  }, { guardPin: true });
  assert.equal(updated, true);
  const parsed = parseEnv(await readFile(envPath, 'utf8'));
  assert.equal(parsed.LG_TV_CERT_FINGERPRINT, fingerprint);
  assert.equal(parsed.OTHER, 'keep');
  assert.equal(parsed.UNRELATED, 'yes');
  assert.equal(parsed.LG_CLIENT_KEY, 'new-key-value');
  assert.equal(parsed['export\tNOTE'], 'first\nLG_CLIENT_KEY=inside\nlast');

  const remoteDir = mkdtempSync(path.join(tmpdir(), 'avr-remote-tab-quote-'));
  t.after(() => rmSync(remoteDir, { recursive: true, force: true }));
  const remotePath = path.join(remoteDir, '.env');
  await writeFile(remotePath, original);
  const remote = await runRemoteEnvScript(buildRemoteEnvScript({
    remotePath,
    updates: { LG_CLIENT_KEY: 'new-key-value', LG_TV_CERT_FINGERPRINT: fingerprint },
  }));
  assert.equal(remote.code, 0, remote.stderr);
  const remoteParsed = parseEnv(await readFile(remotePath, 'utf8'));
  assert.equal(remoteParsed.LG_TV_CERT_FINGERPRINT, fingerprint);
  assert.equal(remoteParsed.OTHER, 'keep');
  assert.equal(remoteParsed.UNRELATED, 'yes');
  assert.equal(remoteParsed.LG_CLIENT_KEY, 'new-key-value');
  assert.equal(remoteParsed['export\tNOTE'], 'first\nLG_CLIENT_KEY=inside\nlast');

  const before = 'OTHER=keep\n';
  await writeFile(envPath, before, { mode: 0o600 });
  await assert.rejects(
    () => upsertEnvFile(envPath, { LG_CLIENT_KEY: 'abc#def' }),
    /round-trip/,
  );
  assert.equal(await readFile(envPath, 'utf8'), before);
  await assert.rejects(stat(envPath + '.lock'), { code: 'ENOENT' });
});

test('malformed Sonos tags do not rescan the buffer', () => {
  const started = Date.now();
  assert.equal(extractXmlTag('<dc:title>' + '<x'.repeat(50000), 'dc:title'), '');
  assert.equal(extractXmlTag('<a'.repeat(50000), 'dc:title'), '');
  assert.ok(Date.now() - started < 150);
});

test('bounded bodies reject oversized chunks before copying and decode a UTF-8 BOM', async () => {
  let copied = false;
  const chunk = {
    byteLength: 1,
    get length() {
      copied = true;
      return 1000;
    },
    [Symbol.iterator]() {
      copied = true;
      return [][Symbol.iterator]();
    },
  };
  const readerFor = (value) => ({
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
    },
  });
  await assert.rejects(() => readBoundedBody(readerFor(chunk), 16), (error) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal(error.message, 'Unsupported response stream chunk');
    return true;
  });
  assert.equal(copied, false);
  await assert.rejects(() => readBoundedBody(readerFor(new Uint8Array(80)), 16), /response exceeded 16 bytes/);
  const backing = new Uint8Array(1000);
  backing.fill(0x41);
  const view = backing.subarray(10, 12);
  view.set([0x68, 0x69]);
  assert.equal(view.byteLength, 2);
  assert.equal(await readBoundedBody(readerFor(view), 16), 'hi');
  await assert.rejects(() => readBoundedBody(readerFor(null), 16), TypeError);
  await assert.rejects(() => readBoundedBody(readerFor(undefined), 16), TypeError);
  const spoofedView = new Uint8Array(64);
  let getterCalls = 0;
  Object.defineProperty(spoofedView, 'byteLength', {
    get() {
      getterCalls += 1;
      return 1;
    },
  });
  await assert.rejects(() => readBoundedBody(readerFor(spoofedView), 16), /exceeded 16 bytes/);
  assert.equal(getterCalls, 0);
  const spoofedBuf = new ArrayBuffer(64);
  let bufGetterCalls = 0;
  Object.defineProperty(spoofedBuf, 'byteLength', {
    get() {
      bufGetterCalls += 1;
      return 1;
    },
  });
  await assert.rejects(() => readBoundedBody(readerFor(spoofedBuf), 16), /exceeded 16 bytes/);
  assert.equal(bufGetterCalls, 0);
  await assert.rejects(() => readBoundedBody({ body: { cancel() {} } }, 16), /not streamable/);
  assert.equal(await readBoundedBody({}, 16), '');
  await assert.rejects(() => readBoundedJson({}, 16), SyntaxError);

  const payload = Buffer.concat([
    Buffer.from([0xEF, 0xBB, 0xBF]),
    Buffer.from('{"response_code":0,"ok":true}'),
  ]);
  const parsed = await readBoundedJson(new Response(payload), 1024);
  assert.deepEqual(parsed, { response_code: 0, ok: true });
  assert.deepEqual(await new Response(payload).json(), parsed);
});

test('Apple TV client drops credential fragments split across stderr and stdout', async (t) => {
  const fragment = 'frag-9xK2';
  const logs = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = { end() {} };
  child.kill = () => {};
  const client = new AppleTvClient({
    host: 'tv.test',
    airplayCredentials: 'cred',
    log: (_level, message) => logs.push(message),
    spawnImpl: () => child,
  });
  try {
    client.readState();
    child.stderr.write('frag');
    child.stderr.write('-9xK2');
    child.stdout.write(`${JSON.stringify({ ok: false, error: `stdout ${fragment}` })}\n`);
    assert.equal(client.lastError.includes(fragment), false);
    assert.equal(client.lastError, 'Apple TV bridge error');
    child.emit('close', 1);
    const logged = logs.join('\n');
    assert.equal(logged.includes('frag'), false);
    assert.equal(logged.includes('9xK2'), false);
    assert.match(logged, /Apple TV bridge error/);
  } finally {
    client.close();
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'avr-atv-fragment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bridgePath = path.join(dir, 'bridge.mjs');
  await writeFile(bridgePath, `
    console.error('left frag');
    console.error('right -9xK2');
    console.log(JSON.stringify({ ok: false, error: 'stdout ${fragment}' }));
  `);
  await assert.rejects(() => readAppleTvOnce({
    bridgePath,
    pythonBin: process.execPath,
    host: 'tv.test',
    airplayCredentials: 'cred',
    companionCredentials: fragment,
    timeoutMs: 2000,
  }), (error) => {
    assert.equal(error.message.includes(fragment), false);
    assert.equal(error.message.includes('frag'), false);
    assert.equal(error.message.includes('9xK2'), false);
    assert.equal(error.message, 'Apple TV bridge error');
    return true;
  });
});

test('one-shot Apple TV reads stay pending until a stubborn child closes', async () => {
  const kills = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = (signal) => {
    kills.push(signal);
    if (signal === 'SIGKILL') queueMicrotask(() => child.emit('close', null));
  };
  const controller = new AbortController();
  let settled = false;
  const pending = readAppleTvOnce({
    host: 'tv.test',
    bridgePath: 'bridge.py',
    pythonBin: 'python3',
    timeoutMs: 30000,
    stopTimeoutMs: 40,
    signal: controller.signal,
    spawnImpl: () => child,
  }).then(() => { settled = 'resolved'; }, (error) => { settled = error; });
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(settled, false);
  assert.deepEqual(kills, ['SIGTERM']);
  await pending;
  assert.equal(settled.message, 'Apple TV read aborted');
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);

  const stateKills = [];
  let stateSettled = false;
  const statePending = readState(null, {
    oneShot: true,
    readStatus: async () => ({ power: 'on', input: 'hdmi1', mute: false }),
    readSignal: async () => { throw new Error('signal down'); },
    readYamahaNowPlaying: async () => null,
    readSonos: async () => null,
    readVideo: async () => null,
    readAppleTv: (_inputId, ctx) => readAppleTvOnce({
      host: 'tv.test',
      airplayCredentials: 'cred',
      bridgePath: 'bridge.py',
      pythonBin: 'python3',
      timeoutMs: 30000,
      stopTimeoutMs: 40,
      signal: ctx.signal,
      spawnImpl() {
        const stubborn = new EventEmitter();
        stubborn.stdout = new PassThrough();
        stubborn.stderr = new PassThrough();
        stubborn.kill = (signal) => {
          stateKills.push(signal);
          if (signal === 'SIGKILL') queueMicrotask(() => stubborn.emit('close', null));
        };
        return stubborn;
      },
    }),
  }).then(() => { stateSettled = 'resolved'; }, (failure) => { stateSettled = failure; });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(stateSettled, false);
  assert.deepEqual(stateKills, ['SIGTERM']);
  await statePending;
  assert.equal(stateSettled.message, 'signal down');
  assert.deepEqual(stateKills, ['SIGTERM', 'SIGKILL']);
});

test('Apple TV client kills a bridge that reports disconnect and refuses to exit', async () => {
  const kills = [];
  let spawns = 0;
  let current;
  const logs = [];
  const client = new AppleTvClient({
    host: 'tv.test',
    airplayCredentials: 'cred',
    stopTimeoutMs: 40,
    log: (_level, message) => logs.push(message),
    spawnImpl() {
      spawns += 1;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = { end() {} };
      child.kill = (signal) => { kills.push(signal); };
      current = child;
      return child;
    },
  });
  try {
    assert.equal(client.readState(), null);
    current.stdout.write(`${JSON.stringify({ ok: false, code: 'disconnected', error: 'frag-9xK2' })}\n`);
    assert.equal(client.lastError, 'Apple TV disconnected');
    assert.equal(logs.join('\n').includes('frag-9xK2'), false);
    assert.match(logs.join('\n'), /Apple TV disconnected/);
    client.nextConnectAt = 0;
    assert.equal(client.readState(), null);
    assert.equal(spawns, 1);
    assert.deepEqual(kills, ['SIGTERM']);
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
    assert.equal(spawns, 1);
    current.emit('close');
    client.nextConnectAt = 0;
    client.readState();
    assert.equal(spawns, 2);
  } finally {
    client.close();
    current?.emit('close');
  }
});

test('pyatv bridge process exits when close suppresses cancellation', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-atv-exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, 'pyatv');
  mkdirSync(pkg);
  await writeFile(path.join(pkg, 'const.py'), 'class Protocol:\n    AirPlay = "airplay"\n    Companion = "companion"\n');
  await writeFile(path.join(pkg, '__init__.py'), `
import asyncio
import types

async def scan(loop, hosts=None, timeout=5):
    return [types.SimpleNamespace(name="Mock", address="10.0.0.8")]

async def connect(config, loop):
    class Meta:
        app = None
        async def playing(self):
            return types.SimpleNamespace(title="Song", artist="", album="", device_state=None)
    class Atv:
        metadata = Meta()
        def close(self):
            async def cleanup():
                while True:
                    try:
                        await asyncio.sleep(10)
                    except asyncio.CancelledError:
                        pass
            return {asyncio.create_task(cleanup())}
    return Atv()
`);
  const started = Date.now();
  execFileSync('python3', [atvBridgePath, 'read', 'mock', '0.1'], {
    timeout: 5000,
    env: { ...process.env, PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.ok(Date.now() - started < 1000);
});

test('pairAppleTv drains raw stderr and prompts only for known pin events', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-atv-pair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  const secret = 'pyatv-raw-traceback-secret';
  const prompts = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const pending = pairAppleTv({
    host: 'tv.test',
    envPath,
    bridgePath: 'bridge.py',
    pythonBin: 'python3',
    spawnImpl: () => child,
    writePrompt: (text) => prompts.push(text),
  });
  assert.equal(child.stderr.readableFlowing, true);
  child.stderr.write(`Traceback (most recent call last): ${secret}\n`);
  const airplay = JSON.stringify({ event: 'pin_prompt', protocol: 'airplay', prompt: secret });
  const cut = Math.max(1, Math.floor(airplay.length / 2));
  child.stdout.write(airplay.slice(0, cut));
  child.stdout.write(`${airplay.slice(cut)}\n`);
  child.stdout.write(`${JSON.stringify({ event: 'pin_prompt', protocol: 'companion' })}\n`);
  child.stdout.write(`${JSON.stringify({ event: 'pin_prompt', protocol: secret, prompt: 'Enter the leaked value' })}\n`);
  child.stdout.write(`${JSON.stringify({ event: 'notice', protocol: 'airplay', message: secret })}\n`);
  child.stdout.write(`${JSON.stringify({
    ok: true,
    host: 'tv.test',
    name: 'Living Room',
    airplay: 'air-cred',
    companion: 'comp-cred',
  })}\n`);
  child.emit('close', 0);
  const result = await pending;
  assert.deepEqual(prompts, [
    'Enter 4-digit PIN shown on Apple TV for AirPlay: ',
    'Enter 4-digit PIN shown on Apple TV for Companion: ',
  ]);
  assert.equal(prompts.join('').includes(secret), false);
  assert.equal(result.airplay, 'air-cred');
  assert.equal(result.companion, 'comp-cred');
  const envText = await readFile(envPath, 'utf8');
  assert.match(envText, /^APPLE_TV_IP=tv\.test$/m);
  assert.match(envText, /^APPLE_TV_AIRPLAY_CREDENTIALS=air-cred$/m);
  assert.match(envText, /^APPLE_TV_COMPANION_CREDENTIALS=comp-cred$/m);
  assert.equal(envText.includes(secret), false);

  const rejectedPrompts = [];
  const failing = new EventEmitter();
  failing.stdout = new PassThrough();
  failing.stderr = new PassThrough();
  const rejected = pairAppleTv({
    host: 'tv.test',
    envPath,
    bridgePath: 'bridge.py',
    pythonBin: 'python3',
    spawnImpl: () => failing,
    writePrompt: (text) => rejectedPrompts.push(text),
  });
  failing.stderr.write(secret);
  failing.stdout.write(`${JSON.stringify({ event: 'pin_prompt', protocol: 'SECRET_TOKEN_123', prompt: secret })}\n`);
  failing.stdout.write(`${JSON.stringify({ ok: false, code: 'not_a_code', error: secret })}\n`);
  failing.emit('close', 1);
  await assert.rejects(rejected, (error) => {
    assert.equal(error.message, 'Apple TV bridge error');
    assert.equal(error.message.includes(secret), false);
    assert.equal(error.message.includes('SECRET_TOKEN_123'), false);
    return true;
  });
  assert.deepEqual(rejectedPrompts, []);
});

test('Apple Music album playParams cannot supply song audio badges', () => {
  const html = (value) => `<script id="serialized-server-data">${JSON.stringify(value)}</script>`;
  const album = {
    type: 'albums',
    id: '268443092',
    attributes: {
      playParams: { id: '268443097' },
      audioBadges: { lossless: true, hiResLossless: true },
    },
  };
  assert.equal(parseAppleMusicBadges(html(album), '268443097'), null);
  const untyped = {
    id: '268443092',
    attributes: {
      playParams: { id: '268443097' },
      audioBadges: { lossless: true, hiResLossless: true },
    },
  };
  assert.equal(parseAppleMusicBadges(html(untyped), '268443097'), null);
  const untypedAlbumKey = {
    album: {
      id: '268443097',
      attributes: { audioBadges: { lossless: true, hiResLossless: true } },
    },
  };
  assert.equal(parseAppleMusicBadges(html(untypedAlbumKey), '268443097'), null);
  const untypedCollectionKey = {
    collection: {
      attributes: {
        playParams: { id: '268443097' },
        audioBadges: { lossless: true, hiResLossless: true },
      },
    },
  };
  assert.equal(parseAppleMusicBadges(html(untypedCollectionKey), '268443097'), null);
  const pluralAlbums = {
    albums: [{
      attributes: {
        playParams: { id: '268443097' },
        audioBadges: { lossless: true, hiResLossless: true },
      },
    }],
  };
  assert.equal(parseAppleMusicBadges(html(pluralAlbums), '268443097'), null);
  const pluralCollections = {
    collections: [{
      attributes: {
        playParams: { id: '268443097' },
        audioBadges: { lossless: true, hiResLossless: true },
      },
    }],
  };
  assert.equal(parseAppleMusicBadges(html(pluralCollections), '268443097'), null);
  const song = {
    type: 'songs',
    id: '268443097',
    attributes: { audioBadges: { lossless: true, hiResLossless: false } },
  };
  assert.deepEqual(parseAppleMusicBadges(html(song), '268443097'), {
    dolbyAtmos: false,
    lossless: true,
    hiResLossless: false,
  });
});

test('one-shot Apple TV reads ignore shutdown errors while the child is alive', async () => {
  const kills = [];
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = (signal) => {
    kills.push(signal);
    if (signal === 'SIGTERM') {
      queueMicrotask(() => child.emit('error', Object.assign(new Error('kill SECRET_TOKEN_123'), { code: 'ESRCH' })));
    }
  };
  const controller = new AbortController();
  let settled = false;
  const pending = readAppleTvOnce({
    host: 'tv.test',
    bridgePath: 'bridge.py',
    pythonBin: 'python3',
    timeoutMs: 30000,
    stopTimeoutMs: 40,
    signal: controller.signal,
    spawnImpl: () => child,
  }).then(
    () => { settled = 'resolved'; },
    (error) => { settled = error; },
  );
  child.emit('spawn');
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(settled, false);
  assert.deepEqual(kills, ['SIGTERM']);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false);
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
  child.emit('close', null);
  await pending;
  assert.equal(settled.message, 'Apple TV read aborted');
  assert.equal(settled.message.includes('SECRET_TOKEN_123'), false);
});

test('Apple TV bridge start errors use a closed spawn-code allowlist', async () => {
  async function messageFor(code) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    const pending = readAppleTvOnce({
      host: 'tv.test',
      bridgePath: 'bridge.py',
      pythonBin: 'python3',
      timeoutMs: 30000,
      spawnImpl: () => child,
    });
    child.emit('error', Object.assign(new Error(`spawn ${code}`), { code }));
    return pending.then(
      () => { throw new Error('expected rejection'); },
      (error) => error.message,
    );
  }
  assert.equal(await messageFor('ENOENT'), 'Apple TV bridge failed to start (ENOENT)');
  assert.equal(await messageFor('SECRET_TOKEN_123'), 'Apple TV bridge failed to start');
});

test('indented env comments with unmatched quotes stay comments', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-env-comment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  const original = 'FOO=bar\n  # NOTE="unclosed\nLG_CLIENT_KEY=abcdefgh\n';
  await writeFile(envPath, original, { mode: 0o600 });
  assert.equal(await upsertEnvFile(envPath, { KEEP: 'yes' }), true);
  const updated = await readFile(envPath, 'utf8');
  assert.match(updated, /^FOO=bar$/m);
  assert.match(updated, /^  # NOTE="unclosed$/m);
  assert.match(updated, /^LG_CLIENT_KEY=abcdefgh$/m);
  assert.match(updated, /^KEEP=yes$/m);

  await writeFile(envPath, original, { mode: 0o600 });
  const pinned = await pinLgCert({
    host: '192.0.2.51',
    envPath,
    readFingerprint: async () => fingerprint,
    rotate: false,
  });
  assert.equal(pinned.updated, true);
  const pinnedText = await readFile(envPath, 'utf8');
  assert.match(pinnedText, /^FOO=bar$/m);
  assert.match(pinnedText, /^  # NOTE="unclosed$/m);
  assert.match(pinnedText, /^LG_CLIENT_KEY=abcdefgh$/m);
  assert.match(pinnedText, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));

  const remotePath = path.join(dir, 'remote.env');
  await writeFile(remotePath, original, { mode: 0o644 });
  const remote = await runRemoteEnvScript(buildRemoteEnvScript({
    remotePath,
    updates: { LG_TV_CERT_FINGERPRINT: fingerprint },
    rotate: false,
  }));
  assert.equal(remote.code, 0, remote.stderr);
  assert.equal(remote.stdout.trim(), 'remote-env-updated');
  assert.equal(remote.stdout.includes(fingerprint), false);
  const remoteText = await readFile(remotePath, 'utf8');
  assert.match(remoteText, /^FOO=bar$/m);
  assert.match(remoteText, /^  # NOTE="unclosed$/m);
  assert.match(remoteText, /^LG_CLIENT_KEY=abcdefgh$/m);
  assert.match(remoteText, new RegExp(`^LG_TV_CERT_FINGERPRINT=${fingerprint}$`, 'm'));
});

test('pyatv watch exits when close suppresses cancellation', { timeout: 4000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-atv-watch-'));
  const pkg = path.join(dir, 'pyatv');
  mkdirSync(pkg);
  await writeFile(path.join(pkg, 'const.py'), 'class Protocol:\n    AirPlay = "airplay"\n    Companion = "companion"\n');
  await writeFile(path.join(pkg, '__init__.py'), `
import asyncio
import types

class Listener:
    pass

interface = types.SimpleNamespace(PushListener=Listener, DeviceListener=Listener)

async def scan(loop, hosts=None, timeout=5):
    return [types.SimpleNamespace(name="Mock", address="10.0.0.8")]

async def connect(config, loop):
    class Meta:
        app = None
        async def playing(self):
            return types.SimpleNamespace(title="Song", artist="", album="", device_state=None)
    class Updater:
        def __init__(self):
            self.listener = None
        def start(self):
            return None
        def stop(self):
            return None
    class Atv:
        def __init__(self):
            self.metadata = Meta()
            self.push_updater = Updater()
            self.listener = None
        def close(self):
            async def cleanup():
                while True:
                    try:
                        await asyncio.sleep(10)
                    except asyncio.CancelledError:
                        pass
            return {asyncio.create_task(cleanup())}
    return Atv()
`);
  const env = { ...process.env, PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: '1' };
  delete env.APPLE_TV_AIRPLAY_CREDENTIALS;
  delete env.APPLE_TV_COMPANION_CREDENTIALS;
  const child = spawn('python3', [atvBridgePath, 'watch', 'mock', '0.1'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const started = Date.now();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`watch did not start\n${stderr}\n${stdout}`)), 2000);
    const onClose = (code) => {
      clearTimeout(timer);
      reject(new Error(`watch exited early (${code})\n${stderr}\n${stdout}`));
    };
    child.once('close', onClose);
    child.stdout.on('data', () => {
      if (!stdout.includes('"ok"')) return;
      clearTimeout(timer);
      child.removeListener('close', onClose);
      resolve();
    });
  });
  child.stdin.end();
  const exit = once(child, 'close');
  const hung = new Promise((resolve) => setTimeout(resolve, 1000, 'hung'));
  const outcome = await Promise.race([
    exit.then((args) => ({ args })),
    hung,
  ]);
  if (outcome === 'hung') {
    child.kill('SIGKILL');
    assert.fail(`watch still running after 1s\n${stderr}\n${stdout}`);
  }
  const [code] = outcome.args;
  assert.equal(code, 0, `${stderr}\n${stdout}`);
  assert.equal(stderr.includes('Traceback'), false, stderr);
  assert.ok(Date.now() - started < 1000, `watch ran for ${Date.now() - started}ms`);
});

test('pyatv watch exits promptly on CancelledError with a cancellation-resistant closer', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-pyatv-watch-cancel-'));
  const pkg = path.join(dir, 'pyatv');
  mkdirSync(pkg);
  await writeFile(path.join(pkg, 'const.py'), 'class Protocol:\n    AirPlay = "airplay"\n    Companion = "companion"\n');
  await writeFile(path.join(pkg, '__init__.py'), `
import asyncio
import types

interface = types.SimpleNamespace(PushListener=object, DeviceListener=object)

async def scan(loop, hosts=None, timeout=5):
    return [types.SimpleNamespace(name="Mock", address="10.0.0.8")]

async def connect(config, loop):
    class Meta:
        app = None
        async def playing(self):
            raise asyncio.CancelledError()
    class Updater:
        def __init__(self):
            self.listener = None
        def start(self):
            return None
        def stop(self):
            return None
    class Atv:
        def __init__(self):
            self.metadata = Meta()
            self.push_updater = Updater()
            self.listener = None
        def close(self):
            async def cleanup():
                while True:
                    try:
                        await asyncio.sleep(10)
                    except asyncio.CancelledError:
                        pass
            return {asyncio.create_task(cleanup())}
    return Atv()
`);
  const env = { ...process.env, PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: '1' };
  delete env.APPLE_TV_AIRPLAY_CREDENTIALS;
  delete env.APPLE_TV_COMPANION_CREDENTIALS;
  const child = spawn('python3', [atvBridgePath, 'watch', 'mock', '0.1'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const started = Date.now();
  const outcome = await Promise.race([
    once(child, 'close').then((args) => ({ args })),
    new Promise((resolve) => setTimeout(resolve, 1000, 'hung')),
  ]);
  if (outcome === 'hung') {
    child.kill('SIGKILL');
    assert.fail(`watch hung on CancelledError\n${stderr}`);
  }
  const [code] = outcome.args;
  assert.equal(code, 1, stderr);
  assert.ok(Date.now() - started < 1000, `watch ran for ${Date.now() - started}ms`);
});

test('pyatv bridge publishes MRP activeFormat and preferredFormat audio', () => {
  const fixture = String.raw`
import asyncio, json, os, runpy, sys, types
bridge = runpy.run_path(sys.argv[1])

ALAC = 1634492771
QLAC = 1902928227
EC3 = 0x65632D33  # 'ec-3'
AAC = int.from_bytes(b'aac ', 'big')
QAAC = int.from_bytes(b'qaac', 'big')

assert bridge['decode_fourcc'](ALAC) == 'alac'
assert bridge['decode_fourcc'](QLAC) == 'qlac'
assert bridge['decode_fourcc'](EC3) == 'ec-3'
assert bridge['decode_fourcc'](AAC) == 'aac '
assert bridge['codec_from_fourcc'](ALAC) == 'ALAC'
assert bridge['codec_from_fourcc'](QLAC) == 'ALAC'
assert bridge['codec_from_fourcc'](EC3) == 'EC-3'
assert bridge['codec_from_fourcc'](AAC) == 'AAC'
assert bridge['codec_from_fourcc'](QAAC) == 'AAC'
assert bridge['codec_from_fourcc'](int.from_bytes(b'aach', 'big')) == 'AAC'
assert bridge['codec_from_fourcc'](int.from_bytes(b'aacp', 'big')) == 'AAC'
assert bridge['codec_from_fourcc'](int.from_bytes(b'qec3', 'big')) == 'EC-3'
assert bridge['codec_from_fourcc'](int.from_bytes(b'mp4a', 'big')) == ''
assert bridge['decode_fourcc'](True) == ''
assert bridge['decode_fourcc'](False) == ''
assert bridge['decode_fourcc'](0) == ''
assert bridge['decode_fourcc'](1) == ''
assert bridge['decode_fourcc'](1 << 32) == ''
assert bridge['decode_fourcc'](-1) == ''
assert bridge['decode_fourcc']('alac') == ''
assert bridge['decode_fourcc'](0x616C61FF) == ''
assert bridge['codec_from_fourcc'](True) == ''
assert bridge['positive_int'](True) is None
assert bridge['positive_int'](False) is None
assert bridge['positive_int'](0) is None
assert bridge['positive_int'](-3) is None
assert bridge['positive_int'](1.5) is None
assert bridge['positive_int'](24) == 24
assert bridge['submessage'](None, 'activeFormat') is None

def fmt(codec, bitDepth=0, sampleRate=0, bitrate=0):
    return types.SimpleNamespace(codec=codec, bitDepth=bitDepth, sampleRate=sampleRate, bitrate=bitrate)

class MetaMsg:
    def __init__(self, active=None, preferred=None, active_set=True, preferred_set=False):
        self._set = set()
        self.activeFormat = active
        self.preferredFormat = preferred
        if active_set:
            self._set.add('activeFormat')
        if preferred_set:
            self._set.add('preferredFormat')
    def __setattr__(self, name, value):
        super().__setattr__(name, value)
        if name in ('title', 'trackArtistName', 'albumName', 'contentIdentifier', 'iTunesStoreIdentifier'):
            self._set.add(name)
    def HasField(self, field):
        return field in self._set

def atv_for(raw, error=None):
    class Meta:
        def get(self, protocol):
            if error is not None:
                raise error
            if raw is None:
                return None
            return types.SimpleNamespace(psm=types.SimpleNamespace(playing=types.SimpleNamespace(metadata=raw)))
    return types.SimpleNamespace(metadata=Meta())

fake = types.ModuleType('pyatv')
fake.__path__ = []
fake.interface = types.SimpleNamespace(PushListener=object, DeviceListener=object)
const = types.ModuleType('pyatv.const')
class Protocol:
    MRP = 'mrp'
const.Protocol = Protocol
fake.const = const
sys.modules['pyatv'] = fake
sys.modules['pyatv.const'] = const

read = bridge['read_audio_format']
assert read(atv_for(MetaMsg(fmt(ALAC, 24, 192000, 0)))) == {
    'codec': 'ALAC', 'bitDepth': 24, 'sampleRate': 192000,
}
assert read(atv_for(MetaMsg(
    fmt(QLAC, 0, 44100, 0),
    fmt(ALAC, 16, 44100, 0),
    preferred_set=True,
))) == {'codec': 'ALAC', 'bitDepth': 16, 'sampleRate': 44100}
assert read(atv_for(MetaMsg(
    fmt(QLAC, 0, 48000, 0),
    fmt(ALAC, 24, 48000, 0),
    preferred_set=True,
))) == {'codec': 'ALAC', 'bitDepth': 24, 'sampleRate': 48000}
mismatched = read(atv_for(MetaMsg(
    fmt(QLAC, 0, 44100, 0),
    fmt(ALAC, 24, 48000, 0),
    preferred_set=True,
)))
assert mismatched == {'codec': 'ALAC', 'sampleRate': 44100}, mismatched
assert 'bitDepth' not in mismatched
missing_active_rate = read(atv_for(MetaMsg(
    fmt(QLAC, 0, 0, 0),
    fmt(ALAC, 24, 192000, 0),
    preferred_set=True,
)))
assert missing_active_rate == {'codec': 'ALAC'}, missing_active_rate
missing_pref_rate = read(atv_for(MetaMsg(
    fmt(QLAC, 0, 44100, 0),
    fmt(ALAC, 24, 0, 0),
    preferred_set=True,
)))
assert missing_pref_rate == {'codec': 'ALAC', 'sampleRate': 44100}, missing_pref_rate
active_alac_zero = read(atv_for(MetaMsg(
    fmt(ALAC, 0, 44100, 0),
    fmt(ALAC, 24, 44100, 0),
    preferred_set=True,
)))
assert active_alac_zero == {'codec': 'ALAC', 'sampleRate': 44100}, active_alac_zero
negative_qlac = read(atv_for(MetaMsg(
    fmt(QLAC, -1, 44100, 0),
    fmt(ALAC, 24, 44100, 0),
    preferred_set=True,
)))
assert negative_qlac == {'codec': 'ALAC', 'sampleRate': 44100}, negative_qlac
assert 'bitDepth' not in negative_qlac
unset_preferred = read(atv_for(MetaMsg(
    fmt(QLAC, 0, 44100, 0),
    fmt(ALAC, 24, 44100, 0),
    preferred_set=False,
)))
assert unset_preferred == {'codec': 'ALAC', 'sampleRate': 44100}, unset_preferred
assert read(atv_for(MetaMsg(fmt(EC3, 0, 0, 768000)))) == {'codec': 'EC-3', 'bitrate': 768000}
assert read(atv_for(MetaMsg(fmt(1700997939, 0, 0, 768000)))) == {'codec': 'EC-3', 'bitrate': 768000}
assert read(atv_for(MetaMsg(fmt(AAC, 0, 44100, 256000)))) == {
    'codec': 'AAC', 'sampleRate': 44100, 'bitrate': 256000,
}
assert read(atv_for(MetaMsg(fmt(QAAC, 0, 44100, 0)))) == {'codec': 'AAC', 'sampleRate': 44100}
assert read(atv_for(MetaMsg(active_set=False))) is None
assert read(atv_for(None)) is None

class NotSupportedError(Exception):
    pass
assert read(atv_for(MetaMsg(fmt(ALAC, 24, 192000)), error=NotSupportedError('MRP missing'))) is None
assert read(types.SimpleNamespace(metadata=object())) is None
assert read(types.SimpleNamespace()) is None

class BrokenHasField:
    activeFormat = fmt(ALAC, 24, 192000, 0)
    def HasField(self, field):
        raise ValueError(field)
assert read(atv_for(BrokenHasField())) == {'codec': 'ALAC', 'bitDepth': 24, 'sampleRate': 192000}

class TypeErrorHasField:
    def HasField(self, field):
        raise TypeError('secret-format-boom')
assert bridge['read_audio_state'](atv_for(TypeErrorHasField())) == (None, False)

app = types.SimpleNamespace(identifier='com.apple.TVMusic', name='Music')
playing = types.SimpleNamespace(
    title='So What', artist='Miles Davis', album='Kind of Blue',
    device_state=types.SimpleNamespace(name='Playing'),
)
base = bridge['build_snapshot'](app, playing)
assert list(base) == ['ok', 'appId', 'appName', 'state', 'track', 'artist', 'album'], list(base)
assert bridge['build_snapshot'](app, playing, None) == base
assert bridge['build_snapshot'](app, playing, {}) == base
assert bridge['build_snapshot'](app, playing, []) == base
full = bridge['build_snapshot'](app, playing, {'codec': 'ALAC', 'bitDepth': 24, 'sampleRate': 192000})
assert full['audio'] == {'codec': 'ALAC', 'bitDepth': 24, 'sampleRate': 192000}
assert {key: full[key] for key in base} == base

first_raw = MetaMsg(fmt(ALAC, 24, 192000))
first_raw.title = 'So What'
slot = {'raw': first_raw, 'error': None, 'playing': playing}
pipe = {'fd': None}

class Meta:
    app = app
    def get(self, protocol):
        if slot['error'] is not None:
            raise slot['error']
        raw = slot['raw']
        if raw is None:
            return None
        return types.SimpleNamespace(psm=types.SimpleNamespace(playing=types.SimpleNamespace(
            item_identifier=slot.get('item_id'),
            metadata=raw,
        )))
    async def playing(self):
        return slot['playing']

class Updater:
    listener = None
    def start(self):
        slot['raw'].activeFormat = fmt(ALAC, 24, 192000)
        self.listener.playstatus_update(self, slot['playing'])
        stale_a = types.SimpleNamespace(
            title='Track A', artist='Artist', album='Album', hash='item-a',
            device_state=types.SimpleNamespace(name='Playing'),
        )
        slot['item_id'] = 'item-b'
        slot['raw'].title = 'Track B'
        slot['raw'].activeFormat = fmt(ALAC, 24, 48000)
        self.listener.playstatus_update(self, stale_a)
        anon_a = types.SimpleNamespace(
            title='Anon A', artist='Artist', album='Album', hash='item-anon',
            device_state=types.SimpleNamespace(name='Playing'),
        )
        slot['item_id'] = None
        slot['raw'] = MetaMsg(fmt(ALAC, 24, 48000))
        self.listener.playstatus_update(self, anon_a)
        fd = pipe.get('fd')
        if fd is not None:
            pipe['fd'] = None
            os.close(fd)
    def stop(self):
        pass

class Device:
    def __init__(self):
        self.metadata = Meta()
        self.push_updater = Updater()
    def close(self):
        async def cleanup():
            await asyncio.sleep(0)
        return {asyncio.create_task(cleanup())}

device = Device()
outputs = []
async def scan(host, timeout):
    return object()
async def connect(config, loop):
    return device
fake.connect = connect
state = bridge['cmd_read'].__globals__
state.update(scan_host=scan, apply_credentials=lambda config: None, emit=outputs.append)

async def check():
    await bridge['cmd_read']('mock', 1)
    assert outputs[-1]['track'] == 'So What', outputs[-1]
    assert outputs[-1]['audio'] == {'codec': 'ALAC', 'bitDepth': 24, 'sampleRate': 192000}, outputs[-1]

    outputs.clear()
    radio_raw = MetaMsg(active_set=False)
    radio_raw.title = 'Apple Music 1'
    slot['raw'] = radio_raw
    slot['playing'] = types.SimpleNamespace(title='Apple Music 1', artist='', album='', device_state=None)
    await bridge['cmd_read']('mock', 1)
    assert outputs[-1]['ok'] is True and outputs[-1]['track'] == 'Apple Music 1', outputs[-1]
    assert 'audio' not in outputs[-1] and outputs[-1].get('audioChecked') is True, outputs[-1]

    outputs.clear()
    slot['raw'] = TypeErrorHasField()
    slot['playing'] = types.SimpleNamespace(title='Still Plays', artist='A', album='B', device_state=None)
    await bridge['cmd_read']('mock', 1)
    encoded_te = json.dumps(outputs[-1])
    assert outputs[-1]['ok'] is True and outputs[-1]['track'] == 'Still Plays', outputs[-1]
    assert 'audio' not in outputs[-1] and 'audioChecked' not in outputs[-1], outputs[-1]
    assert 'secret-format-boom' not in encoded_te

    outputs.clear()
    slot['error'] = NotSupportedError('secret-mrp-detail')
    slot['raw'] = MetaMsg(fmt(ALAC, 24, 192000))
    slot['playing'] = types.SimpleNamespace(title='Kept', artist='A', album='B', device_state=None)
    await bridge['cmd_read']('mock', 1)
    encoded = json.dumps(outputs[-1])
    assert outputs[-1]['track'] == 'Kept' and 'audio' not in outputs[-1] and 'audioChecked' not in outputs[-1], outputs[-1]
    assert 'secret-mrp-detail' not in encoded

    # Queued push for Track A (16/48) firing after MRP already moved to Track B (24/48) must not pair Track B's depth onto Track A.
    slot['error'] = None
    track_b_raw = MetaMsg(fmt(ALAC, 24, 48000))
    track_b_raw.title = 'Track B'
    track_b_raw.trackArtistName = 'Artist'
    track_b_raw.albumName = 'Album'
    track_a_playing = types.SimpleNamespace(
        title='Track A', artist='Artist', album='Album', hash='item-a',
        device_state=types.SimpleNamespace(name='Playing'),
    )
    track_b_mrp = types.SimpleNamespace(
        psm=types.SimpleNamespace(playing=types.SimpleNamespace(item_identifier='item-b', metadata=track_b_raw)),
    )
    stale_atv = types.SimpleNamespace(metadata=types.SimpleNamespace(get=lambda p: track_b_mrp))
    assert bridge['read_audio_state'](stale_atv, track_a_playing) == (None, False)
    track_b_playing = types.SimpleNamespace(
        title='Track B', artist='Artist', album='Album', hash='item-b',
        device_state=types.SimpleNamespace(name='Playing'),
    )
    assert bridge['read_audio_state'](stale_atv, track_b_playing) == (
        {'codec': 'ALAC', 'bitDepth': 24, 'sampleRate': 48000}, True,
    )
    anon_mrp = types.SimpleNamespace(
        psm=types.SimpleNamespace(playing=types.SimpleNamespace(metadata=MetaMsg(fmt(ALAC, 24, 48000)))),
    )
    anon_atv = types.SimpleNamespace(metadata=types.SimpleNamespace(get=lambda p: anon_mrp))
    assert bridge['read_audio_state'](anon_atv, track_a_playing) == (None, False)

    saved = sys.modules['pyatv.const']
    sys.modules['pyatv.const'] = None
    try:
        assert read(device) is None
    finally:
        sys.modules['pyatv.const'] = saved
    slot['error'] = None

    outputs.clear()
    watch_raw = MetaMsg(fmt(ALAC, 16, 44100))
    watch_raw.title = 'So What'
    slot['raw'] = watch_raw
    slot['playing'] = types.SimpleNamespace(
        title='So What', artist='Miles Davis', album='Kind of Blue',
        device_state=types.SimpleNamespace(name='Playing'),
    )
    reader, writer_fd = os.pipe()
    pipe['fd'] = writer_fd
    sys.stdin = os.fdopen(reader)
    original_sleep = asyncio.sleep
    async def fast_sleep(delay, *args, **kwargs):
        if delay >= 4:
            fd = pipe.get('fd')
            if fd is not None:
                pipe['fd'] = None
                os.close(fd)
            await original_sleep(0)
            return
        await original_sleep(delay, *args, **kwargs)
    asyncio.sleep = fast_sleep
    try:
        await bridge['cmd_watch']('mock', 1)
    finally:
        sys.stdin.close()
        fd = pipe.get('fd')
        if fd is not None:
            os.close(fd)
    ok = [item for item in outputs if item.get('ok')]
    so_what = [item for item in ok if item.get('track') == 'So What']
    assert len(so_what) >= 2, ok
    assert so_what[0]['audio'] == {'codec': 'ALAC', 'bitDepth': 16, 'sampleRate': 44100}, so_what[0]
    assert so_what[1]['audio'] == {'codec': 'ALAC', 'bitDepth': 24, 'sampleRate': 192000}, so_what[1]
    stale_out = [item for item in ok if item.get('track') == 'Track A']
    assert len(stale_out) == 1, ok
    assert 'audio' not in stale_out[0] and 'audioChecked' not in stale_out[0], stale_out[0]
    anon_out = [item for item in ok if item.get('track') == 'Anon A']
    assert len(anon_out) == 1, ok
    assert 'audio' not in anon_out[0] and 'audioChecked' not in anon_out[0], anon_out[0]
    encoded_ok = [json.dumps(item, sort_keys=True) for item in ok]
    assert len(encoded_ok) == len(set(encoded_ok)), ok
    assert sum((item.get('audio') or {}).get('bitDepth') == 16 for item in so_what) == 1

asyncio.run(check())
`;
  execFileSync('python3', ['-c', fixture, atvBridgePath], {
    timeout: 8000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
});

test('atv-bridge refreshes MRP playback queue in watch mode to clear stale paused items', () => {
  const fixture = `
import asyncio, os, runpy, sys, types

bridge_path = sys.argv[1]
SET_STATE_MESSAGE = 4
PLAYBACK_QUEUE_REQUEST_MESSAGE = 32

class Proto:
    def __init__(self, **fields):
        self._fields = set()
        for key, value in fields.items():
            setattr(self, key, value)
            if value is not None:
                self._fields.add(key)

    def HasField(self, name):
        return name in self._fields

class InvalidStateError(Exception):
    pass

def make_path(bundle, player_id):
    return Proto(
        client=Proto(bundleIdentifier=bundle) if bundle is not None else None,
        player=Proto(identifier=player_id) if player_id is not None else None,
    )

def make_queue_resp(bundle, player_id, items, location=0, error_code=0, use_resolved=True):
    path = make_path(bundle, player_id)
    queue = Proto(
        contentItems=list(items),
        location=location,
        resolvedPlayerPath=path if use_resolved else None,
    )
    inner = Proto(
        playbackQueue=queue,
        playerPath=path,
    )
    return Proto(type=SET_STATE_MESSAGE, errorCode=error_code, _inner=inner)

def make_req_msg():
    return Proto(type=PLAYBACK_QUEUE_REQUEST_MESSAGE, _inner=Proto())

pyatv = types.ModuleType('pyatv')
pyatv.const = types.ModuleType('pyatv.const')
pyatv.const.Protocol = types.SimpleNamespace(MRP='mrp', AirPlay='airplay', Companion='companion')
pyatv.protocols = types.ModuleType('pyatv.protocols')
pyatv.protocols.mrp = types.ModuleType('pyatv.protocols.mrp')
pyatv.protocols.mrp.messages = types.SimpleNamespace(create=lambda msg_type: make_req_msg())
pyatv.protocols.mrp.protobuf = types.SimpleNamespace(
    SET_STATE_MESSAGE=SET_STATE_MESSAGE,
    PLAYBACK_QUEUE_REQUEST_MESSAGE=PLAYBACK_QUEUE_REQUEST_MESSAGE,
    extract_inner=lambda msg: getattr(msg, '_inner', None),
)
pyatv.interface = types.SimpleNamespace(PushListener=object, DeviceListener=object)

sys.modules['pyatv'] = pyatv
sys.modules['pyatv.const'] = pyatv.const
sys.modules['pyatv.protocols'] = pyatv.protocols
sys.modules['pyatv.protocols.mrp'] = pyatv.protocols.mrp
sys.modules['pyatv.protocols.mrp.messages'] = pyatv.protocols.mrp.messages
sys.modules['pyatv.protocols.mrp.protobuf'] = pyatv.protocols.mrp.protobuf

bridge = runpy.run_path(bridge_path)

async def check():
    sent = []
    next_resp = {'value': None, 'error': None, 'on_send': None}

    async def send_and_receive(msg, timeout=5.0):
        sent.append((msg._inner, timeout))
        if next_resp['on_send']:
            fn = next_resp['on_send']
            next_resp['on_send'] = None
            fn()
        if next_resp['error'] is not None:
            err = next_resp['error']
            next_resp['error'] = None
            raise err
        return next_resp['value']

    yt_item = types.SimpleNamespace(metadata=types.SimpleNamespace(title='Old YouTube Vid', trackArtistName='Channel'))
    player = types.SimpleNamespace(identifier='MediaRemote-DefaultPlayer', items=[yt_item], location=0)
    client = types.SimpleNamespace(bundle_identifier='com.google.ios.youtube')
    psm = types.SimpleNamespace(
        protocol=types.SimpleNamespace(send_and_receive=send_and_receive),
        client=client,
        playing=player,
    )
    mrp = types.SimpleNamespace(psm=psm)
    atv = types.SimpleNamespace(metadata=types.SimpleNamespace(get=lambda p: mrp))

    # 1. Mismatched bundle (e.g. app switched mid-RPC) must not clobber the active player.
    next_resp['value'] = make_queue_resp('com.google.ios.youtube', 'MediaRemote-DefaultPlayer', [])
    def switch_to_music():
        psm.client = types.SimpleNamespace(bundle_identifier='com.apple.TVMusic')
    next_resp['on_send'] = switch_to_music
    assert await bridge['refresh_mrp_queue'](atv, 5) is False
    assert player.items == [yt_item]
    assert sent[-1][0].location == 0 and sent[-1][0].length == 1 and sent[-1][0].includeMetadata is True

    # 2. Error response or out-of-range location is ignored.
    psm.client = client
    next_resp['value'] = make_queue_resp('com.google.ios.youtube', 'MediaRemote-DefaultPlayer', [], error_code=1)
    assert await bridge['refresh_mrp_queue'](atv, 5) is False
    assert player.items == [yt_item]

    next_resp['value'] = make_queue_resp('com.google.ios.youtube', 'MediaRemote-DefaultPlayer', [yt_item], location=3)
    assert await bridge['refresh_mrp_queue'](atv, 5) is False
    assert player.items == [yt_item]

    # 3. Empty playbackQueue for the active player clears stale items.
    next_resp['value'] = make_queue_resp('com.google.ios.youtube', 'MediaRemote-DefaultPlayer', [])
    assert await bridge['refresh_mrp_queue'](atv, 5) is True
    assert player.items == [] and player.location == 0

    # 4. Once items are empty, refresh_mrp_queue is a no-op (no RPC sent).
    count_before = len(sent)
    assert await bridge['refresh_mrp_queue'](atv, 5) is False
    assert len(sent) == count_before

    # 5. Transport / InvalidStateError propagates so watch_device reconnects.
    player.items = [yt_item]
    next_resp['error'] = InvalidStateError('NOT_CONNECTED')
    try:
        await bridge['refresh_mrp_queue'](atv, 5)
        raise AssertionError('expected InvalidStateError')
    except InvalidStateError:
        pass

    next_resp['error'] = TimeoutError('timed out')
    try:
        await bridge['refresh_mrp_queue'](atv, 5)
        raise AssertionError('expected TimeoutError')
    except TimeoutError:
        pass

    # 6. End-to-end watch_device loop emits idle once the stale YouTube queue clears.
    outputs = []
    bridge['watch_device'].__globals__['emit'] = lambda payload: outputs.append(payload)

    class FakePushUpdater:
        listener = None
        def start(self): pass
        def stop(self): pass

    class FakeMetadata:
        app = types.SimpleNamespace(identifier='com.google.ios.youtube', name='YouTube')
        def get(self, proto):
            return mrp
        async def playing(self):
            if player.items:
                meta = player.items[player.location].metadata
                return types.SimpleNamespace(
                    device_state=types.SimpleNamespace(name='Paused'),
                    title=meta.title,
                    artist=meta.trackArtistName,
                    album='',
                )
            return types.SimpleNamespace(
                device_state=types.SimpleNamespace(name='Idle'),
                title='',
                artist='',
                album='',
            )

    fake_atv = types.SimpleNamespace(
        metadata=FakeMetadata(),
        push_updater=FakePushUpdater(),
        listener=None,
        close=lambda: [],
    )
    async def fake_scan(loop, hosts=None, timeout=5):
        return [types.SimpleNamespace(set_credentials=lambda *a: None)]
    async def fake_connect(cfg, loop):
        return fake_atv
    pyatv.scan = fake_scan
    pyatv.connect = fake_connect

    player.items = [yt_item]
    next_resp['value'] = make_queue_resp('com.google.ios.youtube', 'MediaRemote-DefaultPlayer', [])
    stop_event = asyncio.Event()
    sleeps = {'n': 0}
    orig_sleep = asyncio.sleep
    async def fast_sleep(delay, *args, **kwargs):
        sleeps['n'] += 1
        if sleeps['n'] >= 2:
            stop_event.set()
            await orig_sleep(0)
            return
        await orig_sleep(0)
    asyncio.sleep = fast_sleep
    try:
        task = asyncio.create_task(bridge['watch_device']('mock', 5, stop_event))
        stopped = asyncio.create_task(stop_event.wait())
        await asyncio.wait((task, stopped), return_when=asyncio.FIRST_COMPLETED)
        if task.done():
            await task
        stopped.cancel()
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
    finally:
        asyncio.sleep = orig_sleep

    assert len(outputs) == 2, outputs
    assert outputs[0]['state'] == 'paused' and outputs[0]['track'] == 'Old YouTube Vid', outputs[0]
    assert outputs[1]['state'] == 'idle' and outputs[1]['track'] == '', outputs[1]

asyncio.run(check())
`;
  execFileSync('python3', ['-c', fixture, atvBridgePath], {
    timeout: 8000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
});

test('parseAppleTvLine keeps valid MRP audio and drops malformed codecs', () => {
  const base = {
    ok: true,
    appId: 'com.apple.TVMusic',
    state: 'playing',
    track: 'So What',
    artist: 'Miles Davis',
    album: 'Kind of Blue',
  };
  const parse = (audio) => parseAppleTvLine(JSON.stringify({
    ...base,
    ...(audio === undefined ? {} : { audio }),
  }));
  assert.deepEqual(parse(undefined), {
    ok: true,
    appId: 'com.apple.TVMusic',
    appName: null,
    state: 'playing',
    track: 'So What',
    artist: 'Miles Davis',
    album: 'Kind of Blue',
  });
  assert.deepEqual(parse({ codec: 'ALAC', bitDepth: 24, sampleRate: 192000, bitrate: 0 }).audio, {
    codec: 'ALAC',
    bitDepth: 24,
    sampleRate: 192000,
  });
  assert.deepEqual(parse({ codec: 'ALAC', bitDepth: 16, sampleRate: 44100 }).audio, {
    codec: 'ALAC',
    bitDepth: 16,
    sampleRate: 44100,
  });
  assert.deepEqual(parse({ codec: 'AAC', sampleRate: 44100 }).audio, {
    codec: 'AAC',
    sampleRate: 44100,
  });
  assert.deepEqual(parse({
    codec: 'EC-3', bitDepth: 0, sampleRate: 0, bitrate: 768000, spatialized: true,
  }).audio, {
    codec: 'EC-3',
    bitrate: 768000,
  });
  assert.deepEqual(parse({
    codec: 'ALAC', bitDepth: 65, sampleRate: 999, bitrate: 999, extra: true,
  }).audio, { codec: 'ALAC' });
  assert.deepEqual(parse({
    codec: 'ALAC',
    bitDepth: true,
    sampleRate: 44100.5,
    bitrate: '768000',
  }).audio, { codec: 'ALAC' });
  assert.deepEqual(parse({ codec: 'ALAC', bitDepth: 1, sampleRate: 1000, bitrate: 1000 }).audio, {
    codec: 'ALAC', bitDepth: 1, sampleRate: 1000, bitrate: 1000,
  });
  assert.deepEqual(parse({ codec: 'ALAC', bitDepth: 64, sampleRate: 1000000, bitrate: 100000000 }).audio, {
    codec: 'ALAC', bitDepth: 64, sampleRate: 1000000, bitrate: 100000000,
  });
  assert.equal(Object.hasOwn(parse({ codec: 'ALAC', bitDepth: 0, sampleRate: 1000001, bitrate: 100000001 }), 'audio'), true);
  assert.deepEqual(parse({ codec: 'ALAC', bitDepth: 0, sampleRate: 1000001, bitrate: 100000001 }).audio, { codec: 'ALAC' });
  for (const audio of [{ codec: 'FLAC', bitDepth: 24, sampleRate: 96000 }, { codec: 'alac' }, ['ALAC'], null, 'ALAC']) {
    const parsed = parse(audio);
    assert.equal(parsed.track, 'So What');
    assert.equal(Object.hasOwn(parsed, 'audio'), false);
  }
  const checkedOnly = parseAppleTvLine(JSON.stringify({ ...base, audioChecked: true }));
  assert.equal(checkedOnly.audioChecked, true);
  assert.equal(Object.hasOwn(checkedOnly, 'audio'), false);
  const withAudioAndChecked = parseAppleTvLine(JSON.stringify({
    ...base,
    audio: { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 },
    audioChecked: true,
  }));
  assert.equal(Object.hasOwn(withAudioAndChecked, 'audioChecked'), false);
  assert.deepEqual(withAudioAndChecked.audio, { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 });
});

test('MRP audio names Apple Music ALAC depth and skips catalog lookup', async () => {
  const pcm = (sampleRate, bitDepth = null) => ({ codec: 'PCM', family: 'pcm', sampleRate, bitDepth });
  assert.deepEqual(
    appleMusicAudioOverride(null, pcm('192 KHZ'), { codec: 'ALAC', bitDepth: 24, sampleRate: 192000 }),
    { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT' },
  );
  assert.deepEqual(
    appleMusicAudioOverride(null, pcm('44.1 KHZ'), { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 }),
    { codec: 'ALAC', family: 'pcm', bitDepth: '16 BIT' },
  );
  assert.deepEqual(
    appleMusicAudioOverride(null, pcm('48 KHZ'), { codec: 'ALAC', bitDepth: 24, sampleRate: 48000 }),
    { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT' },
  );
  const mismatched = appleMusicAudioOverride(
    { lossless: true, hiResLossless: true },
    pcm('192 KHZ'),
    { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 },
  );
  assert.notEqual(mismatched.bitDepth, '16 BIT');
  assert.deepEqual(mismatched, { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT' });
  assert.deepEqual(
    appleMusicAudioOverride(null, pcm('48 KHZ'), { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 }),
    { codec: 'ALAC', family: 'pcm' },
  );
  assert.deepEqual(
    appleMusicAudioOverride(
      { lossless: true, hiResLossless: true },
      pcm('192 KHZ'),
      { codec: 'AAC', sampleRate: 44100 },
    ),
    {},
  );
  assert.deepEqual(
    appleMusicAudioOverride(
      { lossless: true, hiResLossless: true },
      pcm('44.1 KHZ'),
      { codec: 'AAC', sampleRate: 44100 },
    ),
    {},
  );
  assert.deepEqual(
    appleMusicAudioOverride(
      null,
      { codec: 'DOLBY ATMOS', family: 'atmos', sampleRate: '48 KHZ', bitDepth: null },
      { codec: 'ALAC', bitDepth: 24, sampleRate: 48000 },
    ),
    {},
  );
  assert.deepEqual(
    appleMusicAudioOverride(null, { codec: 'DTS:X', family: 'orange', sampleRate: '48 KHZ' }, { codec: 'ALAC', bitDepth: 24, sampleRate: 48000 }),
    {},
  );
  assert.deepEqual(
    appleMusicAudioOverride(null, pcm('192 KHZ')),
    { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT' },
  );
  assert.deepEqual(
    appleMusicAudioOverride(null, pcm('192 KHZ'), { codec: 'EC-3', bitrate: 768000 }),
    {},
  );
  assert.deepEqual(
    appleMusicAudioOverride(null, pcm('48 KHZ'), { codec: 'EC-3', bitrate: 768000 }),
    {},
  );

  const lookedUp = [];
  const appleMusicLookup = {
    async lookup(playing) {
      lookedUp.push(playing.track);
      return { dolbyAtmos: false, lossless: true, hiResLossless: true };
    },
  };
  const read = (signal, atv, video = 'HDR') => readState(null, {
    appleMusicLookup,
    readStatus: async () => ({ power: 'on', input: 'hdmi1', input_text: 'HDMI1', mute: false }),
    readSignal: async () => ({ audio: signal }),
    readYamahaNowPlaying: async () => null,
    readSonos: async () => null,
    readVideo: async () => ({ dynamicRange: video }),
    readAppleTv: async () => atv,
  });
  const music = (track, artist, audio, extra = {}) => ({
    ok: true,
    appId: 'com.apple.TVMusic',
    state: 'playing',
    track,
    artist,
    album: '',
    ...(audio ? { audio } : {}),
    ...extra,
  });
  const cd = await read(
    { format: 'PCM', fs: '44.1 kHz' },
    music('Right Place', 'Radiohead', { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 }),
  );
  const lossless = await read(
    { format: 'PCM', fs: '48 kHz' },
    music('Time', 'Khruangbin', { codec: 'ALAC', bitDepth: 24, sampleRate: 48000 }),
  );
  assert.equal(cd.codec, 'ALAC');
  assert.equal(cd.family, 'pcm');
  assert.equal(cd.bitDepth, '16 BIT');
  assert.equal(cd.sampleRate, '44.1 KHZ');
  assert.equal(cd.appleMusicPlaying, true);
  assert.equal(lossless.codec, 'ALAC');
  assert.equal(lossless.bitDepth, '24 BIT');
  assert.equal(lossless.sampleRate, '48 KHZ');
  assert.equal(lossless.family, 'pcm');

  const aac = await read(
    { format: 'PCM', fs: '44.1 kHz' },
    music('Radio', 'Apple Music', { codec: 'AAC', sampleRate: 44100 }),
  );
  assert.equal(aac.codec, 'PCM');
  assert.equal(aac.bitDepth, null);
  const atmos = await read(
    { format: 'Dolby Atmos', fs: '48 kHz' },
    music('On', 'Anderson', { codec: 'EC-3', bitrate: 768000 }),
  );
  assert.equal(atmos.codec, 'DOLBY ATMOS');
  assert.equal(atmos.family, 'atmos');
  assert.deepEqual(lookedUp, []);

  // Live radio with MRP checked and no activeFormat stays PCM even when the song exists as Hi-Res in the catalog
  // or when Yamaha reports a >48 kHz wire sample rate.
  const radio = await read(
    { format: 'PCM', fs: '44.1 kHz' },
    music('Get Me Down', 'Nia Archives', null, { audioChecked: true }),
  );
  assert.deepEqual(lookedUp, []);
  assert.equal(radio.codec, 'PCM');
  assert.equal(radio.bitDepth, null);
  assert.equal(radio.sampleRate, '44.1 KHZ');

  const radio96 = await read(
    { format: 'PCM', fs: '96 kHz' },
    music('Get Me Down', 'Nia Archives', null, { audioChecked: true }),
  );
  assert.deepEqual(lookedUp, []);
  assert.equal(radio96.codec, 'PCM');
  assert.equal(radio96.bitDepth, null);
  assert.equal(radio96.sampleRate, '96 KHZ');

  // When MRP audio inspection was unavailable (no audio and no audioChecked), catalog fallback still runs.
  const fallback = await read(
    { format: 'PCM', fs: '44.1 kHz' },
    music('So What', 'Miles Davis'),
  );
  assert.deepEqual(lookedUp, ['So What']);
  assert.equal(fallback.codec, 'ALAC');
  assert.equal(fallback.bitDepth, '24 BIT');

  async function assertAlacLayout(state, cases) {
    const layout = { ...state, input: 'APPLE TV' };
    const pixels = (frame) => sharp(frame).removeAlpha().raw().toBuffer();
    for (const [video, label] of cases) {
      const actualWebp = await renderFrame({ ...layout, video });
      const actual = await pixels(actualWebp);
      const expected = await pixels(await renderFrame({ ...layout, video, bitDepth: null }));
      const labelOnly = await pixels(await renderFrame({ ...layout, video, codec: label, bitDepth: null }));
      const audioX = 9 + video.length * 4;
      const rateX = audioX + 18;
      for (let y = 16; y < 21; y++) {
        const row = y * 64;
        labelOnly.copy(expected, (row + rateX) * 3, (row + audioX) * 3, (row + audioX + 62 - rateX) * 3);
      }
      assert.deepEqual(actual, expected, `${label} next to ${video}`);
      assert.equal(await hasColorInRows(actualWebp, [104, 224, 152], 16, 21), true, label);
    }
  }
  await assertAlacLayout(cd, [['HDR', '16/44'], ['DV', '16/44.1']]);
  await assertAlacLayout(lossless, [['HDR', '24/48']]);
});

function escapeXmlText(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function zoneGroupResponse(inner) {
  return `<s:Envelope><ZoneGroupState>${escapeXmlText(inner)}</ZoneGroupState></s:Envelope>`;
}

test('Sonos coordinator follows a stereo pair and Sub, and rejects unsafe locations', async () => {
  const group = zoneGroupResponse(`
    <ZoneGroups>
      <ZoneGroup Coordinator="RINCON_LEFT" ID="RINCON_LEFT:1">
        <ZoneGroupMember UUID="RINCON_LEFT" Location="http://[fd00::20]:1400/xml/device_description.xml" ZoneName="Bedroom">
          <Satellite UUID="RINCON_RIGHT" Location="http://[fd00::21]:1400/xml/device_description.xml" ZoneName="Right"/>
          <Satellite UUID="RINCON_SUB" Location="http://[fd00::22]:1400/xml/device_description.xml" ZoneName="Sub"/>
        </ZoneGroupMember>
      </ZoneGroup>
    </ZoneGroups>`);
  const seen = [];
  const resolved = await resolveSonosCoordinator({
    host: 'fd00::22',
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), action: init.headers.SOAPACTION, redirect: init.redirect });
      return new Response(group);
    },
  });
  assert.deepEqual(resolved, { host: 'fd00::20', port: 1400, zoneName: 'Bedroom' });
  assert.equal(seen[0].url, 'http://[fd00::22]:1400/ZoneGroupTopology/Control');
  assert.equal(seen[0].action, '"urn:schemas-upnp-org:service:ZoneGroupTopology:1#GetZoneGroupState"');
  assert.equal(seen[0].redirect, 'error');

  const follower = zoneGroupResponse(`
    <ZoneGroups>
      <ZoneGroup Coordinator="RINCON_A" ID="A">
        <ZoneGroupMember UUID="RINCON_A" Location="http://10.0.0.5:1400/xml/device_description.xml" ZoneName="Living Room"/>
        <ZoneGroupMember UUID="RINCON_B" Location="http://10.0.0.6:1400/xml/device_description.xml" ZoneName="Kitchen"/>
      </ZoneGroup>
    </ZoneGroups>`);
  assert.deepEqual(await resolveSonosCoordinator({
    host: '10.0.0.6',
    fetchImpl: async () => new Response(follower),
  }), { host: '10.0.0.5', port: 1400, zoneName: 'Living Room' });

  async function rejected(location) {
    const xml = zoneGroupResponse(`
      <ZoneGroup Coordinator="RINCON_A" ID="A">
        <ZoneGroupMember UUID="RINCON_A" Location="${location}" ZoneName="Living"/>
        <Satellite UUID="RINCON_B" Location="http://10.0.0.6:1400/xml/device_description.xml" ZoneName="Sub"/>
      </ZoneGroup>`);
    return resolveSonosCoordinator({
      host: '10.0.0.6',
      fetchImpl: async () => new Response(xml),
    });
  }
  const fallback = { host: '10.0.0.6', port: 1400, zoneName: null };
  assert.deepEqual(await rejected('https://10.0.0.5:1400/xml/device_description.xml'), fallback);
  assert.deepEqual(await rejected('http://user:pass@10.0.0.5:1400/xml/device_description.xml'), fallback);
  assert.deepEqual(await rejected('http://10.0.0.5:80/xml/device_description.xml'), fallback);
  assert.deepEqual(await resolveSonosCoordinator({
    host: '10.0.0.6',
    port: 1400,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
  }), fallback);

  const played = [];
  const playing = await readSonosNowPlaying({
    host: '10.0.0.6',
    followCoordinator: true,
    fetchImpl: async (url, init) => {
      played.push(String(url));
      if (String(url).includes('ZoneGroupTopology')) return new Response(follower);
      if (String(init.body).includes('GetTransportInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      return new Response('<TrackURI>x-rincon-stream:RINCON_A</TrackURI>');
    },
  });
  assert.equal(playing.coordinatorHost, '10.0.0.5');
  assert.equal(playing.service, 'LINE-IN');
  assert.equal(played[1], 'http://10.0.0.5:1400/MediaRenderer/AVTransport/Control');
});

test('Sonos service detection, audio inference, radio titles, and transport gating', async () => {
  const detect = (trackUri, mediaUri = '') => detectSonosService({ trackUri, mediaUri });
  assert.deepEqual(detect('x-sonos-vli:RINCON_1:2,spotify'), { service: 'SPOTIFY', viaConnect: true });
  assert.deepEqual(detect('x-sonos-spotify:spotify%3atrack%3a1'), { service: 'SPOTIFY', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:track.mp4?sid=204&flags=0'), { service: 'APPLE MUSIC', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:a.mp3?sid=9&sn=1'), { service: 'SPOTIFY', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:a.mp3?sid=12'), { service: 'SPOTIFY', viaConnect: false });
  assert.deepEqual(detect('x-sonos-airplay:1'), { service: 'AIRPLAY', viaConnect: false });
  assert.deepEqual(detect('x-rincon-airplay:RINCON'), { service: 'AIRPLAY', viaConnect: false });
  assert.deepEqual(detect('x-sonos-vli:RINCON:1,airplay'), { service: 'AIRPLAY', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:a?sid=174'), { service: 'TIDAL', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:a?sid=31'), { service: 'QOBUZ', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:a?sid=201'), { service: 'AMAZON MUSIC', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:ALkSOiF8.unknown?sid=284&flags=0&sn=2'), { service: 'YOUTUBE MUSIC', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:a?sid=303'), { service: 'SONOS RADIO', viaConnect: false });
  assert.deepEqual(detect('x-rincon-mp3radio:http://radio'), { service: 'RADIO', viaConnect: false });
  assert.deepEqual(detect('x-sonosapi-stream:1'), { service: 'RADIO', viaConnect: false });
  assert.deepEqual(detect('x-sonosapi-radio:1'), { service: 'RADIO', viaConnect: false });
  assert.deepEqual(detect('hls-radio:http://radio'), { service: 'RADIO', viaConnect: false });
  assert.deepEqual(detect('x-sonos-http:a?sid=254'), { service: 'RADIO', viaConnect: false });
  assert.deepEqual(detect('x-rincon-stream:RINCON_1'), { service: 'LINE-IN', viaConnect: false });
  assert.deepEqual(detect('x-sonos-htastream:RINCON_1'), { service: 'TV', viaConnect: false });
  assert.deepEqual(detect('x-rincon-queue:RINCON_1#0'), { service: 'SONOS', viaConnect: false });

  const meta = (stream, protocol = 'http-get:*:audio/flac:*') =>
    `<item><r:streamInfo>${stream}</r:streamInfo><res protocolInfo="${protocol}"></res></item>`;
  assert.deepEqual(inferSonosAudio({
    meta: meta('bd:24,sr:48000,c:2,l:1', 'http-get:*:audio/alac:*'),
    trackUri: 'x-sonos-http:song.m4a?sid=204',
    service: 'APPLE MUSIC',
  }), { codec: 'ALAC', family: 'pcm', bitDepth: '24 BIT', sampleRate: '48 KHZ' });
  assert.deepEqual(inferSonosAudio({
    meta: meta('bd:24,sr:44100,c:2,l:1'),
    trackUri: 'x-sonos-http:song.flac?sid=174',
    service: 'TIDAL',
  }), { codec: 'FLAC', family: 'orange', bitDepth: '24 BIT', sampleRate: '44.1 KHZ' });
  assert.deepEqual(inferSonosAudio({
    meta: '',
    trackUri: 'x-sonos-vli:RINCON:1,spotify',
    service: 'SPOTIFY',
    viaConnect: true,
  }), { codec: 'CONNECT', family: 'other', bitDepth: null, sampleRate: null });
  assert.deepEqual(inferSonosAudio({
    meta: '',
    trackUri: 'x-sonos-airplay:1',
    service: 'AIRPLAY',
  }), { codec: null, family: 'other', bitDepth: null, sampleRate: null });
  assert.deepEqual(inferSonosAudio({
    meta: meta('', 'http-get:*:audio/aac:*'),
    trackUri: 'song.mp4',
    service: 'SONOS',
  }).codec, 'AAC');
  assert.equal(inferSonosAudio({ meta: meta('', 'http-get:*:audio/mpeg:*'), trackUri: 'a.mp3', service: 'SONOS' }).codec, 'MP3');
  assert.equal(inferSonosAudio({ meta: meta('', 'http-get:*:audio/ogg:*'), trackUri: 'a.ogg', service: 'SONOS' }).codec, 'OGG');

  const radio = `<TrackMetaData>${escapeXmlText('<DIDL-Lite><item><dc:title>x-sonosapi-stream:s1</dc:title><r:streamContent>Miles Davis - So What</r:streamContent></item></DIDL-Lite>')}</TrackMetaData><TrackURI>x-sonosapi-stream:s1?sid=254</TrackURI>`;
  assert.deepEqual(parseSonosPosition(radio), {
    track: 'So What',
    artist: 'Miles Davis',
    album: '',
    bitDepth: null,
    sampleRate: null,
    service: 'RADIO',
    viaConnect: false,
    codec: null,
    family: 'other',
  });

  const urls = [];
  const playing = await readSonosNowPlaying({
    host: '::1',
    followCoordinator: false,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      assert.equal(init.redirect, 'error');
      if (String(init.body).includes('GetTransportInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      return new Response(radio);
    },
  });
  assert.equal(playing.service, 'RADIO');
  assert.equal(playing.playbackState, 'playing');
  assert.equal(playing.track, 'So What');
  assert.deepEqual(urls, [
    'http://[::1]:1400/MediaRenderer/AVTransport/Control',
    'http://[::1]:1400/MediaRenderer/AVTransport/Control',
  ]);
  await assert.rejects(() => readSonosNowPlaying({
    host: '10.0.0.1',
    fetchImpl: async () => new Response('<CurrentTransportState></CurrentTransportState>'),
  }), /invalid or missing CurrentTransportState/);
});

test('resolver only accepts titles with an explicit active playback state', async () => {
  const receiver = { source: 'yamaha', active: true, nowPlaying: { track: 'Receiver title' } };
  const tv = { source: 'appletv', active: true, nowPlaying: { track: 'TV title' } };
  for (const playbackState of [undefined, null, 'paused', 'stopped', 'idle', 'play', 'PLAYING']) {
    const inactive = playbackState === undefined ? tv : { ...tv, playbackState };
    assert.equal((await resolveDisplayState([inactive, receiver])).nowPlaying, null);
    const fallback = await resolveDisplayState([inactive, { ...receiver, playbackState: 'playing' }]);
    assert.equal(fallback.nowPlaying.track, 'Receiver title');
  }
  for (const playbackState of ['playing', 'seeking', 'loading']) {
    const state = await resolveDisplayState([{ ...tv, playbackState }, { ...receiver, playbackState: 'playing' }]);
    assert.equal(state.nowPlaying.track, 'TV title');
  }
});

test('inactive Apple TV MRP data cannot replace live wire audio or LG video', async () => {
  const appleTv = appleTvObservation({
    ok: true, state: 'paused', appId: 'com.apple.TVMusic', track: 'Old title',
    audio: { codec: 'ALAC', sampleRate: 96000, bitDepth: 24, bitrate: 768000 },
  });
  assert.equal(appleTv.playbackState, 'paused');
  assert.equal(appleTv.nowPlaying.track, 'Old title');
  assert.equal(appleTv.audio.codec, 'ALAC');
  const yamaha = {
    source: 'yamaha', active: true,
    audio: { codec: 'PCM', family: 'pcm', sampleRate: '48 KHZ' },
  };
  const lg = { source: 'lg', active: true, video: 'DV' };
  const appleMusicLookup = { lookup() { assert.fail('inactive Apple TV triggered a catalog lookup'); } };
  const order = ['appletv', 'yamaha'];
  for (const playbackState of ['paused', 'stopped', 'idle', null, 'invalid']) {
    const stale = { ...appleTv, playbackState, appleMusicPlaying: appleTv.nowPlaying, mrpAudioChecked: true };
    const state = await resolveDisplayState([yamaha, lg, stale], {
      priority: { audioCodec: order, sampleRate: order, bitDepth: order, bitrate: order }, appleMusicLookup,
    });
    assert.deepEqual(state, {
      power: 'on', input: 'APPLE TV', mute: false, codec: 'PCM', family: 'pcm',
      sampleRate: '48 KHZ', bitDepth: null, bitrate: null, video: 'DV', nowPlaying: null,
    });
  }
  for (const playbackState of ['seeking', 'loading']) {
    const moving = { ...appleTv, playbackState, appleMusicPlaying: appleTv.nowPlaying };
    const state = await resolveDisplayState([moving], { appleMusicLookup });
    assert.equal(state.nowPlaying.track, 'Old title');
    assert.equal(state.codec, 'ALAC');
    assert.equal(state.appleMusicPlaying, undefined);
    const withoutMrp = { ...moving, audio: null, mrpAudio: null, mrpAudioChecked: false };
    assert.equal((await resolveDisplayState([yamaha, withoutMrp], { appleMusicLookup })).codec, 'PCM');
  }
});

test('Yamaha reports NetUSB transport and preserves live signal audio across pauses', async () => {
  let playback;
  const requests = [];
  const source = createYamahaSource({ host: 'receiver.local' }, {
    fetchImpl: async url => {
      const method = new URL(url).pathname.split('/').at(-1);
      requests.push(method);
      if (method === 'getPlayInfo') return Response.json({ response_code: 0, playback, track: 'NetUSB title' });
      assert.equal(method, 'getSignalInfo');
      return Response.json({ response_code: 0, audio: { format: 'PCM', fs: '48 kHz' } });
    },
  });
  for (const [raw, normalized, hasTitle] of [
    ['play', 'playing', true], ['pause', 'paused', false], ['stop', 'stopped', false],
    ['fast_forward', 'seeking', true], ['unknown', null, false],
  ]) {
    playback = raw;
    const obs = await source.readObservation({ status: { inputId: 'spotify', label: 'Spotify' } });
    assert.equal(obs.playbackState, normalized);
    assert.equal(obs.nowPlaying.track, 'NetUSB title');
    const state = await resolveDisplayState([obs]);
    assert.equal(state.nowPlaying?.track ?? null, hasTitle ? 'NetUSB title' : null);
    assert.equal(state.codec, 'PCM');
    assert.equal(state.sampleRate, '48 KHZ');
  }
  requests.length = 0;
  const hdmi = await source.readObservation({ status: { inputId: 'hdmi1', label: 'HDMI 1' } });
  assert.equal(hdmi.playbackState ?? null, null);
  assert.deepEqual(requests, ['getSignalInfo']);
});

test('Sonos reports transport state and skips metadata requests for inactive rooms', async () => {
  const host = '10.0.0.1';
  const requests = [];
  let transport;
  const source = createSonosSource({ host }, {
    fetchImpl: async (_url, init) => {
      const action = init.headers.SOAPACTION.split('#').at(-1).replace('"', '');
      requests.push(action);
      if (action === 'GetZoneGroupState') return new Response(soloGroup(host));
      if (action === 'GetTransportInfo') return new Response(`<CurrentTransportState>${transport}</CurrentTransportState>`);
      assert.equal(action, 'GetPositionInfo');
      return new Response('<TrackURI>x-rincon-stream:RINCON_A</TrackURI>');
    },
  });
  for (const [raw, normalized] of [['PAUSED_PLAYBACK', 'paused'], ['STOPPED', 'stopped'], ['NO_MEDIA_PRESENT', 'idle']]) {
    transport = raw;
    requests.length = 0;
    const obs = await source.read();
    assert.equal(obs.playbackState, normalized);
    assert.deepEqual(await resolveDisplayState([obs]), { power: 'standby' });
    assert.deepEqual(requests, ['GetZoneGroupState', 'GetTransportInfo']);
  }
  for (const [raw, normalized] of [['TRANSITIONING', 'loading'], ['PLAYING', 'playing']]) {
    transport = raw;
    const obs = await source.read();
    assert.equal(obs.playbackState, normalized);
    assert.equal((await resolveDisplayState([obs])).power, 'on');
  }
});

test('resolver dedupes sources and backfills audio without a mute badge', async () => {
  assert.deepEqual(SOURCE_TYPES, ['yamaha', 'lg', 'appletv', 'sonos']);
  assert.deepEqual(DEFAULT_PRIORITIES.label, ['appletv', 'sonos', 'yamaha']);
  assert.equal(matchesInput('HDMI1', ['hdmi*']), true);
  assert.equal(matchesInput('audio3', ['audio3', 'hdmi*']), true);
  assert.equal(matchesInput('audio1', ['hdmi*', 'tv']), false);
  assert.equal(matchesInput('tv', ['hdmi*', 'TV']), true);

  const lookup = { async lookup() { return { lossless: true, hiResLossless: false }; } };
  const living = await resolveDisplayState([
    {
      source: 'yamaha', active: true, powerAuthority: true, inputId: 'hdmi1', label: 'HDMI1',
      audio: { codec: 'PCM', family: 'pcm', sampleRate: '44.1 KHZ', bitDepth: null, bitrate: '1411 KBPS' },
      playbackState: 'playing',
      nowPlaying: { track: 'Receiver Title', artist: 'AVR', album: '' },
    },
    { source: 'lg', active: true, video: 'DV' },
    { source: 'lg', active: true, video: 'HDR' },
    {
      source: 'appletv', active: true, playbackState: 'playing', selected: true, label: 'APPLE TV',
      nowPlaying: { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' },
      appleMusicPlaying: { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' },
      mrpAudio: null,
    },
    {
      source: 'sonos', active: true, playbackState: 'playing', label: 'SPOTIFY',
      nowPlaying: { track: 'Other', artist: 'Someone', album: '' },
      audio: { codec: 'FLAC', family: 'orange', sampleRate: '96 KHZ', bitDepth: '24 BIT', bitrate: null },
    },
  ], { appleMusicLookup: lookup });
  assert.equal(living.power, 'on');
  assert.equal(living.mute, false);
  assert.equal(living.input, 'APPLE TV');
  assert.equal(living.video, 'DV');
  assert.equal(living.nowPlaying.track, 'So What');
  assert.equal(living.codec, 'ALAC');
  assert.equal(living.family, 'pcm');
  assert.equal(living.sampleRate, '44.1 KHZ');
  assert.equal(living.bitDepth, null);
  assert.equal(living.bitrate, '1411 KBPS');
  assert.equal(living.appleMusicPlaying, true);

  const airplay = await resolveDisplayState([
    {
      source: 'yamaha', active: true, powerAuthority: true, label: 'AirPlay',
      audio: { codec: null, family: 'other', sampleRate: null, bitDepth: null, bitrate: null },
    },
    {
      source: 'sonos', active: true, playbackState: 'playing', label: 'AIRPLAY',
      audio: { codec: 'FLAC', family: 'orange', sampleRate: '44.1 KHZ', bitDepth: '16 BIT', bitrate: null },
    },
  ]);
  assert.equal(airplay.codec, 'FLAC');
  assert.equal(airplay.family, 'orange');
  assert.equal(airplay.sampleRate, '44.1 KHZ');
  assert.equal(airplay.bitDepth, '16 BIT');
  assert.equal(airplay.input, 'AIRPLAY');

  const bedroom = await resolveDisplayState([{
    source: 'sonos', active: true, playbackState: 'playing', label: 'APPLE MUSIC',
    nowPlaying: { track: 'Blue', artist: 'Ada', album: 'Sky' },
    audio: { codec: 'ALAC', family: 'pcm', sampleRate: '48 KHZ', bitDepth: '24 BIT', bitrate: null },
  }]);
  assert.equal(bedroom.input, 'APPLE MUSIC');
  assert.equal(bedroom.codec, 'ALAC');
  assert.equal(bedroom.mute, false);
  assert.deepEqual(await resolveDisplayState([{ source: 'sonos', active: false }]), { power: 'standby' });
  assert.deepEqual(await resolveDisplayState([
    { source: 'yamaha', active: false, powerAuthority: true },
    { source: 'sonos', active: true, playbackState: 'playing', label: 'SPOTIFY', nowPlaying: { track: 'A', artist: 'B', album: '' } },
    { source: 'appletv', active: true, selected: true, label: 'APPLE TV' },
  ]), { power: 'standby' });

  const custom = await resolveDisplayState([
    { source: 'appletv', active: true, playbackState: 'playing', selected: true, label: 'APPLE TV', nowPlaying: { track: 'TV', artist: '', album: '' } },
    { source: 'sonos', active: true, playbackState: 'playing', label: 'QOBUZ', nowPlaying: { track: 'Disc', artist: 'Q', album: '' } },
  ], { priority: { label: ['sonos', 'appletv'], nowPlaying: ['sonos', 'appletv'] } });
  assert.equal(custom.input, 'QOBUZ');
  assert.equal(custom.nowPlaying.track, 'Disc');
  assert.equal(custom.mute, false);
});

test('readState keeps mute off and prefers the Sonos service label', async () => {
  const state = await readState(null, {
    readStatus: async () => ({ power: 'on', input: 'audio3', input_text: 'AUDIO3', mute: true }),
    readSignal: async () => ({ audio: { format: 'PCM', fs: '44.1 kHz' } }),
    readYamahaNowPlaying: async () => null,
    readSonos: async () => ({
      playbackState: 'playing',
      track: 'Say It.',
      artist: 'FKJ',
      album: '',
      service: 'TIDAL',
      codec: 'FLAC',
      family: 'orange',
      sampleRate: '96 KHZ',
      bitDepth: '24 BIT',
    }),
    readVideo: async () => null,
    readAppleTv: async () => null,
  });
  assert.equal(state.mute, false);
  assert.equal(state.input, 'TIDAL');
  assert.equal(state.codec, 'PCM');
  assert.equal(state.sampleRate, '44.1 KHZ');
  assert.equal(state.bitDepth, '24 BIT');
  assert.equal(state.nowPlaying.track, 'Say It.');
});

test('displays.json validation and legacy env fallback', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-displays-'));
  const file = path.join(dir, 'displays.json');
  try {
    await writeFile(file, JSON.stringify({
      displays: [
        {
          id: 'living-room',
          tidbyt: { deviceId: 'living', tokenEnv: 'TIDBYT_API_TOKEN_LIVING', installationId: 'yamahaavr' },
          sources: [
            { type: 'yamaha', host: 'yamaha.local' },
            { type: 'sonos', host: '10.1.1.5', whenInputs: ['audio3'] },
          ],
        },
        {
          id: 'bedroom',
          tidbyt: { deviceIdEnv: 'TIDBYT_DEVICE_ID_BED', tokenEnv: 'TIDBYT_API_TOKEN_BED' },
          sources: [{ type: 'sonos', host: '10.1.1.9' }],
        },
      ],
    }));
    const loaded = await loadDisplayConfigs({
      configPath: file,
      env: { TIDBYT_API_TOKEN_LIVING: 'living-secret', TIDBYT_DEVICE_ID_BED: 'bed-dev', TIDBYT_API_TOKEN_BED: 'bed-secret' },
    });
    assert.equal(loaded[0].tidbyt.apiToken, 'living-secret');
    assert.equal(loaded[0].tidbyt.deviceId, 'living');
    assert.equal(loaded[1].tidbyt.deviceId, 'bed-dev');
    assert.equal(loaded[1].tidbyt.installationId, 'bedroom');
    assert.equal(loaded[1].sources[0].type, 'sonos');

    await writeFile(file, JSON.stringify({
      displays: [{ id: 'a', sources: [{ type: 'yamaha', host: 'h', clientKey: 'secret' }] }],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /must not contain clientKey/);

    await writeFile(file, JSON.stringify({
      displays: [{ id: 'a', tidbyt: { token: 'nope' }, sources: [{ type: 'yamaha', host: 'yamaha.local' }] }],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /store secrets in \.env/);

    await writeFile(file, JSON.stringify({
      displays: [{ id: 'a', sources: [{ type: 'bluray', host: 'yamaha.local' }] }],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /type must be one of/);

    await writeFile(file, JSON.stringify({
      displays: [{ id: 'a', sources: [{ type: 'yamaha', host: 'http://10.0.0.1' }] }],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /host is invalid/);

    await writeFile(file, JSON.stringify({
      displays: [
        { id: 'same', sources: [{ type: 'yamaha', host: 'yamaha.local' }] },
        { id: 'same', sources: [{ type: 'sonos', host: '10.0.0.2' }] },
      ],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /Duplicate display id same/);

    await assert.rejects(
      () => loadDisplayConfigs({ env: { DISPLAYS_CONFIG: path.join(dir, 'missing.json') }, cwd: dir }),
      /not found/,
    );
    rmSync(file);

    const [classic] = await loadDisplayConfigs({
      cwd: dir,
      env: {
        AVR_IP: '10.0.0.5',
        LG_TV_IP: '10.0.0.6',
        LG_CLIENT_KEY: 'abcdefgh',
        SONOS_PORT_IP: '10.0.0.7',
        SONOS_PORT_INPUT: 'audio3',
        APPLE_TV_IP: '10.0.0.8',
        APPLE_TV_INPUT: 'hdmi1',
        TIDBYT_DEVICE_ID: 'dev',
        TIDBYT_API_TOKEN: 'tok',
      },
    });
    assert.equal(classic.id, 'default');
    assert.equal(classic.tidbyt.installationId, 'yamahaavr');
    assert.equal(classic.tidbyt.apiToken, 'tok');
    assert.deepEqual(classic.sources.map(source => source.type), ['yamaha', 'lg', 'appletv', 'sonos']);
    assert.deepEqual(classic.sources.find(source => source.type === 'lg').whenInputs, ['hdmi*', 'tv']);
    assert.deepEqual(classic.sources.find(source => source.type === 'sonos').whenInputs, ['audio3']);

    const [standalone] = await loadDisplayConfigs({
      cwd: dir,
      env: { AVR_IP: '', SONOS_IP: '10.9.9.9', TIDBYT_DEVICE_ID: 'bed', TIDBYT_API_TOKEN: 'bed-token' },
    });
    assert.equal(standalone.id, 'sonos');
    assert.deepEqual(standalone.sources, [{ type: 'sonos', host: '10.9.9.9' }]);
    assert.equal(standalone.tidbyt.deviceId, 'bed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('display selection, Sonos pause, and isolated watch loops', async () => {
  assert.deepEqual(parseDisplayArgs(['--display', 'bedroom', 'frame.webp']), {
    displayId: 'bedroom',
    rest: ['frame.webp'],
  });
  assert.throws(() => parseDisplayArgs(['--display']), /--display requires an id/);
  assert.throws(
    () => selectDisplays([{ id: 'default' }, { id: 'bedroom' }], 'kitchen'),
    /Unknown display "kitchen". Available: default, bedroom/,
  );
  const lines = [];
  const logger = prefixLogger({
    log: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(args.join(' ')),
  }, 'bedroom', true);
  logger.log('playing');
  assert.equal(lines[0], '[bedroom] playing');

  const paused = createDisplayController({
    id: 'bedroom',
    sources: [{ type: 'sonos', host: '10.2.2.2' }],
    tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bedroom', background: 'true' },
  }, {
    timeoutMs: 1000,
    pollMs: 1000,
    fetchImpl: async (url) => {
      if (String(url).includes('ZoneGroupTopology')) {
        return new Response(zoneGroupResponse(`
          <ZoneGroup Coordinator="RINCON_BED" ID="B">
            <ZoneGroupMember UUID="RINCON_BED" Location="http://10.2.2.2:1400/xml/device_description.xml" ZoneName="Bedroom"/>
          </ZoneGroup>`));
      }
      return new Response('<CurrentTransportState>PAUSED_PLAYBACK</CurrentTransportState>');
    },
  });
  assert.deepEqual(await paused.readState(), { power: 'standby' });
  paused.close();

  let published = 0;
  const signal = { aborted: false };
  const flaky = createDisplayController({
    id: 'bedroom',
    sources: [{ type: 'sonos', host: '10.2.2.3' }],
    tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bedroom', background: 'true' },
  }, {
    timeoutMs: 1000,
    pollMs: 1000,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
  });
  await assert.rejects(() => flaky.readState(), /Sonos GetZoneGroupState failed: connect ECONNREFUSED/);
  const other = { aborted: false };
  await Promise.all([
    runWatch({
      readState: () => flaky.readState(),
      publish: async () => { published += 1; },
      sleep: async () => { signal.aborted = true; },
      signal,
      pollMs: 1000,
      logger: { log() {}, error() {} },
    }),
    runWatch({
      readState: async () => ({ power: 'on', input: 'SONOS', mute: false }),
      publish: async () => { published += 1; },
      sleep: async () => { other.aborted = true; },
      signal: other,
      pollMs: 1000,
      logger: { log() {}, error() {} },
    }),
  ]);
  assert.equal(published, 1);
  flaky.close();

  let sonosCalls = 0;
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const living = createDisplayController({
      id: 'living-room',
      sources: [
        { type: 'yamaha', host: '10.3.3.3' },
        { type: 'sonos', host: '10.3.3.4', whenInputs: ['audio3'] },
      ],
      tidbyt: { deviceId: 'live', apiToken: 'tok', installationId: 'living-room', background: 'true' },
    }, {
      timeoutMs: 1000,
      pollMs: 1000,
      fetchImpl: async (url, init) => {
        const href = String(url);
        if (href.includes('ZoneGroupTopology') || href.includes('AVTransport')) {
          sonosCalls += 1;
          throw new Error('connect ECONNREFUSED');
        }
        const body = { response_code: 0 };
        if (href.includes('getStatus')) Object.assign(body, { power: 'on', input: 'audio3', input_text: 'AUDIO3' });
        else if (href.includes('getSignalInfo')) Object.assign(body, { audio: { format: 'PCM', fs: '44.1 kHz' } });
        else Object.assign(body, { playback: 'stop' });
        assert.equal(init.redirect, 'error');
        return new Response(JSON.stringify(body));
      },
    });
    const state = await living.readState();
    assert.equal(state.power, 'on');
    assert.equal(state.mute, false);
    assert.equal(state.input, 'AUDIO3');
    assert.equal(state.codec, 'PCM');
    assert.ok(sonosCalls > 0);
    assert.equal(errors.some(line => line.includes('living-room Sonos unavailable')), true);
    living.close();
  } finally {
    console.error = original;
  }
});

test('Sonos topology errors and non-authoritative transport states keep the last frame', async () => {
  assert.deepEqual(await resolveSonosCoordinator({
    host: '10.1.1.1',
    fetchImpl: async () => { throw new Error('network down'); },
  }), { host: '10.1.1.1', port: 1400, zoneName: null });
  await assert.rejects(() => resolveSonosCoordinator({
    host: '10.1.1.1',
    strict: true,
    fetchImpl: async () => { throw new Error('network down'); },
  }), /Sonos GetZoneGroupState failed: network down/);

  let phase = 'play';
  const signal = { aborted: false };
  const published = [];
  const errors = [];
  await runWatch({
    readState: async () => {
      const playing = await readSonosNowPlaying({
        host: '10.1.1.1',
        followCoordinator: true,
        fetchImpl: async (url, init) => {
          if (String(url).includes('ZoneGroupTopology')) {
            if (phase === 'fail') throw new Error('network down');
            return new Response(zoneGroupResponse(`
              <ZoneGroup Coordinator="RINCON_A" ID="A">
                <ZoneGroupMember UUID="RINCON_A" Location="http://10.1.1.1:1400/xml/device_description.xml" ZoneName="Bedroom"/>
              </ZoneGroup>`));
          }
          if (String(init.body).includes('GetTransportInfo')) {
            return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
          }
          return new Response('<TrackURI>x-sonos-http:song.flac?sid=174</TrackURI>');
        },
      });
      return { power: 'on', input: playing.service, nowPlaying: { track: playing.track || 'Song' } };
    },
    publish: async (state) => { published.push(state.input); },
    sleep: async () => {
      if (phase === 'play') phase = 'fail';
      else signal.aborted = true;
    },
    signal,
    pollMs: 1,
    logger: { log() {}, error(_time, message) { errors.push(message); } },
  });
  assert.deepEqual(published, ['TIDAL']);
  assert.equal(errors.some(line => line.includes('GetZoneGroupState failed: network down')), true);
});

test('Sonos coordinator locations stay on the speaker LAN and parse in one pass', async () => {
  const seen = [];
  const ipv6 = zoneGroupResponse(`
    <ZoneGroup Coordinator="RINCON_A" ID="A">
      <ZoneGroupMember UUID="RINCON_A" Location="http://[fd00::10]:1400/xml/device_description.xml" ZoneName="Left"/>
      <ZoneGroupMember UUID="RINCON_B" Location="http://[fd00::11]:1400/xml/device_description.xml" ZoneName="Right"/>
    </ZoneGroup>`);
  assert.deepEqual(await resolveSonosCoordinator({
    host: 'fd00::11',
    fetchImpl: async (url) => {
      seen.push(String(url));
      return new Response(ipv6);
    },
  }), { host: 'fd00::10', port: 1400, zoneName: 'Left' });
  assert.equal(seen[0], 'http://[fd00::11]:1400/ZoneGroupTopology/Control');

  const port80 = zoneGroupResponse(`
    <ZoneGroup Coordinator="RINCON_A" ID="A">
      <ZoneGroupMember UUID="RINCON_A" Location="http://192.168.1.20/xml/device_description.xml" ZoneName="Amp"/>
      <ZoneGroupMember UUID="RINCON_B" Location="http://192.168.1.21:80/xml/device_description.xml" ZoneName="Port"/>
    </ZoneGroup>`);
  assert.deepEqual(await resolveSonosCoordinator({
    host: '192.168.1.21',
    port: 80,
    fetchImpl: async (url) => {
      assert.equal(String(url), 'http://192.168.1.21:80/ZoneGroupTopology/Control');
      return new Response(port80);
    },
  }), { host: '192.168.1.20', port: 80, zoneName: 'Amp' });

  const requests = [];
  async function follow(location, host) {
    const xml = zoneGroupResponse(`
      <ZoneGroup Coordinator="RINCON_A" ID="A">
        <ZoneGroupMember UUID="RINCON_A" Location="${location}" ZoneName="Other"/>
        <ZoneGroupMember UUID="RINCON_B" Location="http://10.0.0.6:1400/xml/device_description.xml" ZoneName="Mine"/>
      </ZoneGroup>`);
    return resolveSonosCoordinator({
      host,
      fetchImpl: async (url) => {
        requests.push(String(url));
        return new Response(xml);
      },
    });
  }
  const fallback = { host: '10.0.0.6', port: 1400, zoneName: null };
  assert.deepEqual(await follow('http://8.8.8.8:1400/xml/device_description.xml', '10.0.0.6'), fallback);
  assert.deepEqual(await follow('http://127.0.0.1:1400/xml/device_description.xml', '10.0.0.6'), fallback);
  assert.deepEqual(await follow('http://evil.example:1400/xml/device_description.xml', '10.0.0.6'), fallback);
  assert.equal(requests.every(url => url.startsWith('http://10.0.0.6:1400/')), true);

  assert.deepEqual(await resolveSonosCoordinator({
    host: '127.0.0.1',
    fetchImpl: async () => new Response(zoneGroupResponse(`
      <ZoneGroup Coordinator="RINCON_A" ID="A">
        <ZoneGroupMember UUID="RINCON_A" Location="http://127.0.0.1:1400/xml/device_description.xml" ZoneName="Loop"/>
      </ZoneGroup>`)),
  }), { host: '127.0.0.1', port: 1400, zoneName: 'Loop' });

  const wide = ['<ZoneGroups>'];
  for (let index = 0; index < 40; index += 1) {
    const host = `10.0.0.${index + 1}`;
    wide.push(`<ZoneGroup Coordinator="RINCON_${index}" ID="${index}"><ZoneGroupMember UUID="RINCON_${index}" Location="http://${host}:1400/xml/device_description.xml" ZoneName="Room ${index}"/></ZoneGroup>`);
  }
  wide.push('</ZoneGroups>');
  assert.equal((await resolveSonosCoordinator({
    host: '10.0.0.40',
    fetchImpl: async () => new Response(zoneGroupResponse(wide.join(''))),
  })).zoneName, 'Room 39');

  const nested = `${'<ZoneGroup>'.repeat(17)}${'</ZoneGroup>'.repeat(17)}`;
  await assert.rejects(() => resolveSonosCoordinator({
    host: '10.0.0.1',
    strict: true,
    fetchImpl: async () => new Response(`<ZoneGroupState>${nested}</ZoneGroupState>`),
  }), /nested too deeply/);
  await assert.rejects(() => resolveSonosCoordinator({
    host: '10.0.0.1',
    strict: true,
    fetchImpl: async () => new Response('<ZoneGroupState><ZoneGroup></ZoneGroupState>'),
  }), /malformed/);
});

test('explicitly lossy Sonos audio is never labeled ALAC or FLAC', () => {
  const meta = (stream, protocol) =>
    `<item><r:streamInfo>${stream}</r:streamInfo><res protocolInfo="${protocol}"></res></item>`;
  assert.deepEqual(inferSonosAudio({
    meta: meta('bd:16,sr:44100,c:2,l:0', 'http-get:*:audio/aac:*'),
    trackUri: 'x-sonos-http:song.m4a?sid=204',
    service: 'APPLE MUSIC',
  }), { codec: 'AAC', family: 'orange', bitDepth: null, sampleRate: '44.1 KHZ' });
  assert.equal(inferSonosAudio({
    meta: meta('bd:16,sr:48000,c:2,l:0', 'http-get:*:audio/mpeg:*'),
    trackUri: 'song.mp3',
    service: 'APPLE MUSIC',
  }).codec, 'MP3');
  assert.equal(inferSonosAudio({
    meta: meta('l:0', 'http-get:*:audio/ogg:*'),
    trackUri: 'song.ogg',
    service: 'SONOS',
  }).codec, 'OGG');
  assert.deepEqual(inferSonosAudio({
    meta: meta('bd:24,sr:96000,c:2,l:0'),
    trackUri: 'x-sonos-vli:RINCON:1,spotify',
    service: 'SPOTIFY',
    viaConnect: true,
  }), { codec: 'CONNECT', family: 'other', bitDepth: null, sampleRate: '96 KHZ' });
  assert.equal(inferSonosAudio({
    meta: meta('bd:24,sr:48000,c:2,l:1', 'http-get:*:audio/alac:*'),
    trackUri: 'x-sonos-http:song.m4a?sid=204',
    service: 'APPLE MUSIC',
  }).codec, 'ALAC');
});

test('displays.json rejects unsafe bases, env names, secrets, duplicates, and dot ids', async () => {
  assert.equal(assertTidbytApiBase('https://api.tidbyt.com/v0/devices'), 'https://api.tidbyt.com/v0/devices');
  assert.equal(assertTidbytApiBase('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(assertTidbytApiBase('http://[::1]:8080/v0'), 'http://[::1]:8080/v0');
  assert.equal(assertTidbytApiBase('http://tronbyt.local:8000'), 'http://tronbyt.local:8000');
  assert.equal(assertTidbytApiBase('http://100.64.1.2:8000'), 'http://100.64.1.2:8000');
  assert.throws(() => assertTidbytApiBase('http://example.com'), /local or private/);
  assert.throws(() => assertTidbytApiBase('http://8.8.8.8'), /local or private/);
  assert.throws(() => assertTidbytApiBase('https://user:pass@api.tidbyt.com/v0/devices'), /credentials/);
  assert.throws(() => assertTidbytApiBase('https://api.tidbyt.com/v0/devices?x=1'), /query/);
  assert.throws(() => tidbytClient({
    deviceId: 'dev', apiToken: 'tok', apiBase: 'http://example.com',
  }), /TIDBYT_API_BASE/);
  assert.throws(() => tidbytClient({ deviceId: '../dev', apiToken: 'tok' }), /safe identifier/);
  assert.throws(() => tidbytClient({
    deviceId: 'dev', apiToken: 'tok', installationId: 'a/b',
  }), /safe identifier/);

  const dir = mkdtempSync(path.join(tmpdir(), 'avr-displays-secure-'));
  const file = path.join(dir, 'displays.json');
  const write = (value) => writeFile(file, JSON.stringify(value));
  const base = {
    id: 'living-room',
    tidbyt: { deviceId: 'living', installationId: 'living-room' },
    sources: [{ type: 'yamaha', host: 'yamaha.local' }],
  };
  try {
    await write({ displays: [base], apiBase: 'http://evil.example' });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /unknown field apiBase/);
    await write({
      displays: [{
        ...base,
        tidbyt: { ...base.tidbyt, apiBase: 'http://evil.example' },
      }],
    });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /unknown field apiBase/);
    await write({
      displays: [{
        ...base,
        tidbyt: { ...base.tidbyt, tokenEnv: 'AWS_SECRET_ACCESS_KEY' },
      }],
    });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /tokenEnv must name an environment variable/);
    await write({
      displays: [{
        ...base,
        sources: [{ type: 'lg', host: 'lg.local', clientKeyEnv: 'AWS_SECRET_ACCESS_KEY' }],
      }],
    });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /clientKeyEnv must name an environment variable/);
    await write({
      displays: [{
        ...base,
        tidbyt: { deviceId: 'living', ClientKey: 'secret-value' },
      }],
    });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /must not contain ClientKey/);
    await write({ displays: [{ ...base, note: 'hi' }] });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /unknown field note/);
    await write({
      displays: [{
        ...base,
        sources: [
          { type: 'yamaha', host: 'yamaha.local' },
          { type: 'yamaha', host: '10.0.0.2' },
        ],
      }],
    });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /duplicate source type yamaha/);
    await write({
      displays: [{
        ...base,
        tidbyt: { deviceId: '../etc', installationId: 'living-room' },
      }],
    });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /safe identifier/);
    await write({
      displays: [{
        ...base,
        tidbyt: { deviceId: 'living', installationId: 'room/one' },
      }],
    });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /safe identifier/);
    await write({
      displays: [{ id: 'bedroom', sources: [{ type: 'sonos', host: '10.0.0.9' }] }],
    });
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /requires deviceId or deviceIdEnv/);
    await write({ displays: [base] });
    await assert.rejects(
      () => loadDisplayConfigs({ configPath: file, env: { TIDBYT_API_BASE: 'http://1.2.3.4' } }),
      /TIDBYT_API_BASE/,
    );
    const [loaded] = await loadDisplayConfigs({
      configPath: file,
      env: { TIDBYT_API_BASE: 'http://192.168.1.20:8000', TIDBYT_API_TOKEN: 'tok' },
    });
    assert.equal(loaded.tidbyt.apiBase, 'http://192.168.1.20:8000');
    assert.equal(loaded.tidbyt.deviceId, 'living');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unknown CLI flags are rejected and a publisher failure starts no watchers', async () => {
  assert.throws(() => parseDisplayArgs(['--dispay', 'bedroom'], { maxPositionals: 0 }), /Unknown option: --dispay/);
  assert.throws(() => parseDisplayArgs(['frame.webp'], { maxPositionals: 0 }), /Unexpected argument: frame.webp/);
  assert.throws(
    () => parseDisplayArgs(['--display', 'bedroom', 'a.webp', 'b.webp'], { maxPositionals: 1 }),
    /Unexpected argument: b.webp/,
  );
  const events = [];
  const signalsBefore = process.listeners('SIGINT').length;
  await assert.rejects(() => startControllers([
    { id: 'living-room' },
    { id: 'bedroom' },
  ], {}, {
    createController(config) {
      events.push(`create:${config.id}`);
      return {
        id: config.id,
        tidbyt: { deviceId: config.id, apiToken: 'tok', installationId: config.id },
        timeoutMs: 1500,
        close() { events.push(`close:${config.id}`); },
        watch() { events.push(`watch:${config.id}`); return new Promise(() => {}); },
      };
    },
    tidbytClientImpl(config) {
      events.push(`publish:${config.deviceId}:${config.timeoutMs}`);
      if (config.deviceId === 'bedroom') throw new Error('publisher failed');
      return async () => {};
    },
  }), /publisher failed/);
  assert.deepEqual(events, [
    'create:living-room',
    'publish:living-room:1500',
    'create:bedroom',
    'publish:bedroom:1500',
    'close:living-room',
    'close:bedroom',
  ]);
  assert.equal(process.listeners('SIGINT').length, signalsBefore);
});

test('watch cancellation aborts LG reads and push closes displays independently', async () => {
  const ac = new AbortController();
  const opened = openSocket({
    host: '192.0.2.1',
    certFingerprint: fingerprint,
    timeoutMs: 5000,
    signal: ac.signal,
  });
  ac.abort();
  const openedAt = Date.now();
  await assert.rejects(opened, /LG read aborted/);
  assert.ok(Date.now() - openedAt < 500);

  const client = new LgClient({
    host: '127.0.0.1',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    timeoutMs: 5000,
    openSocket: ({ signal }) => new Promise((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('LG read was not aborted')), 5000);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('LG read aborted'), { name: 'AbortError' }));
      }, { once: true });
    }),
  });
  const readAbort = new AbortController();
  const pendingRead = client.readVideoState({ signal: readAbort.signal });
  const readAt = Date.now();
  readAbort.abort();
  await assert.rejects(pendingRead, /LG read aborted/);
  assert.ok(Date.now() - readAt < 500);
  client.close();

  let lgAborted = false;
  const display = createDisplayController({
    id: 'living-room',
    sources: [
      { type: 'yamaha', host: '10.0.0.5' },
      {
        type: 'lg',
        host: '10.0.0.6',
        clientKey: 'abcdefgh',
        certFingerprint: fingerprint,
        whenInputs: ['hdmi1'],
      },
    ],
    tidbyt: { deviceId: 'dev', apiToken: 'tok', installationId: 'living-room', background: 'true' },
  }, {
    timeoutMs: 1000,
    lgClient: {
      close() { lgAborted = true; },
      readVideoState({ signal }) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ dynamicRange: 'DV' }), 5000);
          const stop = () => {
            clearTimeout(timer);
            lgAborted = true;
            reject(Object.assign(new Error('LG read aborted'), { name: 'AbortError' }));
          };
          if (signal?.aborted) stop();
          else signal?.addEventListener('abort', stop, { once: true });
        });
      },
    },
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes('getStatus')) {
        return new Response(JSON.stringify({ response_code: 0, power: 'on', input: 'hdmi1', input_text: 'HDMI1' }));
      }
      if (href.includes('getSignalInfo')) throw new Error('signal down');
      return new Response(JSON.stringify({ response_code: 0, playback: 'stop' }));
    },
  });
  const displayAt = Date.now();
  await assert.rejects(display.readState(), /signal down/);
  assert.equal(lgAborted, true);
  assert.ok(Date.now() - displayAt < 500);
  display.close();

  const termHandlers = process.listeners('SIGTERM');
  for (const handler of termHandlers) process.removeListener('SIGTERM', handler);
  try {
    let watchSignal;
    const pending = runControllers([{
      id: 'bedroom',
      close() {},
      wake() {},
      watch({ signal }) {
        watchSignal = signal;
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve()));
      },
    }]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(watchSignal.aborted, false);
    process.emit('SIGTERM');
    await pending;
    assert.equal(watchSignal.aborted, true);
  } finally {
    for (const handler of termHandlers) process.on('SIGTERM', handler);
  }

  const closed = [];
  let releaseBedroom;
  const bedroomGate = new Promise((resolve) => { releaseBedroom = resolve; });
  const pushing = pushDisplays([
    {
      id: 'living-room',
      async push() { throw new Error('signal down'); },
      close() { closed.push('living-room'); },
    },
    {
      id: 'bedroom',
      async push() {
        await bedroomGate;
        return { power: 'standby' };
      },
      close() { closed.push('bedroom'); },
    },
  ], { log() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closed, ['living-room']);
  releaseBedroom();
  await assert.rejects(pushing, /Push failed for living-room \(living-room: signal down\)/);
  assert.deepEqual(closed, ['living-room', 'bedroom']);
});

test('Apple Music overrides stay on Apple TV media and probe fails closed without an LG pin', async (t) => {
  const lookup = { async lookup() { return { lossless: true, hiResLossless: false }; } };
  const sonosWon = await resolveDisplayState([
    {
      source: 'appletv', active: true, playbackState: 'playing', selected: true, label: 'APPLE TV',
      nowPlaying: { track: 'So What', artist: 'Miles', album: '' },
      appleMusicPlaying: { track: 'So What', artist: 'Miles', album: '' },
    },
    {
      source: 'sonos', active: true, playbackState: 'playing', label: 'APPLE MUSIC',
      nowPlaying: { track: 'Other', artist: 'Ada', album: '' },
      audio: { codec: 'AAC', family: 'orange', sampleRate: '44.1 KHZ', bitDepth: null },
    },
  ], {
    priority: { nowPlaying: ['sonos', 'appletv'], audioCodec: ['sonos', 'appletv'] },
    appleMusicLookup: lookup,
  });
  assert.equal(sonosWon.nowPlaying.track, 'Other');
  assert.equal(sonosWon.codec, 'AAC');
  assert.equal(sonosWon.appleMusicPlaying, undefined);

  const deduped = await resolveDisplayState([
    { source: 'lg', active: false, video: 'SDR' },
    { source: 'lg', active: true, video: 'DV' },
    { source: 'appletv', active: true, selected: false, label: 'OTHER' },
    {
      source: 'appletv', active: true, playbackState: 'playing', selected: true, label: 'APPLE TV',
      nowPlaying: { track: 'Title', artist: '', album: '' },
    },
  ]);
  assert.equal(deduped.video, 'DV');
  assert.equal(deduped.input, 'APPLE TV');

  let fetches = 0;
  const controller = createDisplayController({
    id: 'living-room',
    sources: [
      { type: 'lg', host: 'lg.local', clientKey: 'abcdefgh', certFingerprint: '' },
      { type: 'yamaha', host: '10.9.9.9' },
    ],
    tidbyt: { deviceId: 'dev', apiToken: 'tok', installationId: 'living-room', background: 'true' },
  }, {
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('should not probe');
    },
  });
  await assert.rejects(controller.probe(), /LG_TV_CERT_FINGERPRINT/);
  assert.equal(fetches, 0);
  controller.close();

  t.mock.method(globalThis, 'fetch', (_url, init) => new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout not applied')), 400);
    init.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(init.signal.reason);
    });
  }));
  const bedroom = createDisplayController({
    id: 'bedroom',
    timeoutMs: 40,
    sources: [{ type: 'sonos', host: '10.2.2.9' }],
    tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bedroom', background: 'true' },
  }, {
    fetchImpl: async (url) => {
      if (String(url).includes('ZoneGroupTopology')) {
        return new Response(zoneGroupResponse(`
          <ZoneGroup Coordinator="RINCON_BED" ID="B">
            <ZoneGroupMember UUID="RINCON_BED" Location="http://10.2.2.9:1400/xml/device_description.xml" ZoneName="Bedroom"/>
          </ZoneGroup>`));
      }
      return new Response('<CurrentTransportState>PAUSED_PLAYBACK</CurrentTransportState>');
    },
  });
  const pushedAt = Date.now();
  await assert.rejects(bedroom.push(), /Tidbyt delete timed out/);
  assert.ok(Date.now() - pushedAt < 300);
  bedroom.close();
});

function soloGroup(host, zoneName = 'Room') {
  return zoneGroupResponse(`
    <ZoneGroup Coordinator="RINCON_A" ID="A">
      <ZoneGroupMember UUID="RINCON_A" Location="http://${host}:1400/xml/device_description.xml" ZoneName="${zoneName}"/>
    </ZoneGroup>`);
}

test('strict Sonos topology must identify the coordinator before standby', async () => {
  await assert.rejects(() => resolveSonosCoordinator({
    host: '10.4.4.4',
    strict: true,
    fetchImpl: async () => new Response('<ZoneGroupState></ZoneGroupState>'),
  }), /could not be identified/);
  await assert.rejects(() => resolveSonosCoordinator({
    host: '10.4.4.4',
    strict: true,
    fetchImpl: async () => new Response(zoneGroupResponse(`
      <ZoneGroup Coordinator="RINCON_OTHER" ID="O">
        <ZoneGroupMember UUID="RINCON_OTHER" Location="http://10.4.4.5:1400/xml/device_description.xml" ZoneName="Other"/>
      </ZoneGroup>`)),
  }), /could not be identified/);
  await assert.rejects(() => readSonosNowPlaying({
    host: '10.4.4.4',
    followCoordinator: true,
    fetchImpl: async () => new Response('<ZoneGroupState></ZoneGroupState>'),
  }), /could not be identified/);

  const lookedUp = [];
  assert.deepEqual(await resolveSonosCoordinator({
    host: 'bedroom-sonos.local',
    lookupImpl: async (hostname, options) => {
      lookedUp.push([hostname, options]);
      return [{ address: '192.168.4.20', family: 4 }];
    },
      fetchImpl: async (url) => {
      assert.equal(String(url), 'http://192.168.4.20:1400/ZoneGroupTopology/Control');
      return new Response(zoneGroupResponse(`
        <ZoneGroup Coordinator="RINCON_A" ID="A">
          <ZoneGroupMember UUID="RINCON_A" Location="http://192.168.4.10:1400/xml/device_description.xml" ZoneName="Left"/>
          <ZoneGroupMember UUID="RINCON_B" Location="http://192.168.4.20:1400/xml/device_description.xml" ZoneName="Bedroom"/>
        </ZoneGroup>`));
    },
  }), { host: '192.168.4.10', port: 1400, zoneName: 'Left' });
  assert.deepEqual(lookedUp, [['bedroom-sonos.local', { all: true }]]);

  let phase = 'play';
  const signal = new AbortController();
  const published = [];
  const errors = [];
  await runWatch({
    readState: async () => {
      const playing = await readSonosNowPlaying({
        host: '10.4.4.8',
        followCoordinator: true,
        fetchImpl: async (url) => {
          if (String(url).includes('ZoneGroupTopology')) {
            if (phase === 'empty') return new Response('<ZoneGroupState></ZoneGroupState>');
            return new Response(soloGroup('10.4.4.8', 'Bedroom'));
          }
          return new Response('<CurrentTransportState>PLAYING</CurrentTransportState><TrackURI>x-rincon-stream:RINCON_A</TrackURI>');
        },
      });
      return { power: 'on', input: playing.service, nowPlaying: { track: playing.track || 'Song' } };
    },
    publish: async (state) => { published.push(state.input); },
    sleep: async () => {
      if (phase === 'play') phase = 'empty';
      else signal.abort();
    },
    signal: signal.signal,
    pollMs: 1,
    logger: { log() {}, error(_time, message) { errors.push(message); } },
  });
  assert.deepEqual(published, ['LINE-IN']);
  assert.equal(errors.some(line => line.includes('could not be identified')), true);
});

test('peer failures and an LG null snapshot do not authorize standby', async () => {
  const logs = [];
  const original = console.error;
  console.error = (...args) => logs.push(args.join(' '));
  try {
    const pausedSonos = (host) => async (url) => {
      if (String(url).includes('ZoneGroupTopology')) return new Response(soloGroup(host));
      return new Response('<CurrentTransportState>PAUSED_PLAYBACK</CurrentTransportState>');
    };
    const missing = createDisplayController({
      id: 'bedroom',
      sources: [
        { type: 'lg', host: '10.5.5.2', clientKey: 'abcdefgh', certFingerprint: fingerprint },
        { type: 'sonos', host: '10.5.5.3' },
      ],
      tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bedroom', background: 'true' },
    }, {
      timeoutMs: 1000,
      lgClient: { close() {}, async readVideoState() { return null; } },
      fetchImpl: pausedSonos('10.5.5.3'),
    });
    await assert.rejects(missing.readState(), /lg unavailable/);
    missing.close();

    const failed = createDisplayController({
      id: 'bedroom',
      sources: [
        { type: 'lg', host: '10.5.5.2', clientKey: 'abcdefgh', certFingerprint: fingerprint },
        { type: 'sonos', host: '10.5.5.4' },
      ],
      tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bedroom', background: 'true' },
    }, {
      timeoutMs: 1000,
      lgClient: {
        close() {},
        async readVideoState() { return { power: 'Active Standby', dynamicRange: null, pictureMode: null, appId: null }; },
      },
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    });
    await assert.rejects(failed.readState(), /GetZoneGroupState failed/);
    failed.close();

    const idle = createDisplayController({
      id: 'bedroom',
      sources: [
        { type: 'lg', host: '10.5.5.2', clientKey: 'abcdefgh', certFingerprint: fingerprint },
        { type: 'sonos', host: '10.5.5.5' },
      ],
      tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bedroom', background: 'true' },
    }, {
      timeoutMs: 1000,
      lgClient: {
        close() {},
        async readVideoState() { return { power: 'Active Standby', dynamicRange: null, pictureMode: null, appId: null }; },
      },
      fetchImpl: pausedSonos('10.5.5.5'),
    });
    assert.deepEqual(await idle.readState(), { power: 'standby' });
    idle.close();

    const playing = createDisplayController({
      id: 'bedroom',
      sources: [
        { type: 'lg', host: '10.5.5.2', clientKey: 'abcdefgh', certFingerprint: fingerprint },
        { type: 'sonos', host: '10.5.5.6' },
      ],
      tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bedroom', background: 'true' },
    }, {
      timeoutMs: 1000,
      lgClient: { close() {}, async readVideoState() { return null; } },
      fetchImpl: async (url, init) => {
        if (String(url).includes('ZoneGroupTopology')) return new Response(soloGroup('10.5.5.6'));
        if (String(init?.body).includes('GetTransportInfo')) {
          return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
        }
        return new Response('<TrackURI>x-rincon-stream:RINCON_A</TrackURI>');
      },
    });
    const live = await playing.readState();
    assert.equal(live.power, 'on');
    assert.equal(live.input, 'LINE-IN');
    playing.close();
  } finally {
    console.error = original;
  }
});

test('Sonos coordinator addresses stay in the speaker subnet', async () => {
  async function follow(host, location, { strict = false } = {}) {
    const selfUrl = `http://${host.includes(':') ? `[${host}]` : host}:1400/xml/device_description.xml`;
    const memberB = location === selfUrl
      ? ''
      : `<ZoneGroupMember UUID="RINCON_B" Location="${selfUrl}" ZoneName="Mine"/>`;
    return resolveSonosCoordinator({
      host,
      strict,
      fetchImpl: async () => new Response(zoneGroupResponse(`
        <ZoneGroup Coordinator="RINCON_A" ID="A">
          <ZoneGroupMember UUID="RINCON_A" Location="${location}" ZoneName="Coord"/>
          ${memberB}
        </ZoneGroup>`)),
    });
  }
  await assert.rejects(
    () => follow('192.168.1.10', 'http://192.168.2.10:1400/xml/device_description.xml', { strict: true }),
    /could not be identified/,
  );
  await assert.rejects(
    () => follow('10.1.0.5', 'http://10.2.0.5:1400/xml/device_description.xml', { strict: true }),
    /could not be identified/,
  );
  await assert.rejects(
    () => follow('100.64.1.5', 'http://100.64.1.6:1400/xml/device_description.xml', { strict: true }),
    /could not be identified/,
  );
  await assert.rejects(
    () => follow('fd00:1::10', 'http://[fd00:2::10]:1400/xml/device_description.xml', { strict: true }),
    /could not be identified/,
  );
  assert.deepEqual(
    await follow('192.168.8.10', 'http://192.168.8.40:1400/xml/device_description.xml'),
    { host: '192.168.8.40', port: 1400, zoneName: 'Coord' },
  );
  assert.deepEqual(
    await follow('fd00:1::10', 'http://[fd00:1::40]:1400/xml/device_description.xml'),
    { host: 'fd00:1::40', port: 1400, zoneName: 'Coord' },
  );
  assert.deepEqual(
    await follow('100.64.8.5', 'http://100.64.8.5:1400/xml/device_description.xml'),
    { host: '100.64.8.5', port: 1400, zoneName: 'Coord' },
  );
  assert.deepEqual(
    await follow('fe80::10', 'http://[fe80::20]:1400/xml/device_description.xml'),
    { host: 'fe80::20', port: 1400, zoneName: 'Coord' },
  );
});

test('malformed Sonos attributes reject in linear time', async () => {
  const started = performance.now();
  const huge = 'A'.repeat(200000);
  await assert.rejects(() => resolveSonosCoordinator({
    host: '10.0.0.1',
    strict: true,
    fetchImpl: async () => new Response(`<ZoneGroupState><ZoneGroup ${huge}></ZoneGroup></ZoneGroupState>`),
  }), /malformed/);
  assert.ok(performance.now() - started < 1000);
  await assert.rejects(() => resolveSonosCoordinator({
    host: '10.0.0.1',
    strict: true,
    fetchImpl: async () => new Response('<ZoneGroupState><ZoneGroup Coordinator=RINCON></ZoneGroup></ZoneGroupState>'),
  }), /malformed/);
});

test('displays.json accepts bare and bracketed IPv6 and stores them bare', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-ipv6-'));
  const file = path.join(dir, 'displays.json');
  try {
    await writeFile(file, JSON.stringify({
      displays: [{
        id: 'living-room',
        tidbyt: { deviceId: 'living', installationId: 'living-room' },
        sources: [
          { type: 'yamaha', host: 'fd00::11' },
          { type: 'lg', host: '[fd00::12]' },
          { type: 'appletv', host: 'fd00::13' },
          { type: 'sonos', host: '[fd00::14]' },
        ],
      }],
    }));
    const [loaded] = await loadDisplayConfigs({ configPath: file, env: { TIDBYT_API_TOKEN: 'tok' } });
    assert.deepEqual(loaded.sources.map(source => source.host), ['fd00::11', 'fd00::12', 'fd00::13', 'fd00::14']);

    const seen = [];
    const yamaha = createDisplayController({
      id: 'living-room',
      sources: [{ type: 'yamaha', host: 'fd00::11' }],
      tidbyt: { deviceId: 'living', apiToken: 'tok', installationId: 'living-room', background: 'true' },
    }, {
      fetchImpl: async (url) => {
        seen.push(String(url));
        return new Response(JSON.stringify({ response_code: 0, power: 'standby' }));
      },
    });
    assert.deepEqual(await yamaha.readState(), { power: 'standby' });
    assert.match(seen[0], /^http:\/\/\[fd00::11\]\/YamahaExtendedControl\//);
    yamaha.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an aborted Apple Music lookup does not cache a miss', async () => {
  let calls = 0;
  const lookup = createAppleMusicLookup({
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      calls += 1;
      init.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    }),
  });
  const searchAbort = new AbortController();
  const pending = lookup.lookup({ track: 'So What', artist: 'Miles' }, { signal: searchAbort.signal });
  searchAbort.abort();
  await assert.rejects(pending, { name: 'AbortError' });

  const pageAbort = new AbortController();
  let pageCalls = 0;
  let failPage = true;
  const pageLookup = createAppleMusicLookup({
    fetchImpl: (url, init) => {
      pageCalls += 1;
      if (String(url).includes('itunes.apple.com')) {
        return Promise.resolve(new Response(JSON.stringify({
          results: [{
            trackName: 'So What',
            artistName: 'Miles Davis',
            collectionName: 'Kind of Blue',
            trackId: 268443097,
            trackViewUrl: 'https://music.apple.com/us/album/so-what/268443092?i=268443097',
          }],
        })));
      }
      if (failPage) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
      }
      return Promise.resolve(new Response('<html></html>'));
    },
  });
  const pagePending = pageLookup.lookup(
    { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' },
    { signal: pageAbort.signal },
  );
  await new Promise((resolve) => setImmediate(resolve));
  pageAbort.abort();
  await assert.rejects(pagePending, { name: 'AbortError' });
  const afterAbort = pageCalls;
  failPage = false;
  await pageLookup.lookup({ track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' });
  assert.ok(pageCalls > afterAbort);

  let seenSignal = null;
  const state = await resolveDisplayState([
    {
      source: 'yamaha', active: true, label: 'HDMI1',
      audio: { codec: 'PCM', family: 'pcm', sampleRate: '44.1 KHZ', bitDepth: null },
    },
    {
      source: 'appletv', active: true, playbackState: 'playing', selected: true, label: 'APPLE TV',
      nowPlaying: { track: 'So What', artist: 'Miles', album: '' },
      appleMusicPlaying: { track: 'So What', artist: 'Miles', album: '' },
    },
  ], {
    signal: searchAbort.signal,
    appleMusicLookup: {
      async lookup(_track, options) {
        seenSignal = options.signal;
        return { lossless: true, hiResLossless: false };
      },
    },
  });
  assert.equal(seenSignal.aborted, true);
  assert.equal(state.codec, 'ALAC');
  assert.equal(calls, 1);
});

test('aborting one LG reader leaves the other, and the final reader terminates the socket', async () => {
  const autoReply = (ws) => {
    ws.readyState = 1;
    ws.send = (raw, cb) => {
      const msg = JSON.parse(String(raw));
      let reply;
      if (msg.type === 'register') reply = { id: msg.id, type: 'registered' };
      else if (String(msg.uri).includes('tvpower')) reply = { id: msg.id, type: 'response', payload: { state: 'Active' } };
      else reply = { id: msg.id, type: 'response', payload: { settings: { pictureMode: 'cinema' } } };
      queueMicrotask(() => ws.emit('message', JSON.stringify(reply)));
      if (typeof cb === 'function') cb();
    };
  };
  let connect;
  let terminated = 0;
  const shared = new EventEmitter();
  autoReply(shared);
  shared.terminate = () => { terminated += 1; shared.readyState = 3; };
  shared.close = () => { shared.readyState = 3; };
  const client = new LgClient({
    host: 'lg.test',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    timeoutMs: 2000,
    log() {},
    openSocket: () => new Promise((resolve) => { connect = resolve; }),
  });
  const firstAbort = new AbortController();
  const first = client.readVideoState({ signal: firstAbort.signal });
  const second = client.readVideoState();
  connect(shared);
  firstAbort.abort();
  await assert.rejects(first, { name: 'AbortError' });
  const state = await second;
  assert.equal(state.dynamicRange, 'SDR');
  assert.equal(state.power, 'Active');
  assert.equal(terminated, 0);
  client.close();

  let finalTerminated = 0;
  const hung = new EventEmitter();
  hung.readyState = 1;
  hung.send = (raw, cb) => {
    const msg = JSON.parse(String(raw));
    if (msg.type !== 'register') {
      if (typeof cb === 'function') cb();
      return;
    }
    if (typeof cb === 'function') cb();
  };
  hung.terminate = () => { finalTerminated += 1; hung.readyState = 3; };
  hung.close = () => { hung.readyState = 3; };
  const finalClient = new LgClient({
    host: 'lg.test',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    timeoutMs: 2000,
    log() {},
    openSocket: async () => hung,
  });
  const finalAbort = new AbortController();
  const finalRead = finalClient.readVideoState({ signal: finalAbort.signal });
  await new Promise((resolve) => setImmediate(resolve));
  const started = Date.now();
  finalAbort.abort();
  await assert.rejects(finalRead, { name: 'AbortError' });
  assert.equal(finalTerminated, 1);
  assert.ok(Date.now() - started < 500);
  finalClient.close();
});

test('explicitly lossy Sonos MIME types never become ALAC or FLAC', () => {
  const meta = (stream, protocol) =>
    `<item><r:streamInfo>${stream}</r:streamInfo><res protocolInfo="${protocol}"></res></item>`;
  for (const protocol of [
    'http-get:*:audio/mpeg:*',
    'http-get:*:audio/mp4;codecs=&quot;mp4a.40.2&quot;:*',
    'http-get:*:audio/aac:*',
    'http-get:*:audio/ogg:*',
  ]) {
    const audio = inferSonosAudio({
      meta: meta('bd:24,sr:96000,c:2,l:1', protocol),
      trackUri: 'x-sonos-http:song.m4a?sid=204',
      service: 'APPLE MUSIC',
    });
    assert.notEqual(audio.codec, 'ALAC');
    assert.notEqual(audio.codec, 'FLAC');
    assert.equal(audio.family, 'orange');
    assert.equal(audio.bitDepth, null);
  }
  assert.equal(inferSonosAudio({
    meta: meta('bd:24,sr:96000,c:2', 'http-get:*:audio/mpeg:*'),
    trackUri: 'song',
    service: 'APPLE MUSIC',
  }).codec, 'MP3');
  assert.equal(inferSonosAudio({
    meta: meta('bd:24,sr:96000,c:2', 'http-get:*:audio/mp4;codecs=&quot;mp4a.40.2&quot;:*'),
    trackUri: 'song',
    service: 'APPLE MUSIC',
  }).codec, 'AAC');
  assert.equal(inferSonosAudio({
    meta: meta('bd:24,sr:48000,c:2,l:0', 'http-get:*:audio/flac:*'),
    trackUri: 'song.flac',
    service: 'TIDAL',
  }).codec, null);
  assert.equal(inferSonosAudio({
    meta: meta('bd:24,sr:96000,c:2,l:1', 'http-get:*:audio/flac:*'),
    trackUri: 'song.flac',
    service: 'TIDAL',
  }).codec, 'FLAC');
  assert.equal(inferSonosAudio({
    meta: meta('bd:24,sr:48000,c:2,l:1', 'http-get:*:audio/mp4;codecs=&quot;alac&quot;:*'),
    trackUri: 'song.m4a',
    service: 'APPLE MUSIC',
  }).codec, 'ALAC');
});

test('an unrelated Sonos track cannot badge Apple Music as hi-res ALAC', async () => {
  let lookups = 0;
  const state = await resolveDisplayState([
    {
      source: 'yamaha', active: true, label: 'HDMI1',
      audio: { codec: 'PCM', family: 'pcm', sampleRate: null, bitDepth: null, bitrate: null },
    },
    {
      source: 'appletv', active: true, playbackState: 'playing', selected: true, label: 'APPLE TV',
      nowPlaying: { track: 'So What', artist: 'Miles', album: '' },
      appleMusicPlaying: { track: 'So What', artist: 'Miles', album: '' },
      mrpAudio: null,
    },
    {
      source: 'sonos', active: true, playbackState: 'playing', label: 'APPLE MUSIC',
      nowPlaying: { track: 'Other', artist: 'Ada', album: '' },
      audio: { codec: 'ALAC', family: 'pcm', sampleRate: '96 KHZ', bitDepth: '24 BIT', bitrate: null },
    },
  ], {
    appleMusicLookup: {
      async lookup() { lookups += 1; return null; },
    },
  });
  assert.equal(state.nowPlaying.track, 'So What');
  assert.notEqual(state.codec, 'ALAC');
  assert.equal(state.sampleRate, null);
  assert.equal(state.bitDepth, null);
  assert.equal(lookups, 1);
  assert.equal(`${state.codec} ${state.bitDepth} ${state.sampleRate}`, 'PCM null null');
});

test('a standalone Apple TV reports MRP audio through field priority', async () => {
  const controller = createDisplayController({
    id: 'theater',
    sources: [{ type: 'appletv', host: '10.8.8.8', airplayCredentials: 'cred' }],
    tidbyt: { deviceId: 'theater', apiToken: 'tok', installationId: 'theater', background: 'true' },
  }, {
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.pid = 42;
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({
          ok: true,
          appId: 'com.apple.TVMusic',
          appName: 'Music',
          state: 'playing',
          track: 'So What',
          artist: 'Miles',
          album: 'Kind of Blue',
          audio: { codec: 'ALAC', bitDepth: 24, sampleRate: 48000 },
        })}\n`);
        child.emit('close', 0);
      });
      return child;
    },
  });
  const state = await controller.readState({ oneShot: true });
  assert.equal(state.codec, 'ALAC');
  assert.equal(state.bitDepth, '24 BIT');
  assert.equal(state.sampleRate, '48 KHZ');
  assert.equal(state.family, 'pcm');
  controller.close();
});

test('a paused Apple TV omits nowPlaying and stale MRP audio', async () => {
  const controller = createDisplayController({
    id: 'theater',
    sources: [{ type: 'appletv', host: '10.8.8.8', airplayCredentials: 'cred' }],
    tidbyt: { deviceId: 'theater', apiToken: 'tok', installationId: 'theater', background: 'true' },
  }, {
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.pid = 43;
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({
          ok: true,
          appId: 'com.apple.TVMusic',
          appName: 'Music',
          state: 'paused',
          track: 'So What',
          artist: 'Miles',
          album: 'Kind of Blue',
          audio: { codec: 'ALAC', bitDepth: 24, sampleRate: 48000 },
        })}\n`);
        child.emit('close', 0);
      });
      return child;
    },
  });
  const state = await controller.readState({ oneShot: true });
  assert.equal(state.nowPlaying, null);
  assert.equal(state.codec, null);
  assert.equal(state.bitDepth, null);
  assert.equal(state.sampleRate, null);
  controller.close();
});

test('duplicate Tidbyt installations and non-string ids are rejected', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-dup-'));
  const file = path.join(dir, 'displays.json');
  const source = { type: 'yamaha', host: 'yamaha.local' };
  try {
    await writeFile(file, JSON.stringify({
      displays: [
        { id: 'living-room', tidbyt: { deviceId: 'same', installationId: 'app' }, sources: [source] },
        { id: 'bedroom', tidbyt: { deviceId: 'same', installationId: 'app' }, sources: [source] },
      ],
    }));
    await assert.rejects(
      () => loadDisplayConfigs({ configPath: file, env: { TIDBYT_API_TOKEN: 'tok' } }),
      /living-room and bedroom publish to the same Tidbyt installation/,
    );
    await writeFile(file, JSON.stringify({
      displays: [{
        id: 'living-room',
        tidbyt: { deviceId: { token: 'sekrit' }, installationId: 'living-room' },
        sources: [source],
      }],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /must not contain token/);
    await writeFile(file, JSON.stringify({
      displays: [{
        id: 'living-room',
        tidbyt: { deviceId: 12, installationId: 'living-room' },
        sources: [source],
      }],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /deviceId must be a non-empty string/);
    await writeFile(file, JSON.stringify({
      displays: [{
        id: 'living-room',
        tidbyt: { deviceId: 'living', installationId: { password: 'sekrit' } },
        sources: [source],
      }],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /must not contain password/);
    await writeFile(file, JSON.stringify({
      displays: [{
        id: 'living-room',
        tidbyt: { deviceId: 'living', installationId: ['living-room'] },
        sources: [source],
      }],
    }));
    await assert.rejects(() => loadDisplayConfigs({ configPath: file, env: {} }), /installationId must be a non-empty string/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default watch signals are real AbortSignals', async () => {
  let watchResult;
  const watchGate = new Promise((resolve) => { watchResult = resolve; });
  runWatch({
    readState: async () => ({ power: 'on', input: 'SONOS' }),
    publish: async () => watchResult('published'),
    sleep: () => new Promise(() => {}),
    logger: { log() {}, error(_time, message) { watchResult(message); } },
    pollMs: 1,
  });
  assert.equal(await watchGate, 'published');

  const controller = createDisplayController({
    id: 'bedroom',
    sources: [{ type: 'sonos', host: '10.6.6.6' }],
    tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bedroom', background: 'true' },
  }, {
    fetchImpl: async (url) => {
      if (String(url).includes('ZoneGroupTopology')) return new Response(soloGroup('10.6.6.6'));
      if (String(url).includes('GetTransportInfo') || !String(url).includes('GetPositionInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      return new Response('<TrackURI>x-rincon-stream:RINCON_A</TrackURI>');
    },
  });
  let controllerResult;
  const controllerGate = new Promise((resolve) => { controllerResult = resolve; });
  controller.watch({
    publish: async () => controllerResult('published'),
    sleep: () => new Promise(() => {}),
    logger: { log() {}, error(_time, message) { controllerResult(message); } },
  });
  assert.equal(await controllerGate, 'published');
  controller.close();
});

test('readLgOnce reports abort instead of a partial foreground snapshot', async () => {
  const ws = new EventEmitter();
  ws.readyState = 1;
  let foreground = false;
  ws.send = (raw, cb) => {
    const msg = JSON.parse(String(raw));
    if (String(msg.uri).includes('getForegroundAppInfo')) {
      foreground = true;
      if (typeof cb === 'function') cb();
      return;
    }
    let reply;
    if (msg.type === 'register') reply = { id: msg.id, type: 'registered' };
    else if (String(msg.uri).includes('tvpower')) reply = { id: msg.id, type: 'response', payload: { state: 'Active' } };
    else reply = { id: msg.id, type: 'response', payload: { settings: { pictureMode: 'cinema' } } };
    queueMicrotask(() => ws.emit('message', JSON.stringify(reply)));
    if (typeof cb === 'function') cb();
  };
  ws.terminate = () => { ws.readyState = 3; };
  ws.close = ws.terminate;
  const signal = new AbortController();
  const pending = readLgOnce({
    host: 'lg.test',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    signal: signal.signal,
    openSocket: async () => ws,
  });
  const started = Date.now();
  while (!foreground) {
    if (Date.now() - started > 1000) throw new Error('foreground request did not start');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  signal.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('the docs do not advertise Yamaha mute state', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const setup = readFileSync(new URL('../docs/SETUP.md', import.meta.url), 'utf8');
  assert.doesNotMatch(readme, /mute state/i);
  assert.doesNotMatch(setup, /mute state/i);
  assert.match(setup, /NetUSB\/Spotify Connect\/AirPlay Now Playing metadata/);
});

function lgPowerSocket(powerState) {
  const ws = fakeWs();
  const reply = ws.send;
  ws.send = (raw, cb) => {
    const msg = JSON.parse(String(raw));
    if (String(msg.uri).includes('tvpower')) {
      const payload = powerState === undefined ? {} : { state: powerState };
      queueMicrotask(() => ws.emit('message', JSON.stringify({
        id: msg.id, type: 'response', payload,
      })));
      if (typeof cb === 'function') cb();
      return;
    }
    return reply(raw, cb);
  };
  return ws;
}

function lgOnlyController(lgClient) {
  return createDisplayController({
    id: 'theater',
    sources: [{ type: 'lg', host: 'lg.test', clientKey: 'abcdefgh', certFingerprint: fingerprint }],
    tidbyt: { deviceId: 'theater', apiToken: 'tok', installationId: 'theater', background: 'true' },
  }, { lgClient });
}

test('missing or unrecognized LG power does not authorize standby', async () => {
  for (const powerState of [undefined, '', 'Warming']) {
    const client = new LgClient({
      host: 'lg.test',
      clientKey: 'abcdefgh',
      certFingerprint: fingerprint,
      log() {},
      openSocket: async () => lgPowerSocket(powerState),
    });
    assert.equal(await client.readVideoState(), null);
    client.close();
    const controller = lgOnlyController({
      close() {},
      async readVideoState() {
        return powerState ? { power: powerState } : null;
      },
    });
    await assert.rejects(controller.readState(), /lg unavailable/);
    controller.close();
  }
  assert.equal(lgPowerStatus('Power Off'), 'inactive');
  assert.equal(lgPowerStatus('Suspend'), 'inactive');
  for (const powerState of ['Power Off', 'Suspend']) {
    const client = new LgClient({
      host: 'lg.test',
      clientKey: 'abcdefgh',
      certFingerprint: fingerprint,
      log() {},
      openSocket: async () => lgPowerSocket(powerState),
    });
    assert.equal((await client.readVideoState()).power, powerState);
    client.close();
    const controller = lgOnlyController({
      close() {},
      async readVideoState() {
        return { power: powerState, dynamicRange: null, pictureMode: null, appId: null };
      },
    });
    assert.deepEqual(await controller.readState(), { power: 'standby' });
    controller.close();
  }
});

test('whenInputs without a yamaha source cannot authorize standby', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'avr-when-inputs-'));
  const file = path.join(dir, 'displays.json');
  try {
    await writeFile(file, JSON.stringify({
      displays: [{
        id: 'port',
        tidbyt: { deviceId: 'port', installationId: 'port' },
        sources: [{ type: 'sonos', host: '10.9.9.9', whenInputs: ['audio3'] }],
      }],
    }));
    await assert.rejects(
      () => loadDisplayConfigs({ configPath: file, env: { TIDBYT_API_TOKEN: 'tok' } }),
      /Display port source sonos cannot use whenInputs without a yamaha source/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  let fetches = 0;
  const controller = createDisplayController({
    id: 'port',
    sources: [{ type: 'sonos', host: '10.9.9.9', whenInputs: ['audio3'] }],
    tidbyt: { deviceId: 'port', apiToken: 'tok', installationId: 'port', background: 'true' },
  }, {
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('should not poll');
    },
  });
  await assert.rejects(controller.readState(), /sonos unavailable/);
  assert.equal(fetches, 0);
  controller.close();
  assert.equal(await resolveDisplayState([
    { source: 'sonos', active: false, unavailable: true },
  ]), null);
});

test('strict Sonos topology rejects empty, duplicate, and ambiguous coordinator data', async () => {
  async function strict(inner) {
    return resolveSonosCoordinator({
      host: '10.0.0.6',
      strict: true,
      fetchImpl: async () => new Response(zoneGroupResponse(inner)),
    });
  }
  const member = '<ZoneGroupMember UUID="RINCON_A" Location="http://10.0.0.6:1400/xml/device_description.xml" ZoneName="Room"/>';
  await assert.rejects(() => strict(`<ZoneGroup Coordinator="" ID="A">${member}</ZoneGroup>`), /could not be identified/);
  await assert.rejects(() => strict(`<ZoneGroup ID="A">${member}</ZoneGroup>`), /could not be identified/);
  await assert.rejects(
    () => strict(`<ZoneGroup Coordinator="RINCON_A" coordinator="RINCON_B">${member}</ZoneGroup>`),
    /malformed/,
  );
  await assert.rejects(
    () => strict(`<ZoneGroup Coordinator="RINCON_A"ID="A">${member}</ZoneGroup>`),
    /malformed/,
  );
  await assert.rejects(() => strict(`
    <ZoneGroup Coordinator="RINCON_A" ID="A">${member}</ZoneGroup>
    <ZoneGroup Coordinator="RINCON_B" ID="B">
      <ZoneGroupMember UUID="RINCON_B" Location="http://10.0.0.6:1400/xml/device_description.xml" ZoneName="Copy"/>
    </ZoneGroup>`), /could not be identified/);
  await assert.rejects(() => strict(`
    <ZoneGroup Coordinator="RINCON_A" ID="A">
      <ZoneGroupMember UUID="RINCON_A" Location="http://10.0.0.5:1400/xml/device_description.xml" ZoneName="Coord"/>
      <ZoneGroupMember UUID="RINCON_A" Location="http://10.0.0.6:1400/xml/device_description.xml" ZoneName="Mine"/>
    </ZoneGroup>`), /could not be identified/);
});

test('a cancelled LG reader does not wait, and a replacement controller stays armed', async () => {
  let releaseRegister;
  let terminated = 0;
  const shared = new EventEmitter();
  shared.readyState = 1;
  shared.terminate = () => { terminated += 1; shared.readyState = 3; };
  shared.close = shared.terminate;
  shared.send = (raw, cb) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'register') {
      releaseRegister = () => shared.emit('message', JSON.stringify({ id: msg.id, type: 'registered' }));
    } else {
      queueMicrotask(() => shared.emit('message', JSON.stringify({
        id: msg.id,
        type: 'response',
        payload: String(msg.uri).includes('tvpower')
          ? { state: 'Active' }
          : { settings: { pictureMode: 'cinema' } },
      })));
    }
    if (typeof cb === 'function') cb();
  };
  const client = new LgClient({
    host: 'lg.test',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    log() {},
    openSocket: async () => shared,
  });
  const cancel = new AbortController();
  const cancelled = client.readVideoState({ signal: cancel.signal });
  const kept = client.readVideoState();
  const waitStarted = Date.now();
  while (!releaseRegister) {
    if (Date.now() - waitStarted > 1000) throw new Error('registration did not start');
    await new Promise((resolve) => setImmediate(resolve));
  }
  const abortStarted = Date.now();
  cancel.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.ok(Date.now() - abortStarted < 300);
  assert.equal(terminated, 0);
  releaseRegister();
  assert.equal((await kept).power, 'Active');
  client.close();

  let releasePower;
  const hung = new EventEmitter();
  hung.readyState = 1;
  let powerTerminated = 0;
  hung.terminate = () => { powerTerminated += 1; hung.readyState = 3; };
  hung.close = hung.terminate;
  hung.send = (raw, cb) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'register') {
      queueMicrotask(() => hung.emit('message', JSON.stringify({ id: msg.id, type: 'registered' })));
    } else if (!releasePower) {
      releasePower = true;
    }
    if (typeof cb === 'function') cb();
  };
  const powerClient = new LgClient({
    host: 'lg.test',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    timeoutMs: 2000,
    log() {},
    openSocket: async () => hung,
  });
  const powerAbort = new AbortController();
  const powerRead = powerClient.readVideoState({ signal: powerAbort.signal });
  const powerStarted = Date.now();
  while (!releasePower) {
    if (Date.now() - powerStarted > 1000) throw new Error('power request did not start');
    await new Promise((resolve) => setImmediate(resolve));
  }
  powerAbort.abort();
  await assert.rejects(powerRead, { name: 'AbortError' });
  assert.equal(powerTerminated, 1);
  assert.ok(Date.now() - powerStarted < 1000);
  powerClient.close();

  let releaseFirst;
  const firstSocket = new EventEmitter();
  firstSocket.readyState = 1;
  firstSocket.send = () => {};
  firstSocket.terminate = () => { firstSocket.readyState = 3; };
  firstSocket.close = firstSocket.terminate;
  const replaced = new LgClient({
    host: 'lg.test',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    log() {},
    openSocket: () => new Promise((resolve) => { releaseFirst = resolve; }),
  });
  const firstAbort = new AbortController();
  const firstRead = replaced.readVideoState({ signal: firstAbort.signal });
  const armStarted = Date.now();
  while (!replaced.connectController) {
    if (Date.now() - armStarted > 1000) throw new Error('connect did not start');
    await new Promise((resolve) => setImmediate(resolve));
  }
  const firstController = replaced.connectController;
  firstAbort.abort();
  await assert.rejects(firstRead, { name: 'AbortError' });
  let releaseSecond;
  replaced.connect = () => new Promise((resolve) => { releaseSecond = resolve; });
  const secondAbort = new AbortController();
  const secondRead = replaced.readVideoState({ signal: secondAbort.signal });
  const secondStarted = Date.now();
  while (!releaseSecond || replaced.connectController === firstController) {
    if (Date.now() - secondStarted > 1000) throw new Error('replacement connect did not start');
    await new Promise((resolve) => setImmediate(resolve));
  }
  const secondController = replaced.connectController;
  releaseFirst(firstSocket);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(replaced.connectController, secondController);
  assert.equal(secondController.signal.aborted, false);
  secondAbort.abort();
  await assert.rejects(secondRead, { name: 'AbortError' });
  replaced.close();
});

test('Apple Music on Apple TV keeps its own ALAC rates when Sonos is also playing', async () => {
  const state = await resolveDisplayState([
    {
      source: 'appletv',
      active: true,
      playbackState: 'playing',
      selected: true,
      label: 'APPLE TV',
      nowPlaying: { track: 'So What', artist: 'Miles', album: '' },
      appleMusicPlaying: { track: 'So What', artist: 'Miles', album: '' },
      audio: { codec: 'ALAC', family: 'pcm', sampleRate: '48 KHZ', bitDepth: '24 BIT', bitrate: null },
      mrpAudio: { codec: 'ALAC', bitDepth: 24, sampleRate: 48000 },
      mrpAudioChecked: true,
    },
    {
      source: 'sonos',
      active: true,
      playbackState: 'playing',
      label: 'SPOTIFY',
      nowPlaying: { track: 'Other', artist: 'Ada', album: '' },
      audio: { codec: 'FLAC', family: 'orange', sampleRate: '96 KHZ', bitDepth: '24 BIT', bitrate: '1411 KBPS' },
    },
  ]);
  assert.equal(state.codec, 'ALAC');
  assert.equal(state.bitDepth, '24 BIT');
  assert.equal(state.sampleRate, '48 KHZ');
  assert.equal(state.nowPlaying.track, 'So What');
});

test('explicit Sonos opus, AC-3, and E-AC-3 streams are not labeled ALAC or FLAC', () => {
  const meta = (stream, protocol) =>
    `<item><r:streamInfo>${stream}</r:streamInfo><res protocolInfo="${protocol}"></res></item>`;
  const cases = [
    ['http-get:*:audio/opus:*', 'OPUS'],
    ['http-get:*:audio/ogg;codecs=opus:*', 'OPUS'],
    ['http-get:*:audio/ac3:*', 'DOLBY DD'],
    ['http-get:*:audio/vnd.dolby.dd-raw:*', 'DOLBY DD'],
    ['http-get:*:audio/eac3:*', 'DOLBY DD+'],
    ['http-get:*:audio/eac3-joc:*', 'DOLBY ATMOS'],
  ];
  for (const [protocol, codec] of cases) {
    const audio = inferSonosAudio({
      meta: meta('bd:24,sr:96000,c:2,l:1', protocol),
      trackUri: 'x-sonos-http:song.m4a?sid=204',
      service: 'APPLE MUSIC',
    });
    assert.equal(audio.codec, codec);
    assert.notEqual(audio.codec, 'ALAC');
    assert.notEqual(audio.codec, 'FLAC');
  }
  const suppressed = inferSonosAudio({
    meta: meta('bd:24,sr:96000,c:2,l:1', 'http-get:*:audio/flac;codecs=foo:*'),
    trackUri: 'song.flac',
    service: 'APPLE MUSIC',
  });
  assert.equal(suppressed.codec, null);
  assert.notEqual(suppressed.codec, 'ALAC');
  assert.notEqual(suppressed.codec, 'FLAC');
});

test('a Sonos hostname uses one resolved address for fetch, match, and subnet trust', async () => {
  const urls = [];
  await assert.rejects(() => resolveSonosCoordinator({
    host: 'multi.local',
    strict: true,
    lookupImpl: async () => [
      { address: '10.9.1.10', family: 4 },
      { address: '10.8.1.10', family: 4 },
    ],
    fetchImpl: async (url) => {
      urls.push(String(url));
      return new Response(zoneGroupResponse(`
        <ZoneGroup Coordinator="RINCON_A" ID="A">
          <ZoneGroupMember UUID="RINCON_A" Location="http://10.8.1.50:1400/xml/device_description.xml" ZoneName="Other"/>
          <ZoneGroupMember UUID="RINCON_B" Location="http://10.9.1.10:1400/xml/device_description.xml" ZoneName="Mine"/>
        </ZoneGroup>`));
    },
  }), /could not be identified/);
  assert.deepEqual(urls, ['http://10.9.1.10:1400/ZoneGroupTopology/Control']);

  assert.deepEqual(await resolveSonosCoordinator({
    host: 'multi.local',
    lookupImpl: async () => [
      { address: '10.9.1.10', family: 4 },
      { address: '192.168.9.9', family: 4 },
    ],
    fetchImpl: async (url) => {
      assert.equal(String(url), 'http://10.9.1.10:1400/ZoneGroupTopology/Control');
      return new Response(zoneGroupResponse(`
        <ZoneGroup Coordinator="RINCON_A" ID="A">
          <ZoneGroupMember UUID="RINCON_A" Location="http://10.9.1.20:1400/xml/device_description.xml" ZoneName="Left"/>
          <ZoneGroupMember UUID="RINCON_B" Location="http://10.9.1.10:1400/xml/device_description.xml" ZoneName="Mine"/>
        </ZoneGroup>`));
    },
  }), { host: '10.9.1.20', port: 1400, zoneName: 'Left' });
});

test('Sonos hostname lookup stops on abort and timeout without an unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  try {
    const signal = new AbortController();
    let rejectLate;
    const pending = resolveSonosCoordinator({
      host: 'speaker.local',
      strict: true,
      timeoutMs: 2000,
      signal: signal.signal,
      lookupImpl: () => new Promise((_resolve, reject) => { rejectLate = reject; }),
    });
    const started = Date.now();
    signal.abort();
    await assert.rejects(pending, /Sonos DNS lookup aborted/);
    assert.ok(Date.now() - started < 500);
    rejectLate(new Error('late dns failure'));
    await new Promise((resolve) => setTimeout(resolve, 30));

    const timed = resolveSonosCoordinator({
      host: 'speaker.local',
      strict: true,
      timeoutMs: 40,
      lookupImpl: () => new Promise(() => {}),
    });
    const timeoutStarted = Date.now();
    await assert.rejects(timed, /Sonos DNS lookup timed out/);
    assert.ok(Date.now() - timeoutStarted < 500);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('Sonos GetMediaInfo fills in a service the track URI could not name', async () => {
  const actions = [];
  const playing = await readSonosNowPlaying({
    host: '10.4.4.4',
    fetchImpl: async (_url, init) => {
      const action = init.headers.SOAPACTION;
      actions.push(action);
      if (action.includes('GetTransportInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      if (action.includes('GetPositionInfo')) {
        return new Response(`<TrackURI>x-rincon-queue:RINCON#0</TrackURI><TrackMetaData>${escapeXmlText('<DIDL-Lite><item><dc:title>Queue Title</dc:title></item></DIDL-Lite>')}</TrackMetaData>`);
      }
      if (action.includes('GetMediaInfo')) {
        return new Response('<CurrentURI>x-sonos-spotify:spotify%3atrack%3a1</CurrentURI>');
      }
      throw new Error(action);
    },
  });
  assert.equal(playing.service, 'SPOTIFY');
  assert.equal(playing.track, 'Queue Title');
  assert.equal(actions.filter(action => action.includes('GetMediaInfo')).length, 1);

  const skipped = [];
  const known = await readSonosNowPlaying({
    host: '10.4.4.4',
    fetchImpl: async (_url, init) => {
      const action = init.headers.SOAPACTION;
      skipped.push(action);
      if (action.includes('GetTransportInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      return new Response('<TrackURI>x-sonos-http:song.flac?sid=174</TrackURI>');
    },
  });
  assert.equal(known.service, 'TIDAL');
  assert.equal(skipped.some(action => action.includes('GetMediaInfo')), false);

  const failed = await readSonosNowPlaying({
    host: '10.4.4.4',
    fetchImpl: async (_url, init) => {
      const action = init.headers.SOAPACTION;
      if (action.includes('GetTransportInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      if (action.includes('GetMediaInfo')) return new Response('nope', { status: 500 });
      return new Response(`<TrackURI>x-rincon-queue:RINCON#0</TrackURI><TrackMetaData>${escapeXmlText('<DIDL-Lite><item><dc:title>Queue Title</dc:title></item></DIDL-Lite>')}</TrackMetaData>`);
    },
  });
  assert.equal(failed.service, 'SONOS');
  assert.equal(failed.track, 'Queue Title');

  const abort = new AbortController();
  let mediaStarted = false;
  const aborted = readSonosNowPlaying({
    host: '10.4.4.4',
    signal: abort.signal,
    fetchImpl: (_url, init) => {
      const action = init.headers.SOAPACTION;
      if (action.includes('GetTransportInfo')) {
        return Promise.resolve(new Response('<CurrentTransportState>PLAYING</CurrentTransportState>'));
      }
      if (action.includes('GetPositionInfo')) {
        return Promise.resolve(new Response('<TrackURI>x-rincon-queue:RINCON#0</TrackURI>'));
      }
      mediaStarted = true;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    },
  });
  const mediaWait = Date.now();
  while (!mediaStarted) {
    if (Date.now() - mediaWait > 1000) throw new Error('GetMediaInfo did not start');
    await new Promise((resolve) => setImmediate(resolve));
  }
  abort.abort();
  await assert.rejects(aborted, /GetMediaInfo aborted/);
});

test('bracketed IPv6 hosts are stored and validated without brackets', async (t) => {
  assert.equal(normalizeDeviceHost('[fd00::11]'), 'fd00::11');
  assert.equal(parsePinLgCertArgs(['[fd00::11]']).host, 'fd00::11');
  assert.equal(parsePinLgCertArgs(['--host', '[fd00::11]']).host, 'fd00::11');
  t.mock.method(https, 'request', (options) => {
    assert.equal(options.host, 'fd00::11');
    throw new Error('intercepted bracketed lg tls');
  });
  await assert.rejects(
    () => openSocket({ host: '[fd00::11]', certFingerprint: fingerprint }),
    /intercepted bracketed lg tls/,
  );

  const dir = mkdtempSync(path.join(tmpdir(), 'avr-ipv6-pair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  const ws = fakeWs();
  ws.send = (raw, cb) => {
    const msg = JSON.parse(String(raw));
    queueMicrotask(() => ws.emit('message', JSON.stringify({
      id: msg.id,
      type: 'registered',
      payload: { 'client-key': 'abcdefgh' },
    })));
    if (typeof cb === 'function') cb();
  };
  let openedHost;
  await pairLg({
    host: '[fd00::11]',
    envPath,
    certFingerprint: fingerprint,
    openSocket: async (opts) => {
      openedHost = opts.host;
      return ws;
    },
  });
  assert.equal(openedHost, 'fd00::11');
  assert.match(await readFile(envPath, 'utf8'), /^LG_TV_IP=fd00::11$/m);

  let probedHost;
  await pinLgCert({
    host: '[fd00::11]',
    envPath: path.join(dir, 'pin.env'),
    readFingerprint: async ({ host }) => {
      probedHost = host;
      return fingerprint;
    },
  });
  assert.equal(probedHost, 'fd00::11');

  const bridgePath = path.join(dir, 'bridge.mjs');
  await writeFile(bridgePath, `
    const host = process.argv[3];
    if (host.includes('[') || host.includes(']')) {
      console.log(JSON.stringify({ ok: false, code: 'usage' }));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, host, airplay: 'air', companion: 'comp' }));
  `);
  await pairAppleTv({
    host: '[fd00::11]',
    envPath: path.join(dir, 'atv.env'),
    bridgePath,
    pythonBin: process.execPath,
  });
  assert.match(await readFile(path.join(dir, 'atv.env'), 'utf8'), /^APPLE_TV_IP=fd00::11$/m);
});

test('tidbytClient rejects non-string device and installation ids', () => {
  assert.throws(() => tidbytClient({ deviceId: 17, apiToken: 'tok' }), /safe identifier/);
  assert.throws(() => tidbytClient({
    deviceId: 'dev',
    installationId: false,
    apiToken: 'tok',
  }), /safe identifier/);
});

test('Apple TV MRP bitrate is kept and resolved', async () => {
  const resolved = await resolveDisplayState([{
    source: 'appletv',
    active: true,
    playbackState: 'playing',
    selected: true,
    label: 'APPLE TV',
    audio: { codec: 'ALAC', family: 'pcm', sampleRate: '48 KHZ', bitDepth: '24 BIT', bitrate: '256 KBPS' },
  }]);
  assert.equal(resolved.bitrate, '256 KBPS');

  const controller = createDisplayController({
    id: 'theater',
    sources: [{ type: 'appletv', host: '10.8.8.8', airplayCredentials: 'cred' }],
    tidbyt: { deviceId: 'theater', apiToken: 'tok', installationId: 'theater', background: 'true' },
  }, {
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.pid = 42;
      child.kill = () => {};
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({
          ok: true,
          appId: 'com.apple.TVMusic',
          appName: 'Music',
          state: 'playing',
          track: 'So What',
          artist: 'Miles',
          album: 'Kind of Blue',
          audio: { codec: 'ALAC', bitDepth: 24, sampleRate: 48000, bitrate: 256000 },
        })}\n`);
        child.emit('close', 0);
      });
      return child;
    },
  });
  const state = await controller.readState({ oneShot: true });
  assert.equal(state.bitrate, '256 KBPS');
  assert.equal(state.codec, 'ALAC');
  controller.close();
});

test('strict Sonos topology rejects duplicate speaker matches within one group', async () => {
  await assert.rejects(() => resolveSonosCoordinator({
    host: '192.168.1.50',
    strict: true,
    fetchImpl: async () => new Response(zoneGroupResponse(`
      <ZoneGroup Coordinator="RINCON_COORD" ID="G1">
        <ZoneGroupMember UUID="RINCON_COORD" Location="http://192.168.1.10:1400/xml/device_description.xml" ZoneName="Coord"/>
        <ZoneGroupMember UUID="RINCON_DUP1" Location="http://192.168.1.50:1400/xml/device_description.xml" ZoneName="A"/>
        <ZoneGroupMember UUID="RINCON_DUP2" Location="http://192.168.1.50:1400/xml/device_description.xml" ZoneName="B"/>
      </ZoneGroup>`)),
  }), /could not be identified/);
});

test('Sonos GetMediaInfo with NOT_IMPLEMENTED preserves TrackMetaData audio', async () => {
  const playing = await readSonosNowPlaying({
    host: '192.168.1.20',
    fetchImpl: async (_url, init) => {
      const action = init.headers.SOAPACTION;
      if (action.includes('GetTransportInfo')) {
        return new Response('<s:Envelope><CurrentTransportState>PLAYING</CurrentTransportState></s:Envelope>');
      }
      if (action.includes('GetPositionInfo')) {
        return new Response('<s:Envelope>'
          + '<TrackURI>x-file-cifs://nas/track</TrackURI>'
          + '<TrackMetaData>'
          + '&lt;DIDL-Lite&gt;&lt;item&gt;'
          + '&lt;dc:title&gt;Windowlicker&lt;/dc:title&gt;'
          + '&lt;dc:creator&gt;Aphex Twin&lt;/dc:creator&gt;'
          + '&lt;res protocolInfo="http-get:*:audio/opus:*"&gt;x&lt;/res&gt;'
          + '&lt;r:streamInfo&gt;bd:0,sr:48000,c:2,l:0&lt;/r:streamInfo&gt;'
          + '&lt;/item&gt;&lt;/DIDL-Lite&gt;'
          + '</TrackMetaData></s:Envelope>');
      }
      if (action.includes('GetMediaInfo')) {
        return new Response('<s:Envelope>'
          + '<CurrentURI>x-sonos-vli:RINCON_1:2,spotify:track:123</CurrentURI>'
          + '<CurrentURIMetaData>NOT_IMPLEMENTED</CurrentURIMetaData>'
          + '</s:Envelope>');
      }
      throw new Error(`unexpected ${action}`);
    },
  });
  assert.equal(playing.service, 'SPOTIFY');
  assert.equal(playing.codec, 'OPUS');
  assert.equal(playing.sampleRate, '48 KHZ');
});

test('Apple Music excludes incompatible Apple TV MRP bit depth when Yamaha sets wire rate', async () => {
  const incompatible = await resolveDisplayState([
    {
      source: 'yamaha',
      active: true,
      powerAuthority: true,
      inputId: 'hdmi1',
      label: 'HDMI 1',
      audio: { codec: 'PCM', family: 'pcm', sampleRate: '48 KHZ', bitDepth: null, bitrate: null },
    },
    {
      source: 'appletv',
      active: true,
      playbackState: 'playing',
      selected: true,
      label: 'APPLE TV',
      nowPlaying: { track: 'Nights', artist: 'Frank Ocean', album: 'Blonde', appName: 'Music' },
      appleMusicPlaying: { track: 'Nights', artist: 'Frank Ocean', album: 'Blonde' },
      audio: { codec: 'ALAC', family: 'pcm', sampleRate: '44.1 KHZ', bitDepth: '16 BIT', bitrate: null },
      mrpAudio: { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 },
      mrpAudioChecked: true,
    },
  ]);
  assert.equal(incompatible.codec, 'ALAC');
  assert.equal(incompatible.sampleRate, '48 KHZ');
  assert.equal(incompatible.bitDepth, null);

  const yamahaDepthKept = await resolveDisplayState([
    {
      source: 'yamaha',
      active: true,
      powerAuthority: true,
      inputId: 'hdmi1',
      label: 'HDMI 1',
      audio: { codec: 'PCM', family: 'pcm', sampleRate: '48 KHZ', bitDepth: '24 BIT', bitrate: null },
    },
    {
      source: 'appletv',
      active: true,
      playbackState: 'playing',
      selected: true,
      label: 'APPLE TV',
      nowPlaying: { track: 'Nights', artist: 'Frank Ocean', album: 'Blonde', appName: 'Music' },
      appleMusicPlaying: { track: 'Nights', artist: 'Frank Ocean', album: 'Blonde' },
      audio: { codec: 'ALAC', family: 'pcm', sampleRate: '44.1 KHZ', bitDepth: '16 BIT', bitrate: null },
      mrpAudio: { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 },
      mrpAudioChecked: true,
    },
  ]);
  assert.equal(yamahaDepthKept.codec, 'ALAC');
  assert.equal(yamahaDepthKept.sampleRate, '48 KHZ');
  assert.equal(yamahaDepthKept.bitDepth, '24 BIT');
});

test('an already-aborted LG source read does not close another reader socket', async () => {
  let releasePower;
  const powerWait = new Promise(resolve => { releasePower = resolve; });
  const ws = fakeWs();
  ws.send = (raw, cb) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'register') {
      queueMicrotask(() => ws.emit('message', JSON.stringify({ id: msg.id, type: 'registered' })));
    } else if (String(msg.uri).includes('tvpower')) {
      powerWait.then(() => ws.emit('message', JSON.stringify({
        id: msg.id,
        type: 'response',
        payload: { state: 'Active' },
      })));
    } else if (String(msg.uri).includes('getSystemSettings')) {
      queueMicrotask(() => ws.emit('message', JSON.stringify({
        id: msg.id,
        type: 'response',
        payload: { settings: { pictureMode: 'cinema' } },
      })));
    }
    if (typeof cb === 'function') cb();
  };
  const lgClient = new LgClient({
    host: '192.168.1.30',
    clientKey: 'abcdefgh',
    certFingerprint: fingerprint,
    openSocket: async () => ws,
    log: () => {},
  });
  const source = createLgSource({ host: '192.168.1.30', clientKey: 'abcdefgh', certFingerprint: fingerprint }, { lgClient });
  const first = source.read({});
  await new Promise(resolve => setTimeout(resolve, 10));
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => source.read({ signal: aborted.signal }), { name: 'AbortError' });
  releasePower();
  const obs = await first;
  assert.equal(obs.active, true);
  assert.equal(obs.video, 'SDR');
  source.close();
});

test('LG picture-settings error preserves valid Suspend and Active power responses', async () => {
  const makeClient = (powerState) => {
    const ws = fakeWs();
    ws.send = (raw, cb) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'register') {
        queueMicrotask(() => ws.emit('message', JSON.stringify({ id: msg.id, type: 'registered' })));
      } else if (String(msg.uri).includes('tvpower')) {
        queueMicrotask(() => ws.emit('message', JSON.stringify({
          id: msg.id,
          type: 'response',
          payload: { state: powerState },
        })));
      } else if (String(msg.uri).includes('getSystemSettings')) {
        queueMicrotask(() => ws.emit('message', JSON.stringify({
          id: msg.id,
          type: 'error',
          error: '500 settings unavailable in standby',
        })));
      }
      if (typeof cb === 'function') cb();
    };
    return new LgClient({
      host: '192.168.1.31',
      clientKey: 'abcdefgh',
      certFingerprint: fingerprint,
      openSocket: async () => ws,
      log: () => {},
    });
  };

  const suspendClient = makeClient('Suspend');
  const suspendController = createDisplayController({
    id: 'tv-only',
    sources: [{ type: 'lg', host: '192.168.1.31', clientKey: 'abcdefgh', certFingerprint: fingerprint }],
    tidbyt: { deviceId: 'tvonly', apiToken: 'tok', installationId: 'tvonly', background: 'true' },
  }, { lgClient: suspendClient });
  assert.deepEqual(await suspendController.readState(), { power: 'standby' });
  suspendController.close();

  const activeClient = makeClient('Active');
  const activeState = await activeClient.readVideoState();
  assert.equal(activeState.power, 'Active');
  assert.equal(activeState.dynamicRange, null);
  activeClient.close();
});

test('missing Yamaha input does not satisfy wildcard whenInputs gates', async () => {
  const controller = createDisplayController({
    id: 'living',
    sources: [
      { type: 'yamaha', host: '192.168.1.40' },
      { type: 'appletv', host: '192.168.1.41', whenInputs: ['*'] },
    ],
    tidbyt: { deviceId: 'living', apiToken: 'tok', installationId: 'living', background: 'true' },
  }, {
    fetchImpl: async (url) => {
      if (String(url).includes('main/getStatus')) {
        return new Response(JSON.stringify({ response_code: 0, power: 'on', input: '' }));
      }
      if (String(url).includes('main/getSignalInfo')) {
        return new Response(JSON.stringify({ response_code: 0, audio: { error: 0, format: 'PCM', fs: '48 kHz' } }));
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const state = await controller.readState();
  assert.equal(state.power, 'on');
  assert.equal(state.input, 'INPUT');
  assert.equal(state.mediaUnavailable, undefined);
  controller.close();
});

test('explicit PCM and LPCM codecs in MP4 containers keep PCM and bit depth', () => {
  for (const codec of ['pcm', 'lpcm']) {
    const meta = `<DIDL-Lite><item>`
      + `<res protocolInfo='http-get:*:audio/mp4;codecs="${codec}":*'>x</res>`
      + `<r:streamInfo>bd:24,sr:48000,c:2,l:1</r:streamInfo>`
      + `</item></DIDL-Lite>`;
    const audio = inferSonosAudio({ meta, trackUri: 'x-sonos-http:song', service: 'APPLE MUSIC' });
    assert.equal(audio.codec, 'PCM');
    assert.equal(audio.family, 'pcm');
    assert.equal(audio.bitDepth, '24 BIT');
    assert.equal(audio.sampleRate, '48 KHZ');
  }
});

test('Apple Music falls back to Yamaha bit depth when higher-priority Apple TV rate is incompatible', async () => {
  const resolved = await resolveDisplayState([
    {
      source: 'yamaha',
      active: true,
      powerAuthority: true,
      inputId: 'hdmi1',
      label: 'HDMI 1',
      audio: { codec: 'PCM', family: 'pcm', sampleRate: '48 KHZ', bitDepth: '24 BIT', bitrate: null },
    },
    {
      source: 'appletv',
      active: true,
      playbackState: 'playing',
      selected: true,
      label: 'APPLE TV',
      nowPlaying: { track: 'Nights', artist: 'Frank Ocean', album: 'Blonde', appName: 'Music' },
      appleMusicPlaying: { track: 'Nights', artist: 'Frank Ocean', album: 'Blonde' },
      audio: { codec: 'ALAC', family: 'pcm', sampleRate: '44.1 KHZ', bitDepth: '16 BIT', bitrate: null },
      mrpAudio: { codec: 'ALAC', bitDepth: 16, sampleRate: 44100 },
      mrpAudioChecked: true,
    },
  ], {
    priority: { bitDepth: ['appletv', 'yamaha'] },
  });
  assert.equal(resolved.codec, 'ALAC');
  assert.equal(resolved.sampleRate, '48 KHZ');
  assert.equal(resolved.bitDepth, '24 BIT');
});

test('Sonos Apple Music track ids feed album-level lossless badges', async () => {
  const encoded = 'x-sonos-http:song%3a300865220.unknown?sid=204&flags=0&sn=3';
  const decoded = 'x-sonos-http:song:300865220.unknown?sid=204&flags=0&sn=3';
  assert.equal(extractAppleMusicTrackId(encoded), '300865220');
  assert.equal(extractAppleMusicTrackId(decoded), '300865220');
  assert.equal(extractAppleMusicTrackId('x-sonos-http:song%3a300865220.mp3?sid=12'), null);
  assert.equal(extractAppleMusicTrackId('x-sonos-spotify:spotify%3atrack%3aabc?sid=12'), null);
  assert.equal(extractAppleMusicTrackId('x-sonos-airplay:1'), null);
  assert.equal(extractAppleMusicTrackId('x-rincon-airplay:name'), null);
  assert.equal(extractAppleMusicTrackId('x-sonos-http:song%3a.unknown?sid=204'), null);
  assert.equal(extractAppleMusicTrackId('x-sonos-http:song%3a12ab.unknown?sid=204'), null);
  assert.equal(extractAppleMusicTrackId(`x-sonos-http:song%3a${'9'.repeat(21)}.unknown?sid=204`), null);
  assert.equal(extractAppleMusicTrackId(''), null);
  assert.equal(extractAppleMusicTrackId(null), null);

  const didl = '<DIDL-Lite><item>'
    + '<dc:title>So What</dc:title><dc:creator>Miles Davis</dc:creator><upnp:album>Kind of Blue</upnp:album>'
    + '<res protocolInfo="sonos.com-http:*:application/octet-stream:*">x</res>'
    + '</item></DIDL-Lite>';
  const positionXml = `<TrackURI>${escapeXmlText(encoded)}</TrackURI><TrackMetaData>${escapeXmlText(didl)}</TrackMetaData>`;
  const parsed = parseSonosPosition(positionXml);
  assert.equal(parsed.appleMusicTrackId, '300865220');
  assert.equal(parsed.service, 'APPLE MUSIC');
  assert.equal(parsed.codec, null);
  assert.equal(parsed.track, 'So What');
  assert.deepEqual(trackFromPositionXml(positionXml), {
    track: 'So What',
    artist: 'Miles Davis',
    album: 'Kind of Blue',
  });

  const playing = await readSonosNowPlaying({
    host: '10.8.8.20',
    followCoordinator: false,
    fetchImpl: async (_url, init) => {
      const body = String(init?.body || '');
      if (body.includes('GetTransportInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      if (body.includes('GetPositionInfo')) return new Response(positionXml);
      throw new Error(`unexpected ${body.slice(0, 40)}`);
    },
  });
  assert.equal(playing.appleMusicTrackId, '300865220');
  assert.equal(playing.service, 'APPLE MUSIC');

  const libraryUri = 'x-sonos-http:library-track.unknown';
  const libraryXml = `<TrackURI>${libraryUri}</TrackURI><TrackMetaData>${escapeXmlText(didl)}</TrackMetaData>`;
  assert.equal(parseSonosPosition(libraryXml).appleMusicTrackId, undefined);
  const fromMediaInfo = await readSonosNowPlaying({
    host: '10.8.8.21',
    followCoordinator: false,
    fetchImpl: async (_url, init) => {
      const body = String(init?.body || '');
      if (body.includes('GetTransportInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      if (body.includes('GetPositionInfo')) return new Response(libraryXml);
      if (body.includes('GetMediaInfo')) {
        return new Response(`<CurrentURI>${escapeXmlText(encoded)}</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>`);
      }
      throw new Error(`unexpected ${body.slice(0, 40)}`);
    },
  });
  assert.equal(fromMediaInfo.service, 'APPLE MUSIC');
  assert.equal(fromMediaInfo.appleMusicTrackId, '300865220');
  assert.equal(fromMediaInfo.track, 'So What');

  const html = (value) => `<script id="serialized-server-data">${JSON.stringify(value)}</script>`;
  const albumPage = (trackId = '300865220') => html([
    {
      contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
      audioBadges: { lossless: true, hiResLossless: false },
    },
    { contentDescriptor: { kind: 'song', identifiers: { storeAdamID: trackId } }, title: 'So What' },
  ]);
  const badges = { dolbyAtmos: false, lossless: true, hiResLossless: false };
  assert.equal(parseAppleMusicBadges(albumPage(), '300865220'), null);
  assert.deepEqual(parseAppleMusicBadges(albumPage(), '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), badges);
  assert.equal(parseAppleMusicBadges(albumPage('999'), '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), null);
  assert.equal(parseAppleMusicBadges(albumPage(), '300865220', {
    allowAlbumFallback: true,
    albumId: '111',
  }), null);
  assert.equal(parseAppleMusicBadges(albumPage(), '300865220', { allowAlbumFallback: true }), null);
  const prominent = html({
    prominentItemIdentifier: '300865220',
    contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
    audioBadges: { lossless: true, hiResLossless: false },
  });
  assert.equal(parseAppleMusicBadges(prominent, '300865220'), null);
  assert.deepEqual(parseAppleMusicBadges(prominent, '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), badges);
  const mixed = html([
    {
      contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
      audioBadges: { lossless: true, hiResLossless: false },
    },
    {
      id: '300865220',
      audioBadges: { lossless: false, hiResLossless: true },
    },
  ]);
  assert.deepEqual(parseAppleMusicBadges(mixed, '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), { dolbyAtmos: false, lossless: false, hiResLossless: true });

  const page = albumPage();
  const goodTrack = {
    wrapperType: 'track',
    kind: 'song',
    trackId: 300865220,
    collectionId: 300865074,
    trackName: 'So What',
    artistName: 'Miles Davis',
    collectionName: 'Kind of Blue',
    trackViewUrl: 'https://music.apple.com/us/album/so-what/300865074?i=300865220&uo=4',
  };
  const input = { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue', trackId: '300865220' };
  const seen = [];
  const lookup = createAppleMusicLookup({
    fetchImpl: async (url, init) => {
      const href = String(url);
      seen.push(href);
      assert.equal(init.redirect, 'error');
      if (href.includes('/lookup?')) {
        assert.equal(new URL(href).searchParams.get('id'), '300865220');
        return new Response(JSON.stringify({ results: [goodTrack] }));
      }
      if (href.includes('/search?')) throw new Error('search should not run when lookup matches');
      assert.equal(new URL(href).hostname, 'music.apple.com');
      return new Response(page);
    },
  });
  assert.equal(await lookup.lookup(input, { allowAlbumFallback: false }), null);
  assert.equal(await lookup.lookup(input, { allowAlbumFallback: false }), null);
  assert.deepEqual(await lookup.lookup(input, { allowAlbumFallback: true }), badges);
  assert.deepEqual(await lookup.lookup(input, { allowAlbumFallback: true }), badges);
  assert.deepEqual(seen, [
    'https://itunes.apple.com/lookup?id=300865220&country=US',
    goodTrack.trackViewUrl,
    'https://itunes.apple.com/lookup?id=300865220&country=US',
    goodTrack.trackViewUrl,
  ]);

  const fallbackSeen = [];
  const fallbackLookup = createAppleMusicLookup({
    fetchImpl: async (url) => {
      const href = String(url);
      fallbackSeen.push(href);
      if (href.includes('/lookup?')) return new Response(JSON.stringify({ results: [] }));
      if (href.includes('/search?')) return new Response(JSON.stringify({ results: [goodTrack] }));
      return new Response(page);
    },
  });
  assert.deepEqual(await fallbackLookup.lookup(input, { allowAlbumFallback: true }), badges);
  assert.match(fallbackSeen[0], /\/lookup\?/);
  assert.match(fallbackSeen[1], /\/search\?/);
  assert.equal(fallbackSeen[2], goodTrack.trackViewUrl);

  const unsafe = [];
  const unsafeLookup = createAppleMusicLookup({
    fetchImpl: async (url) => {
      unsafe.push(String(url));
      if (String(url).includes('/lookup')) throw new Error('unsafe track id must not be interpolated');
      return new Response(JSON.stringify({ results: [] }));
    },
  });
  assert.equal(await unsafeLookup.lookup({ ...input, trackId: '300865220&country=JP' }), null);
  assert.equal(unsafe.some(url => url.includes('/lookup')), false);

  let armed = true;
  let abortCalls = 0;
  const abortLookup = createAppleMusicLookup({
    fetchImpl: (url, init) => {
      abortCalls += 1;
      if (armed) {
        return new Promise((_resolve, reject) => {
          const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (init.signal?.aborted) fail();
          else init.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      if (String(url).includes('/lookup?')) return Promise.resolve(new Response(JSON.stringify({ results: [goodTrack] })));
      return Promise.resolve(new Response(page));
    },
  });
  const controller = new AbortController();
  const pending = abortLookup.lookup(input, { signal: controller.signal, allowAlbumFallback: true });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const callsAfterAbort = abortCalls;
  armed = false;
  assert.deepEqual(await abortLookup.lookup(input, { allowAlbumFallback: true }), badges);
  assert.ok(abortCalls > callsAfterAbort);
});

function appleMusicPositionXml({
  protocol = 'sonos.com-http:*:application/octet-stream:*',
  streamInfo = '',
  trackUri = 'x-sonos-http:song%3a300865220.unknown?sid=204&flags=0&sn=3',
} = {}) {
  const inner = '<DIDL-Lite><item>'
    + '<dc:title>So What</dc:title><dc:creator>Miles Davis</dc:creator><upnp:album>Kind of Blue</upnp:album>'
    + `<res protocolInfo="${protocol}">x</res>`
    + (streamInfo ? `<r:streamInfo>${streamInfo}</r:streamInfo>` : '')
    + '</item></DIDL-Lite>';
  return `<TrackURI>${escapeXmlText(trackUri)}</TrackURI><TrackMetaData>${escapeXmlText(inner)}</TrackMetaData>`;
}

async function readSonosAppleDisplay({
  host = '10.8.8.40',
  position,
  badges = { dolbyAtmos: false, lossless: true, hiResLossless: false },
  yamaha = null,
}) {
  const calls = [];
  const sources = [{ type: 'sonos', host }];
  if (yamaha) sources.unshift({ type: 'yamaha', host: '10.8.8.30' });
  const display = createDisplayController({
    id: yamaha ? 'living-room' : 'bedroom',
    sources,
    tidbyt: { deviceId: 'dev', apiToken: 'tok', installationId: 'room', background: 'true' },
  }, {
    appleMusicLookup: {
      async lookup(input, options) {
        calls.push({ input, options });
        return badges;
      },
    },
    fetchImpl: async (url, init) => {
      const href = String(url);
      if (href.includes('YamahaExtendedControl')) {
        if (href.includes('getStatus')) {
          return new Response(JSON.stringify({
            response_code: 0,
            power: 'on',
            input: yamaha.input || 'audio3',
            input_text: yamaha.label || 'AUDIO3',
          }));
        }
        if (href.includes('getSignalInfo')) {
          return new Response(JSON.stringify({ response_code: 0, audio: yamaha.audio }));
        }
        return new Response(JSON.stringify({ response_code: 0, playback: 'stop' }));
      }
      if (href.includes('ZoneGroupTopology')) return new Response(soloGroup(host, 'Bedroom'));
      const body = String(init?.body || '');
      if (body.includes('GetTransportInfo')) {
        return new Response('<CurrentTransportState>PLAYING</CurrentTransportState>');
      }
      if (body.includes('GetPositionInfo')) return new Response(position);
      if (body.includes('GetMediaInfo')) return new Response('<CurrentURI></CurrentURI>');
      throw new Error(`unexpected ${href}`);
    },
  });
  try {
    return { state: await display.readState(), calls };
  } finally {
    display.close();
  }
}

test('Sonos Apple Music lossless shows ALAC without disturbing other wires', async () => {
  const lossless = await readSonosAppleDisplay({ position: appleMusicPositionXml() });
  assert.equal(lossless.state.input, 'APPLE MUSIC');
  assert.equal(lossless.state.codec, 'ALAC');
  assert.equal(lossless.state.family, 'pcm');
  assert.equal(lossless.state.bitDepth, null);
  assert.equal(lossless.state.sampleRate, null);
  assert.equal(lossless.state.appleMusicPlaying, undefined);
  assert.equal(lossless.calls.length, 1);
  assert.equal(lossless.calls[0].options.allowAlbumFallback, true);
  assert.deepEqual(lossless.calls[0].input, {
    track: 'So What',
    artist: 'Miles Davis',
    album: 'Kind of Blue',
    trackId: '300865220',
  });

  const hiRes = await readSonosAppleDisplay({
    host: '10.8.8.41',
    position: appleMusicPositionXml(),
    badges: { dolbyAtmos: false, lossless: false, hiResLossless: true },
  });
  assert.equal(hiRes.state.codec, 'ALAC');
  assert.equal(hiRes.state.family, 'pcm');
  assert.equal(hiRes.state.bitDepth, null);
  assert.equal(hiRes.state.sampleRate, null);

  const lossy = await readSonosAppleDisplay({
    host: '10.8.8.42',
    position: appleMusicPositionXml(),
    badges: { dolbyAtmos: false, lossless: false, hiResLossless: false },
  });
  assert.equal(lossy.calls.length, 1);
  assert.equal(lossy.state.codec, null);
  assert.equal(lossy.state.family, 'other');
  assert.equal(lossy.state.appleMusicPlaying, undefined);

  const streamed = await readSonosAppleDisplay({
    host: '10.8.8.43',
    position: appleMusicPositionXml({ streamInfo: 'bd:24,sr:96000,c:2,l:1' }),
  });
  assert.equal(streamed.calls.length, 0);
  assert.equal(streamed.state.codec, 'ALAC');
  assert.equal(streamed.state.bitDepth, '24 BIT');
  assert.equal(streamed.state.sampleRate, '96 KHZ');

  const aac = await readSonosAppleDisplay({
    host: '10.8.8.44',
    position: appleMusicPositionXml({ protocol: 'sonos.com-http:*:audio/aac:*' }),
  });
  assert.equal(aac.calls.length, 0);
  assert.equal(aac.state.codec, 'AAC');
  assert.equal(aac.state.family, 'orange');

  const analog = await readSonosAppleDisplay({
    host: '10.8.8.45',
    position: appleMusicPositionXml(),
    yamaha: { audio: { format: 'ANALOG' } },
  });
  assert.equal(analog.calls.length, 0);
  assert.equal(analog.state.codec, 'ANALOG');
  assert.equal(analog.state.family, 'orange');
  assert.equal(analog.state.appleMusicPlaying, undefined);

  const pcm = await readSonosAppleDisplay({
    host: '10.8.8.46',
    position: appleMusicPositionXml(),
    yamaha: { audio: { format: 'PCM', fs: '44.1 kHz' } },
  });
  assert.equal(pcm.calls.length, 1);
  assert.equal(pcm.calls[0].options.allowAlbumFallback, true);
  assert.equal(pcm.state.codec, 'ALAC');
  assert.equal(pcm.state.family, 'pcm');
  assert.equal(pcm.state.sampleRate, '44.1 KHZ');
  assert.equal(pcm.state.bitDepth, null);
  assert.equal(pcm.state.appleMusicPlaying, undefined);

  const flac = await readSonosAppleDisplay({
    host: '10.8.8.47',
    position: appleMusicPositionXml(),
    yamaha: { input: 'hdmi1', label: 'HDMI1', audio: { format: 'FLAC', fs: '96 kHz' } },
  });
  assert.equal(flac.calls.length, 0);
  assert.equal(flac.state.codec, 'FLAC');

  const atmos = await readSonosAppleDisplay({
    host: '10.8.8.48',
    position: appleMusicPositionXml(),
    yamaha: { input: 'hdmi1', label: 'HDMI1', audio: { format: 'DOLBY ATMOS' } },
  });
  assert.equal(atmos.calls.length, 0);
  assert.equal(atmos.state.codec, 'DOLBY ATMOS');
  assert.equal(atmos.state.family, 'atmos');
});

test('title-only or wildcard Sonos TrackMetaData falls back to CurrentURIMetaData for audio details', async () => {
  for (const trackMetaInner of [
    '<dc:title>Morning Show</dc:title>',
    '<dc:title>Morning Show</dc:title><res protocolInfo="http-get:*:*:*">x</res>',
  ]) {
    const encodedTrackMeta = trackMetaInner.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const playing = await readSonosNowPlaying({
      host: '192.168.1.21',
      fetchImpl: async (_url, init) => {
        const action = init.headers.SOAPACTION;
        if (action.includes('GetTransportInfo')) {
          return new Response('<s:Envelope><CurrentTransportState>PLAYING</CurrentTransportState></s:Envelope>');
        }
        if (action.includes('GetPositionInfo')) {
          return new Response('<s:Envelope>'
            + '<TrackURI>x-file-cifs://nas/stream</TrackURI>'
            + '<TrackMetaData>'
            + `&lt;DIDL-Lite&gt;&lt;item&gt;${encodedTrackMeta}&lt;/item&gt;&lt;/DIDL-Lite&gt;`
            + '</TrackMetaData></s:Envelope>');
        }
        if (action.includes('GetMediaInfo')) {
          return new Response('<s:Envelope>'
            + '<CurrentURI>x-sonosapi-stream:s12345?sid=254</CurrentURI>'
            + '<CurrentURIMetaData>'
            + '&lt;DIDL-Lite&gt;&lt;item&gt;'
            + '&lt;res protocolInfo="http-get:*:audio/opus:*"&gt;x&lt;/res&gt;'
            + '&lt;r:streamInfo&gt;bd:0,sr:48000,c:2,l:0&lt;/r:streamInfo&gt;'
            + '&lt;/item&gt;&lt;/DIDL-Lite&gt;'
            + '</CurrentURIMetaData></s:Envelope>');
        }
        throw new Error(`unexpected ${action}`);
      },
    });
    assert.equal(playing.track, 'Morning Show');
    assert.equal(playing.service, 'RADIO');
    assert.equal(playing.codec, 'OPUS');
    assert.equal(playing.sampleRate, '48 KHZ');
  }
});

test('explicitly lossy Sonos l:0 vetoes Apple Music catalog lookup on standalone and Yamaha PCM', async () => {
  const lossyPos = '<s:Envelope>'
    + '<TrackURI>x-sonos-http:song%3a300865220.unknown?sid=204&amp;flags=0&amp;sn=3</TrackURI>'
    + '<TrackMetaData>'
    + '&lt;DIDL-Lite&gt;&lt;item&gt;'
    + '&lt;dc:title&gt;So What&lt;/dc:title&gt;'
    + '&lt;dc:creator&gt;Miles Davis&lt;/dc:creator&gt;'
    + '&lt;upnp:album&gt;Kind of Blue&lt;/upnp:album&gt;'
    + '&lt;r:streamInfo&gt;l:0&lt;/r:streamInfo&gt;'
    + '&lt;/item&gt;&lt;/DIDL-Lite&gt;'
    + '</TrackMetaData></s:Envelope>';
  const parsed = parseSonosPosition(lossyPos);
  assert.equal(parsed.lossy, true);
  assert.equal(parsed.codec, null);

  let lookupCalls = 0;
  const appleMusicLookup = {
    async lookup() {
      lookupCalls += 1;
      return { dolbyAtmos: false, lossless: true, hiResLossless: false };
    },
  };
  const standalone = await resolveDisplayState([{
    source: 'sonos',
    active: true,
    playbackState: 'playing',
    label: 'APPLE MUSIC',
    lossy: true,
    nowPlaying: { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' },
    appleMusicPlaying: { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue', trackId: '300865220' },
    audio: { codec: null, family: 'other', sampleRate: null, bitDepth: null, bitrate: null },
  }], { appleMusicLookup });
  assert.equal(lookupCalls, 0);
  assert.equal(standalone.codec, null);

  const yamahaPcm = await resolveDisplayState([
    {
      source: 'yamaha',
      active: true,
      powerAuthority: true,
      inputId: 'audio3',
      label: 'AUDIO3',
      audio: { codec: 'PCM', family: 'pcm', sampleRate: '44.1 KHZ', bitDepth: null, bitrate: null },
    },
    {
      source: 'sonos',
      active: true,
      playbackState: 'playing',
      label: 'APPLE MUSIC',
      lossy: true,
      nowPlaying: { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue' },
      appleMusicPlaying: { track: 'So What', artist: 'Miles Davis', album: 'Kind of Blue', trackId: '300865220' },
      audio: { codec: null, family: 'other', sampleRate: null, bitDepth: null, bitrate: null },
    },
  ], { appleMusicLookup });
  assert.equal(lookupCalls, 0);
  assert.equal(yamahaPcm.codec, 'PCM');
});

test('album badge fallback rejects unrelated artist entities with the same id', () => {
  const artistCollision = `<script id="serialized-server-data">${JSON.stringify({
    header: {
      contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
      audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
    },
    artist: {
      type: 'artists',
      id: '300865220',
    },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(artistCollision, '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), null);

  const strayProminent = `<script id="serialized-server-data">${JSON.stringify({
    header: {
      contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
      audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
    },
    unrelated: {
      prominentItemIdentifier: '300865220',
    },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(strayProminent, '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), null);

  const albumProminent = `<script id="serialized-server-data">${JSON.stringify({
    intent: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
    prominentItemIdentifier: '300865220',
    header: {
      contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
      audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
    },
  })}</script>`;
  assert.deepEqual(parseAppleMusicBadges(albumProminent, '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), { dolbyAtmos: false, lossless: true, hiResLossless: false });
});

test('Apple Music search fallback filters to supplied trackId and direct lookup accepts integer ids and punctuation titles', async () => {
  const urls = [];
  const lookup = createAppleMusicLookup({
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (String(url).includes('/lookup?id=200')) {
        return new Response(JSON.stringify({ resultCount: 0, results: [] }));
      }
      if (String(url).includes('/search?')) {
        return new Response(JSON.stringify({
          resultCount: 1,
          results: [{
            wrapperType: 'track',
            kind: 'song',
            trackId: 201,
            collectionId: 900,
            trackName: 'So What',
            artistName: 'Miles Davis',
            collectionName: 'Kind of Blue',
            trackViewUrl: 'https://music.apple.com/us/album/so-what/900?i=201',
          }],
        }));
      }
      if (String(url).includes('/lookup?id=300865220')) {
        return new Response(JSON.stringify({
          resultCount: 1,
          results: [{
            wrapperType: 'track',
            kind: 'song',
            trackId: 300865220,
            collectionId: 300865074,
            trackName: '???',
            artistName: 'Miles Davis',
            trackViewUrl: 'https://music.apple.com/us/album/so-what/300865074?i=300865220',
          }],
        }));
      }
      if (String(url).includes('music.apple.com/us/album/so-what/300865074')) {
        return new Response(`<script id="serialized-server-data">${JSON.stringify({
          header: {
            contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
            audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
          },
          track: {
            itemKind: 'trackLockup',
            contentDescriptor: { kind: 'song', identifiers: { storeAdamID: '300865220' } },
          },
        })}</script>`);
      }
      throw new Error(`unexpected ${url}`);
    },
  });

  // Track 200 misses /lookup and /search only has 201 -> must NOT cache 201 under 200.
  assert.equal(await lookup.lookup({
    track: 'So What',
    artist: 'Miles Davis',
    album: 'Kind of Blue',
    trackId: '200',
  }, { allowAlbumFallback: true }), null);

  // Integer trackId + punctuation-only title still uses /lookup directly.
  assert.deepEqual(await lookup.lookup({
    track: '???',
    artist: '',
    album: '',
    trackId: 300865220,
  }, { allowAlbumFallback: true }), { dolbyAtmos: false, lossless: true, hiResLossless: false });
  assert.ok(urls.some(u => u.includes('/lookup?id=300865220')));
});

test('extractAppleMusicTrackId decodes percent-encoded digits and rejects truncated or nested ids', () => {
  assert.equal(
    extractAppleMusicTrackId('x-sonos-http:song%3a12%33.unknown?sid=204&flags=0'),
    '123',
  );
  assert.equal(
    extractAppleMusicTrackId('x-sonos-http:song%3a12%ZZ.unknown?sid=204&flags=0'),
    null,
  );
  assert.equal(
    extractAppleMusicTrackId('x-sonosapi-radio:station?sid=204&context=x-sonos-http%3Asong%3A123.unknown'),
    null,
  );
});

test('generic audio/mp4 TrackMetaData preserves l:0 from CurrentURIMetaData', async () => {
  const playing = await readSonosNowPlaying({
    host: '192.168.1.22',
    fetchImpl: async (_url, init) => {
      const action = init.headers.SOAPACTION;
      if (action.includes('GetTransportInfo')) {
        return new Response('<s:Envelope><CurrentTransportState>PLAYING</CurrentTransportState></s:Envelope>');
      }
      if (action.includes('GetPositionInfo')) {
        return new Response('<s:Envelope>'
          + '<TrackURI>x-file-cifs://nas/track.m4a</TrackURI>'
          + '<TrackMetaData>'
          + '&lt;DIDL-Lite&gt;&lt;item&gt;'
          + '&lt;dc:title&gt;So What&lt;/dc:title&gt;'
          + '&lt;dc:creator&gt;Miles Davis&lt;/dc:creator&gt;'
          + '&lt;res protocolInfo="http-get:*:audio/mp4:*"&gt;x&lt;/res&gt;'
          + '&lt;/item&gt;&lt;/DIDL-Lite&gt;'
          + '</TrackMetaData></s:Envelope>');
      }
      if (action.includes('GetMediaInfo')) {
        return new Response('<s:Envelope>'
          + '<CurrentURI>x-sonos-http:song%3a300865220.unknown?sid=204</CurrentURI>'
          + '<CurrentURIMetaData>'
          + '&lt;DIDL-Lite&gt;&lt;item&gt;&lt;r:streamInfo&gt;l:0&lt;/r:streamInfo&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;'
          + '</CurrentURIMetaData></s:Envelope>');
      }
      throw new Error(`unexpected ${action}`);
    },
  });
  assert.equal(playing.service, 'APPLE MUSIC');
  assert.equal(playing.lossy, true);
  assert.equal(playing.codec, null);
});

test('artist entities cannot authorize track-level or album-prominent Apple Music badges', () => {
  const artistBadges = `<script id="serialized-server-data">${JSON.stringify({
    type: 'artists',
    id: '300865220',
    audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(artistBadges, '300865220'), null);
  assert.equal(parseAppleMusicBadges(artistBadges, '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), null);

  const artistProminent = `<script id="serialized-server-data">${JSON.stringify({
    artist: {
      type: 'artists',
      id: '300865074',
      prominentItemIdentifier: '300865220',
    },
    album: {
      contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '300865074' } },
      audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
    },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(artistProminent, '300865220', {
    allowAlbumFallback: true,
    albumId: '300865074',
  }), null);

  const albumPlayParams = `<script id="serialized-server-data">${JSON.stringify({
    playParams: { id: '17', kind: 'album' },
    audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(albumPlayParams, '17'), null);

  const attrArtist = `<script id="serialized-server-data">${JSON.stringify({
    attributes: { contentDescriptor: { kind: 'artist', identifiers: { storeAdamID: '17' } } },
    audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(attrArtist, '17'), null);

  const artistWithChildAlbum = `<script id="serialized-server-data">${JSON.stringify({
    type: 'artists',
    prominentItemIdentifier: '17',
    album: {
      contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '99' } },
      audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
    },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(artistWithChildAlbum, '17', {
    allowAlbumFallback: true,
    albumId: '99',
  }), null);

  const artistAttrProminent = `<script id="serialized-server-data">${JSON.stringify({
    type: 'artists',
    attributes: {
      prominentItemIdentifier: '17',
      album: {
        contentDescriptor: { kind: 'album', identifiers: { storeAdamID: '99' } },
        audioBadges: { lossless: true, hiResLossless: false, dolbyAtmos: false },
      },
    },
  })}</script>`;
  assert.equal(parseAppleMusicBadges(artistAttrProminent, '17', {
    allowAlbumFallback: true,
    albumId: '99',
  }), null);
});

test('Apple Music TrackURI without TrackMetaData audio checks same-track CurrentURIMetaData for l:0', async () => {
  const uri = 'x-sonos-http:song%3a300865220.unknown?sid=204&flags=0&sn=3';
  const controller = createDisplayController({
    id: 'bedroom',
    sources: [{ type: 'sonos', host: '192.168.1.23' }],
    tidbyt: { deviceId: 'bed', apiToken: 'tok', installationId: 'bed', background: 'true' },
  }, {
    appleMusicLookup: {
      async lookup() {
        throw new Error('catalog lookup must not run when same-track CurrentURIMetaData reports l:0');
      },
    },
    fetchImpl: async (_url, init) => {
      const action = init.headers.SOAPACTION;
      if (action.includes('GetZoneGroupState')) {
        return new Response(zoneGroupResponse(
          '<ZoneGroup Coordinator="RINCON_1" ID="G1">'
          + '<ZoneGroupMember UUID="RINCON_1" Location="http://192.168.1.23:1400/xml/device_description.xml" ZoneName="Bedroom"/>'
          + '</ZoneGroup>',
        ));
      }
      if (action.includes('GetTransportInfo')) {
        return new Response('<s:Envelope><CurrentTransportState>PLAYING</CurrentTransportState></s:Envelope>');
      }
      if (action.includes('GetPositionInfo')) {
        return new Response('<s:Envelope>'
          + `<TrackURI>${escapeXmlText(uri)}</TrackURI>`
          + '<TrackMetaData>'
          + '&lt;DIDL-Lite&gt;&lt;item&gt;'
          + '&lt;dc:title&gt;So What&lt;/dc:title&gt;'
          + '&lt;dc:creator&gt;Miles Davis&lt;/dc:creator&gt;'
          + '&lt;upnp:album&gt;Kind of Blue&lt;/upnp:album&gt;'
          + '&lt;/item&gt;&lt;/DIDL-Lite&gt;'
          + '</TrackMetaData></s:Envelope>');
      }
      if (action.includes('GetMediaInfo')) {
        return new Response('<s:Envelope>'
          + `<CurrentURI>${escapeXmlText(uri)}</CurrentURI>`
          + '<CurrentURIMetaData>'
          + '&lt;DIDL-Lite&gt;&lt;item&gt;&lt;r:streamInfo&gt;l:0&lt;/r:streamInfo&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;'
          + '</CurrentURIMetaData></s:Envelope>');
      }
      throw new Error(`unexpected ${action}`);
    },
  });
  const state = await controller.readState();
  assert.equal(state.input, 'APPLE MUSIC');
  assert.equal(state.codec, null);
  controller.close();
});

test('start publishes visible frame changes, including marquee tails and album fallback', async () => {
  const methods = [];
  const config = {
    id: 'living', sources: [],
    tidbyt: { deviceId: 'living', apiToken: 'fixture', fetchImpl: async (_, request) => {
      methods.push(request.method);
      return new Response(null, { status: request.method === 'DELETE' ? 404 : 200 });
    } },
  };
  const music = (track, artist, album) => ({
    ...marqueeState(track, artist), nowPlaying: { track, artist, album },
  });
  await startControllers([config], {}, {
    async run(_, { publishers: [publish] }) {
      const first = music('The long marquee title A', 'Miles', 'One');
      await publish(first);
      await publish(music('The long marquee title A', 'Miles', 'Two'));
      assert.deepEqual(methods, ['POST']);
      await publish(music('The long marquee title B', 'Miles', 'Two'));
      await publish(music('The long marquee title B', '', 'Two'));
      await publish(music('The long marquee title B', '', 'Three'));
      await publish({ ...first, mute: true });
      await publish({ power: 'standby' });
      await publish({ ...first, mute: true });
      assert.deepEqual(methods, ['POST', 'POST', 'POST', 'POST', 'POST', 'DELETE', 'POST']);
    },
  });
});

test('Tidbyt retries an uncertain installation and keeps explicit pushes repeatable', async () => {
  const state = marqueeState('Short title', '');
  const calls = [];
  const config = {
    deviceId: 'living', apiToken: 'fixture',
    fetchImpl: async (_, request) => {
      calls.push(request.method);
      return new Response(null, { status: calls.length === 2 ? 503 : 200 });
    },
  };
  const publish = tidbytClient({ ...config, deduplicateFrames: true });
  await publish(state);
  const results = await Promise.allSettled([publish({ power: 'standby' }), publish(state), publish(state)]);
  assert.deepEqual(results.map(result => result.status), ['rejected', 'fulfilled', 'fulfilled']);
  assert.match(results[0].reason.message, /HTTP 503/);
  assert.deepEqual(calls, ['POST', 'DELETE', 'POST']);
  const once = tidbytClient(config);
  await once(state);
  await once(state);
  assert.equal(calls.length, 5);
});

test('bounded text decoding handles split BOM, multibyte characters and reused DataViews', async () => {
  const payload = Buffer.from('\uFEFFNow playing 🎵');
  const storage = new Uint8Array(3);
  let index = 0;
  const body = { getReader: () => ({
    async read() {
      if (index === payload.length) return { done: true };
      storage[1] = payload[index++];
      return { value: new DataView(storage.buffer, 1, 1) };
    },
    releaseLock() {},
  }) };
  assert.equal(await readBoundedBody({ body }, payload.length), 'Now playing 🎵');
  assert.equal(await readBoundedBody(new Response(Uint8Array.of(0xf0, 0x9f)), 2), '�');
});

test('codec and family fall through together when the preferred codec is missing', async () => {
  for (const codec of [null, '', '  ']) {
    const state = await resolveDisplayState([
      { source: 'sonos', active: true, playbackState: 'playing', audio: { codec, family: 'other' } },
      { source: 'yamaha', active: true, powerAuthority: true,
        audio: { codec: 'PCM', family: 'pcm', sampleRate: '48 KHZ' } },
    ], { priority: { audioCodec: ['sonos', 'yamaha'] } });
    assert.deepEqual([state.codec, state.family, state.sampleRate], ['PCM', 'pcm', '48 KHZ']);
  }
});

test('Sonos URI hints use extensions and format fields, ignoring titles and unrelated parameters', () => {
  for (const [trackUri, codec] of [
    ['x-sonos-http:Foggy%20Day.FLAC?sid=174', 'FLAC'],
    ['https://example.org/mp3/archive?id=ogg&title=aac', null],
    ['https://example.org/live?format=audio%2Fogg', 'OGG'],
    ['song?codec=alac', 'ALAC'],
    ['song.mp3#section', 'MP3'],
  ]) assert.equal(inferSonosAudio({ trackUri, service: 'SONOS' }).codec, codec, trackUri);
});
