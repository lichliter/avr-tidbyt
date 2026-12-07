import { spawn } from 'node:child_process';
import { isIPv6 } from 'node:net';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyTiming, loadDisplayConfigs, pollMs, timeoutMs } from './src/config.mjs';
import { redact } from './src/http.mjs';
import {
  appleMusicNowPlaying,
  appleTvNowPlaying,
  pairAppleTv,
  readAppleTvOnce,
  shouldPollAppleTv,
} from './src/sources/appletv.mjs';
import { renderFrame } from './src/display/frame.mjs';
import {
  assertClientKeyPinned,
  matchEnvAssignment,
  pairLg,
  pinLgCert,
  readEnvAssignment,
  splitEnvLines,
  storedFingerprintMatches,
  unquoteEnvValue,
  validateCertFingerprint,
  upsertEnvFile,
} from './src/sources/lg.mjs';
import { resolveDisplayState } from './src/display/resolver.mjs';
import { readSonosNowPlaying } from './src/sources/sonos.mjs';
import { cleanBitDepth, cleanBitrate, cleanSampleRate, codecBadge, fetchYamaha, readYamahaPlaying } from './src/sources/yamaha.mjs';
import { createDisplayController } from './src/services/display-controller.mjs';
import { noteDeviceTransition } from './src/services/polling.mjs';
import { tidbytClient } from './src/services/tidbyt.mjs';

export { parseMillisEnv } from './src/config.mjs';
export { annotateNetError } from './src/http.mjs';
export { createStateStabilizer, createWakeableSleep, noteDeviceTransition, publishChanged, runWatch } from './src/services/polling.mjs';
export { cleanBitDepth, cleanBitrate, cleanSampleRate, codecBadge, fetchYamaha, tidbytClient };

const avrHost = process.env.AVR_IP || 'yamaha.local';
const lgHost = process.env.LG_TV_IP || '';
const lgCertFingerprint = process.env.LG_TV_CERT_FINGERPRINT || '';
const sonosHost = process.env.SONOS_PORT_IP || '';
const sonosInput = process.env.SONOS_PORT_INPUT || '';
const appleTvHost = process.env.APPLE_TV_IP || '';
const appleTvInput = process.env.APPLE_TV_INPUT || '';
const appleTvAirplayCredentials = process.env.APPLE_TV_AIRPLAY_CREDENTIALS || '';
const appleTvCompanionCredentials = process.env.APPLE_TV_COMPANION_CREDENTIALS || '';

export function shouldPollSonos(inputId, host = sonosHost, inputs = sonosInput) {
  if (!host) return false;
  const allowed = String(inputs || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return false;
  return allowed.includes(String(inputId || '').trim().toLowerCase());
}

function yamaha(pathname, version = 'v1', options = {}) {
  return fetchYamaha(avrHost, pathname, version, options);
}

function isVideoInput(inputId) {
  return inputId.startsWith('hdmi') || inputId === 'tv';
}

async function readSonos(inputId, { signal } = {}) {
  if (!shouldPollSonos(inputId)) return null;
  try {
    const playing = await readSonosNowPlaying({
      host: sonosHost,
      timeoutMs,
      signal,
      followCoordinator: true,
    });
    noteDeviceTransition('Sonos', true);
    return playing;
  } catch (error) {
    if (signal?.aborted) return null;
    noteDeviceTransition('Sonos', false, error);
    return null;
  }
}

export function displayInputName(status, sonosPlaying, appleTvInputSelected = false) {
  if (appleTvInputSelected) return 'APPLE TV';
  if (sonosPlaying) {
    const service = typeof sonosPlaying.service === 'string' ? sonosPlaying.service.trim() : '';
    return service || 'SONOS';
  }
  const label = typeof status?.input_text === 'string' ? status.input_text.trim() : '';
  return label || status?.input || 'INPUT';
}

function appleTvOptions(extra = {}) {
  return {
    host: appleTvHost,
    airplayCredentials: appleTvAirplayCredentials,
    companionCredentials: appleTvCompanionCredentials,
    timeoutMs,
    ...extra,
  };
}

async function readAppleTv(inputId, { appleTvClient, oneShot = false, signal } = {}) {
  if (!shouldPollAppleTv(inputId, appleTvHost, appleTvInput)) {
    appleTvClient?.close();
    return null;
  }
  if (!appleTvAirplayCredentials && !appleTvCompanionCredentials) return null;
  if (oneShot) {
    try {
      return await readAppleTvOnce({ ...appleTvOptions(), signal });
    } catch {
      return null;
    }
  }
  return (await appleTvClient?.readState({ waitMs: 2500, signal })) || null;
}

export async function readState(lgClient, {
  appleTvClient,
  appleMusicLookup,
  oneShot = false,
  fetchImpl = fetch,
  readStatus,
  readSignal,
  readYamahaNowPlaying: readNowPlayingOverride,
  readSonos: readSonosOverride,
  readAppleTv: readAppleTvOverride,
  readVideo,
} = {}) {
  const status = await (readStatus
    ? readStatus()
    : yamaha('main/getStatus', 'v1', { fetchImpl }));
  if (status.power === 'standby') {
    lgClient?.close();
    appleTvClient?.close();
    return { power: 'standby' };
  }
  if (status.power !== 'on') throw new Error(`Unexpected Yamaha power state: ${status.power}`);

  const inputId = String(status.input || '').toLowerCase();
  const abortController = new AbortController();
  const abortSignal = abortController.signal;
  const ctx = { signal: abortSignal, fetchImpl };
  const signalPromise = Promise.resolve().then(() => (
    readSignal ? readSignal(ctx) : yamaha('main/getSignalInfo', 'v1', { fetchImpl })
  ));
  signalPromise.catch(() => abortController.abort());
  const settled = await Promise.allSettled([
    signalPromise,
    readVideo
      ? readVideo(inputId, ctx)
      : (isVideoInput(inputId) && lgClient?.enabled ? lgClient.readVideoState({ signal: abortSignal }) : null),
    readNowPlayingOverride
      ? readNowPlayingOverride(inputId, ctx)
      : readYamahaPlaying(avrHost, inputId, ctx),
    readSonosOverride
      ? readSonosOverride(inputId, ctx)
      : readSonos(inputId, ctx),
    readAppleTvOverride
      ? readAppleTvOverride(inputId, ctx)
      : readAppleTv(inputId, { appleTvClient, oneShot, signal: abortSignal }),
  ]);
  if (settled[0].status === 'rejected') throw settled[0].reason;
  const rejected = settled.find(item => item.status === 'rejected');
  if (rejected) throw rejected.reason;
  const [signal, lgState, yamahaPlaying, sonosPlaying, appleTvState] = settled.map(item => item.value);

  const appleTvSelected = shouldPollAppleTv(inputId, appleTvHost, appleTvInput);
  const text = typeof status.input_text === 'string' ? status.input_text.trim() : '';
  const observations = [{
    source: 'yamaha',
    active: true,
    powerAuthority: true,
    inputId,
    label: text || status.input || 'INPUT',
    audio: {
      ...codecBadge(signal.audio, inputId),
      sampleRate: cleanSampleRate(signal.audio?.fs),
      bitDepth: cleanBitDepth(signal.audio?.bit),
      bitrate: cleanBitrate(signal.audio?.bitrate ?? signal.audio?.bit_rate),
    },
    nowPlaying: yamahaPlaying,
  }];
  if (lgState) {
    observations.push({
      source: 'lg',
      active: true,
      video: lgState.dynamicRange || null,
    });
  }
  if (sonosPlaying) {
    const track = sonosPlaying.track?.trim?.() || sonosPlaying.track || '';
    observations.push({
      source: 'sonos',
      active: true,
      label: sonosPlaying.service || 'SONOS',
      nowPlaying: track ? {
        track,
        artist: sonosPlaying.artist || '',
        album: sonosPlaying.album || '',
      } : null,
      audio: {
        codec: sonosPlaying.codec ?? null,
        family: sonosPlaying.family || 'other',
        sampleRate: sonosPlaying.sampleRate ?? null,
        bitDepth: sonosPlaying.bitDepth ?? null,
        bitrate: sonosPlaying.bitrate ?? null,
      },
    });
  }
  if (appleTvState || appleTvSelected) {
    const nowPlaying = appleTvNowPlaying(appleTvState);
    observations.push({
      source: 'appletv',
      active: true,
      selected: appleTvSelected,
      label: appleTvSelected ? 'APPLE TV' : '',
      nowPlaying,
      appleMusicPlaying: appleMusicNowPlaying(appleTvState),
      mrpAudio: nowPlaying ? (appleTvState?.audio || null) : null,
      mrpAudioChecked: Boolean(nowPlaying && appleTvState?.audioChecked),
      mediaUnavailable: Boolean(appleTvSelected && !appleTvState?.ok),
    });
  }
  return resolveDisplayState(observations, { appleMusicLookup });
}

export function normalizeDeviceHost(host) {
  if (typeof host !== 'string') throw new Error('Invalid host');
  const value = host.trim();
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1);
    if (!isIPv6(inner)) throw new Error('Invalid host');
    return inner;
  }
  return value;
}

export function parseDisplayArgs(argv, { maxPositionals } = {}) {
  const rest = [];
  let displayId;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--display') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--display requires an id');
      if (displayId) throw new Error('--display was provided more than once');
      displayId = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--display=')) {
      const value = arg.slice('--display='.length);
      if (!value) throw new Error('--display requires an id');
      if (displayId) throw new Error('--display was provided more than once');
      displayId = value;
      continue;
    }
    if (typeof arg === 'string' && arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    rest.push(arg);
  }
  if (maxPositionals != null && rest.length > maxPositionals) {
    throw new Error(`Unexpected argument: ${rest[maxPositionals]}`);
  }
  return { displayId, rest };
}

export function selectDisplays(configs, displayId) {
  if (!displayId) return configs;
  const match = configs.filter(item => item.id === displayId);
  if (match.length !== 1) {
    const ids = configs.map(item => item.id).join(', ') || '(none)';
    throw new Error(`Unknown display "${displayId}". Available: ${ids}`);
  }
  return match;
}

export function prefixLogger(logger, id, enabled) {
  const target = logger || console;
  if (!enabled) return target;
  return {
    log: (...args) => target.log(`[${id}]`, ...args),
    error: (...args) => target.error(`[${id}]`, ...args),
  };
}

function controllerRuntime(extra = {}) {
  return { timeoutMs, pollMs, ...extra };
}

async function loadSelected(displayId) {
  const configs = await loadDisplayConfigs();
  return { configs, selected: selectDisplays(configs, displayId) };
}

function assertSelectedLgPins(configs) {
  for (const config of configs) {
    for (const source of config.sources || []) {
      if (source.type !== 'lg') continue;
      assertClientKeyPinned({
        host: source.host,
        clientKey: source.clientKey,
        certFingerprint: source.certFingerprint,
      });
    }
  }
}

export async function runControllers(controllers, { publishers } = {}) {
  const abort = new AbortController();
  const signal = abort.signal;
  const multi = controllers.length > 1;
  const stop = () => {
    abort.abort();
    for (const controller of controllers) controller.wake();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await Promise.all(controllers.map((controller, index) => controller.watch({
      publish: publishers ? (state, options) => publishers[index](state, options) : undefined,
      signal,
      logger: prefixLogger(console, controller.id, multi),
    })));
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    for (const controller of controllers) controller.close();
  }
}

export async function startControllers(configs, runtime = {}, {
  createController = createDisplayController,
  tidbytClientImpl = tidbytClient,
  run = runControllers,
} = {}) {
  const controllers = [];
  try {
    const publishers = [];
    for (const config of configs) {
      const controller = createController(config, runtime);
      controllers.push(controller);
      publishers.push(tidbytClientImpl({
        ...controller.tidbyt,
        deduplicateFrames: true,
        timeoutMs: controller.timeoutMs,
      }));
    }
    await run(controllers, { publishers });
  } catch (error) {
    for (const controller of controllers) controller.close();
    throw error;
  }
}

export async function pushDisplays(controllers, { log = (...args) => console.log(...args) } = {}) {
  const results = await Promise.allSettled(controllers.map(async (controller) => {
    try {
      const state = await controller.push();
      const prefix = controllers.length > 1 ? `[${controller.id}] ` : '';
      log(`${prefix}pushed`, JSON.stringify(state));
      return state;
    } finally {
      controller.close();
    }
  }));
  const failed = results.flatMap((result, index) => (
    result.status === 'rejected'
      ? [`${controllers[index].id}: ${result.reason?.message || result.reason}`]
      : []
  ));
  if (failed.length) {
    const ids = results.flatMap((result, index) => (
      result.status === 'rejected' ? [controllers[index].id] : []
    ));
    throw new Error(`Push failed for ${ids.join(', ')} (${failed.join('; ')})`);
  }
}

export function buildRemoteEnvScript({ remotePath, updates, rotate = false }) {
  const payload = Buffer.from(JSON.stringify({
    remotePath,
    updates,
    rotate: Boolean(rotate),
  })).toString('base64');
  return `
import { open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
${splitEnvLines.toString()}
${validateCertFingerprint.toString()}
${storedFingerprintMatches.toString()}
${unquoteEnvValue.toString()}
${matchEnvAssignment.toString()}
${readEnvAssignment.toString()}
${upsertEnvFile.toString()}
const { remotePath, updates, rotate } = JSON.parse(Buffer.from(${JSON.stringify(payload)}, 'base64').toString('utf8'));
const updated = await upsertEnvFile(remotePath, updates, { guardPin: true, rotate });
console.log(updated ? 'remote-env-updated' : 'remote-env-unchanged');
`;
}

export function parsePinLgCertArgs(argv) {
  let host = '';
  let remote = '';
  let rotate = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--rotate') {
      rotate = true;
      continue;
    }
    if (arg === '--remote' || arg === '--host') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`pin-lg-cert ${arg} requires a host`);
      }
      index += 1;
      if (arg === '--remote') remote = value;
      else host = normalizeDeviceHost(value);
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown pin-lg-cert option: ${arg}`);
    if (host) throw new Error(`Unexpected pin-lg-cert argument: ${arg}`);
    host = normalizeDeviceHost(arg);
  }
  if (remote) validateSshHost(remote);
  return { host, remote, rotate };
}

function validateSshHost(host) {
  if (typeof host !== 'string' || !host || /^-|[\s\x00-\x1f\x7f]/u.test(host)) {
    throw new Error('Invalid SSH destination');
  }
}

export function upsertRemoteEnv({ sshHost, remotePath, updates, rotate = false, spawnImpl = spawn }) {
  validateSshHost(sshHost);
  const script = buildRemoteEnvScript({ remotePath, updates, rotate });
  const payload = Buffer.from(JSON.stringify({
    remotePath,
    updates,
    rotate: Boolean(rotate),
  })).toString('base64');
  return new Promise((resolve, reject) => {
    const child = spawnImpl('ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=8',
      '--', sshHost,
      'node --input-type=module',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', error => reject(error));
    child.on('close', (code) => {
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = redact(Buffer.concat(err).toString('utf8'), [...Object.values(updates), payload]);
      if (code === 0 && stdout.includes('remote-env-updated')) {
        resolve({ updated: true });
        return;
      }
      if (code === 0 && stdout.includes('remote-env-unchanged')) {
        resolve({ updated: false });
        return;
      }
      reject(new Error(`Remote .env update failed (${code}): ${stderr.trim().slice(0, 300) || 'no remote output'}`));
    });
    child.stdin.on('error', reject);
    child.stdin.end(script);
  });
}

async function main() {
  applyTiming();
  const [command, ...args] = process.argv.slice(2);
  const displayCommand = command === 'probe' || command === 'preview' || command === 'push'
    || command === 'watch' || command === 'start';
  const maxPositionals = command === 'preview' ? 1 : 0;
  const parsed = displayCommand ? parseDisplayArgs(args, { maxPositionals }) : { displayId: '', rest: args };
  const arg = parsed.rest[0];
  switch (command) {
    case 'probe': {
      const { selected } = await loadSelected(parsed.displayId);
      assertSelectedLgPins(selected);
      const controllers = selected.map(config => createDisplayController(config, controllerRuntime()));
      try {
        const results = await Promise.all(controllers.map(async controller => [controller.id, await controller.probe()]));
        const body = results.length === 1 ? results[0][1] : Object.fromEntries(results);
        console.log(JSON.stringify(body, null, 2));
      } finally {
        for (const controller of controllers) controller.close();
      }
      break;
    }
    case 'pair-lg':
      await pairLg({ host: normalizeDeviceHost(arg || lgHost), certFingerprint: lgCertFingerprint });
      console.log('Paired with LG TV and saved LG_TV_IP, LG_CLIENT_KEY, and LG_TV_CERT_FINGERPRINT to .env');
      break;
    case 'pair-atv':
      await pairAppleTv({ host: normalizeDeviceHost(arg || appleTvHost), timeoutMs: Math.max(timeoutMs, 10000) });
      console.log('Paired with Apple TV and saved APPLE_TV_IP and credentials to .env');
      break;
    case 'pin-lg-cert': {
      const options = parsePinLgCertArgs(args);
      const host = options.host || normalizeDeviceHost(lgHost);
      if (!host) throw new Error('Set LG_TV_IP in .env or pass --host <ip>');
      const result = await pinLgCert({ host, timeoutMs, rotate: options.rotate });
      let remoteUpdated = null;
      if (options.remote) {
        const remoteResult = await upsertRemoteEnv({
          sshHost: options.remote,
          remotePath: process.env.PIN_REMOTE_ENV ?? 'avr-tidbyt/.env',
          updates: { LG_TV_CERT_FINGERPRINT: result.fingerprint },
          rotate: options.rotate,
        });
        remoteUpdated = remoteResult.updated;
      }
      if (!result.updated && remoteUpdated === true) {
        console.log('LG_TV_CERT_FINGERPRINT already matches the TV certificate; updated the remote avr-tidbyt .env');
      } else if (!result.updated) {
        console.log('LG_TV_CERT_FINGERPRINT already matches the TV certificate');
      } else if (remoteUpdated === true) {
        console.log('Saved LG_TV_CERT_FINGERPRINT to local .env and the remote avr-tidbyt .env');
      } else if (remoteUpdated === false) {
        console.log('Saved LG_TV_CERT_FINGERPRINT to .env; remote avr-tidbyt .env already matched');
      } else {
        console.log('Saved LG_TV_CERT_FINGERPRINT to .env');
      }
      break;
    }
    case 'preview': {
      const { configs, selected } = await loadSelected(parsed.displayId);
      if (!parsed.displayId && configs.length > 1) {
        throw new Error(`preview requires --display <id> when multiple displays are configured (${configs.map(item => item.id).join(', ')})`);
      }
      const output = arg || 'frame.webp';
      const controller = createDisplayController(selected[0], controllerRuntime({ retryCooldownMs: 0 }));
      try {
        const state = await controller.readState({ oneShot: true });
        if (state.power === 'standby') throw new Error(`Display ${controller.id} is in standby. No frame to render.`);
        await writeFile(output, await renderFrame(state));
        console.log(output, JSON.stringify(state));
      } finally {
        controller.close();
      }
      break;
    }
    case 'push': {
      const { selected } = await loadSelected(parsed.displayId);
      const controllers = [];
      try {
        for (const config of selected) {
          controllers.push(createDisplayController(config, controllerRuntime({ retryCooldownMs: 0 })));
        }
      } catch (error) {
        for (const controller of controllers) controller.close();
        throw error;
      }
      await pushDisplays(controllers);
      break;
    }
    case 'watch': {
      const { selected } = await loadSelected(parsed.displayId);
      const controllers = selected.map(config => createDisplayController(config, controllerRuntime()));
      await runControllers(controllers);
      break;
    }
    case 'start': {
      const { selected } = await loadSelected(parsed.displayId);
      await startControllers(selected, controllerRuntime());
      break;
    }
    default:
      throw new Error('Usage: npm run probe | pair-lg | pair-atv | pin-lg-cert | preview | push | watch | start [--display <id>]');
  }
}

const entry = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (import.meta.url === entry) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
