import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isIP, isIPv6 } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { upsertEnvFile } from './lg.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_PATH = path.join(MODULE_DIR, 'atv-bridge.py');
const APPLE_MUSIC_APP_ID = 'com.apple.TVMusic';
const BRIDGE_STOP_TIMEOUT_MS = 2000;

const BRIDGE_ERRORS = Object.freeze({
  invalid_credentials: 'Apple TV authentication failed',
  not_found: 'Apple TV not found',
  timeout: 'Apple TV request timed out',
  connection_failed: 'Apple TV connection failed',
  disconnected: 'Apple TV disconnected',
  not_supported: 'Apple TV feature not supported',
  pairing_failed: 'Apple TV pairing failed',
  usage: 'Apple TV bridge usage error',
  closed: 'Apple TV connection closed',
  bridge_error: 'Apple TV bridge error',
});

const BRIDGE_START_ERRORS = Object.freeze({
  ENOENT: 'ENOENT',
  EACCES: 'EACCES',
  EPERM: 'EPERM',
  ENOTDIR: 'ENOTDIR',
  EAGAIN: 'EAGAIN',
  EMFILE: 'EMFILE',
  ENOMEM: 'ENOMEM',
  EISDIR: 'EISDIR',
});

const PIN_PROMPTS = Object.freeze({
  airplay: 'Enter 4-digit PIN shown on Apple TV for AirPlay: ',
  companion: 'Enter 4-digit PIN shown on Apple TV for Companion: ',
});

export function formatBridgeError(code) {
  return Object.hasOwn(BRIDGE_ERRORS, code) ? BRIDGE_ERRORS[code] : 'Apple TV bridge error';
}

function bridgeStartMessage(error) {
  const code = typeof error?.code === 'string' && Object.hasOwn(BRIDGE_START_ERRORS, error.code)
    ? BRIDGE_START_ERRORS[error.code]
    : '';
  return code ? `Apple TV bridge failed to start (${code})` : 'Apple TV bridge failed to start';
}

function bridgeExitMessage(code) {
  return Number.isInteger(code) ? `Apple TV bridge exited (exit ${code})` : 'Apple TV bridge exited';
}

function safeBridgeCode(code) {
  return typeof code === 'string' && Object.hasOwn(BRIDGE_ERRORS, code) ? code : 'bridge_error';
}

function drainStderr(child) {
  if (typeof child?.stderr?.resume === 'function') child.stderr.resume();
  else child?.stderr?.on?.('data', () => {});
}

function assertHost(host) {
  const value = typeof host === 'string' ? host.trim() : '';
  let bare = value;
  if (bare.startsWith('[') && bare.endsWith(']')) {
    const inner = bare.slice(1, -1);
    if (!isIPv6(inner)) throw new Error('Invalid Apple TV host');
    bare = inner;
  }
  if (isIP(bare)) return bare;
  if (!/^[A-Za-z0-9._:-]{1,253}$/.test(bare)) {
    throw new Error('Invalid Apple TV host');
  }
  return bare;
}

export function resolvePythonBin(override = process.env.APPLE_TV_PYTHON) {
  if (override && String(override).trim()) return String(override).trim();
  const venvPython = path.resolve(MODULE_DIR, '../../.venv', 'bin', 'python3');
  if (existsSync(venvPython)) return venvPython;
  return 'python3';
}

export function shouldPollAppleTv(inputId, host, inputs) {
  if (!host) return false;
  const allowed = String(inputs || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return false;
  return allowed.includes(String(inputId || '').trim().toLowerCase());
}

export function isAppleMusicApp(appId) {
  return String(appId || '').trim() === APPLE_MUSIC_APP_ID;
}

const MRP_AUDIO_CODECS = new Set(['ALAC', 'AAC', 'EC-3']);

export function parseAudioFormat(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!MRP_AUDIO_CODECS.has(raw.codec)) return null;
  const bitDepth = Number.isInteger(raw.bitDepth) && raw.bitDepth >= 1 && raw.bitDepth <= 64 ? raw.bitDepth : 0;
  const sampleRate = Number.isInteger(raw.sampleRate) && raw.sampleRate >= 1000 && raw.sampleRate <= 1000000
    ? raw.sampleRate
    : 0;
  const bitrate = Number.isInteger(raw.bitrate) && raw.bitrate >= 1000 && raw.bitrate <= 100000000
    ? raw.bitrate
    : 0;
  return {
    codec: raw.codec,
    ...(bitDepth && { bitDepth }),
    ...(sampleRate && { sampleRate }),
    ...(bitrate && { bitrate }),
  };
}

export function parseAppleTvLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.ok === false) {
      const code = safeBridgeCode(parsed.code);
      return { ok: false, code, error: formatBridgeError(code) };
    }
    if (parsed.ok !== true) return null;
    const audio = parseAudioFormat(parsed.audio);
    const audioChecked = !audio && parsed.audioChecked === true;
    return {
      ok: true,
      appId: typeof parsed.appId === 'string' && parsed.appId.trim() ? parsed.appId.trim() : null,
      appName: typeof parsed.appName === 'string' && parsed.appName.trim() ? parsed.appName.trim() : null,
      state: typeof parsed.state === 'string' ? parsed.state.trim().toLowerCase() : 'idle',
      track: typeof parsed.track === 'string' ? parsed.track.trim() : '',
      artist: typeof parsed.artist === 'string' ? parsed.artist.trim() : '',
      album: typeof parsed.album === 'string' ? parsed.album.trim() : '',
      ...(audio && { audio }),
      ...(audioChecked && { audioChecked: true }),
    };
  } catch {
    return null;
  }
}

const PLAYBACK_STATES = new Set(['playing', 'seeking', 'loading', 'paused', 'stopped', 'idle']);

export function appleTvPlaybackState(state) {
  return state?.ok !== false && PLAYBACK_STATES.has(state?.state) ? state.state : null;
}

export function appleTvNowPlaying(atvState) {
  if (!atvState || atvState.ok === false) return null;
  const track = atvState.track?.trim() || '';
  const artist = atvState.artist?.trim() || '';
  const album = atvState.album?.trim() || '';
  const appName = atvState.appName?.trim() || '';
  if (track) {
    return { track, artist, album, ...(appName && { appName }) };
  }
  if (appName) {
    return { track: appName, artist, album };
  }
  if (atvState.state === 'playing') {
    return { track: 'PLAYING', artist, album };
  }
  return null;
}

export function appleMusicNowPlaying(atvState) {
  if (!atvState || atvState.ok === false) return null;
  if (!isAppleMusicApp(atvState.appId) || atvState.state !== 'playing') return null;
  const track = atvState.track?.trim() || '';
  if (!track) return null;
  return {
    track,
    artist: atvState.artist?.trim() || '',
    album: atvState.album?.trim() || '',
  };
}

function bridgeEnv({ airplayCredentials = '', companionCredentials = '' } = {}) {
  return {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: '1',
    APPLE_TV_AIRPLAY_CREDENTIALS: airplayCredentials || '',
    APPLE_TV_COMPANION_CREDENTIALS: companionCredentials || '',
  };
}

export class AppleTvClient {
  constructor({
    host = '',
    airplayCredentials = '',
    companionCredentials = '',
    timeoutMs = 5000,
    stopTimeoutMs = BRIDGE_STOP_TIMEOUT_MS,
    retryCooldownMs = 15000,
    pythonBin,
    bridgePath = BRIDGE_PATH,
    spawnImpl = spawn,
    now = Date.now,
    onUpdate,
    log,
  } = {}) {
    this.host = String(host || '').trim();
    this.airplayCredentials = String(airplayCredentials || '').trim();
    this.companionCredentials = String(companionCredentials || '').trim();
    this.timeoutMs = timeoutMs;
    this.stopTimeoutMs = stopTimeoutMs;
    this.retryCooldownMs = retryCooldownMs;
    this.pythonBin = pythonBin || resolvePythonBin();
    this.bridgePath = bridgePath;
    this.spawnImpl = spawnImpl;
    this.now = now;
    this.onUpdate = onUpdate || null;
    this.log = log || ((level, message) => {
      const line = `${new Date().toISOString()} ${message}`;
      if (level === 'error') console.error(line);
      else console.log(line);
    });
    this.child = null;
    this.closing = new Set();
    this.latest = null;
    this.buffer = '';
    this.nextConnectAt = 0;
    this.down = false;
    this.lastError = '';
    this.readyWaiters = [];
  }

  get enabled() {
    return Boolean(this.host && (this.airplayCredentials || this.companionCredentials));
  }

  resolveReadyWaiters() {
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const resolve of waiters) resolve(this.latest);
  }

  noteTransition(ok, message) {
    if (!ok) {
      if (this.down) return;
      this.down = true;
      const text = typeof message === 'string' && message.startsWith('Apple TV ') && message.length <= 160
        ? message
        : 'Apple TV bridge error';
      this.log('error', `Apple TV unavailable: ${text}`);
      return;
    }
    if (!this.down) return;
    this.down = false;
    this.log('info', 'Apple TV recovered');
  }

  beginShutdown(child, message) {
    if (this.child !== child) return;
    const hadState = this.latest !== null;
    this.child = null;
    this.latest = null;
    this.buffer = '';
    this.lastError = message;
    this.nextConnectAt = this.now() + this.retryCooldownMs;
    this.closing.add(child);
    this.resolveReadyWaiters();
    this.noteTransition(false, message);
    if (hadState) this.onUpdate?.(null);
    child.on('error', () => {});
    try { child.stdin?.end(); } catch {}
    try { child.kill('SIGTERM'); } catch {}
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, this.stopTimeoutMs);
    timer.unref?.();
    child.once('close', () => {
      clearTimeout(timer);
      this.closing.delete(child);
    });
  }

  close() {
    const child = this.child;
    this.child = null;
    this.latest = null;
    this.buffer = '';
    this.resolveReadyWaiters();
    if (!child) return;
    this.closing.add(child);
    child.on('error', () => {});
    try { child.stdin?.end(); } catch {}
    try { child.kill('SIGTERM'); } catch {}
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, this.stopTimeoutMs);
    timer.unref?.();
    child.once('close', () => {
      clearTimeout(timer);
      this.closing.delete(child);
    });
  }

  ensureStarted() {
    if (!this.enabled) return;
    if (this.child || this.closing.size > 0) return;
    if (this.now() < this.nextConnectAt) return;

    const host = assertHost(this.host);
    const timeoutSec = String(Math.max(2, Math.ceil(this.timeoutMs / 1000)));
    const child = this.spawnImpl(this.pythonBin, [this.bridgePath, 'watch', host, timeoutSec], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: bridgeEnv({
        airplayCredentials: this.airplayCredentials,
        companionCredentials: this.companionCredentials,
      }),
    });
    this.child = child;
    this.buffer = '';
    this.lastError = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (this.child !== child) return;
      this.buffer += chunk;
      let nl = this.buffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        const parsed = parseAppleTvLine(line);
        if (parsed) {
          if (parsed.ok) {
            const changed = JSON.stringify(parsed) !== JSON.stringify(this.latest);
            this.latest = parsed;
            this.noteTransition(true);
            this.resolveReadyWaiters();
            if (changed) this.onUpdate?.(parsed);
          } else {
            this.beginShutdown(child, parsed.error);
          }
        }
        nl = this.buffer.indexOf('\n');
      }
    });

    drainStderr(child);

    const handleExit = (message) => {
      if (this.child !== child) return;
      const hadState = this.latest !== null;
      this.child = null;
      this.latest = null;
      this.buffer = '';
      this.nextConnectAt = this.now() + this.retryCooldownMs;
      this.resolveReadyWaiters();
      this.noteTransition(false, message);
      if (hadState) this.onUpdate?.(null);
    };

    child.once('error', error => handleExit(bridgeStartMessage(error)));
    child.once('close', code => handleExit(bridgeExitMessage(code)));
  }

  readState({ waitMs = 0, signal } = {}) {
    if (!this.enabled) return null;
    try {
      this.ensureStarted();
    } catch (error) {
      this.nextConnectAt = this.now() + this.retryCooldownMs;
      this.noteTransition(false, bridgeStartMessage(error));
      return null;
    }
    if (signal?.aborted || this.latest || !this.child || waitMs <= 0) return this.latest;
    return new Promise(resolve => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.readyWaiters = this.readyWaiters.filter(fn => fn !== done);
        resolve(value);
      };
      const onAbort = () => done(this.latest);
      const timer = setTimeout(() => done(this.latest), waitMs);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.readyWaiters.push(done);
    });
  }
}

export function readAppleTvOnce({
  host,
  airplayCredentials = '',
  companionCredentials = '',
  timeoutMs = 5000,
  stopTimeoutMs = BRIDGE_STOP_TIMEOUT_MS,
  pythonBin = resolvePythonBin(),
  bridgePath = BRIDGE_PATH,
  signal,
  spawnImpl = spawn,
} = {}) {
  const cleanHost = assertHost(host);
  const timeoutSec = String(Math.max(2, Math.ceil(timeoutMs / 1000)));
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Apple TV read aborted'));
      return;
    }
    let child;
    try {
      child = spawnImpl(pythonBin, [bridgePath, 'read', cleanHost, timeoutSec], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: bridgeEnv({ airplayCredentials, companionCredentials }),
      });
    } catch {
      reject(new Error('Apple TV bridge failed to start'));
      return;
    }
    const out = [];
    let settled = false;
    let killTimer;
    let pendingError = null;
    let escalating = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const escalate = (reason) => {
      pendingError ??= reason;
      if (escalating) return;
      escalating = true;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, stopTimeoutMs);
      killTimer.unref?.();
    };
    const onAbort = () => {
      escalate(new Error('Apple TV read aborted'));
    };
    const timer = setTimeout(() => {
      escalate(new Error(`Apple TV read timed out (${cleanHost})`));
    }, Math.min(2147483647, timeoutMs + 3000));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    let spawned = typeof child.pid === 'number' && child.pid > 0;
    child.once('spawn', () => { spawned = true; });

    child.stdout.on('data', chunk => out.push(chunk));
    drainStderr(child);
    child.on('error', error => {
      if (!spawned) {
        finish(reject, pendingError || new Error(bridgeStartMessage(error)));
        return;
      }
      pendingError ??= new Error('Apple TV bridge error');
    });
    child.once('close', code => {
      if (pendingError) {
        finish(reject, pendingError);
        return;
      }
      const stdout = Buffer.concat(out).toString('utf8').trim();
      const line = stdout.split('\n').filter(Boolean).at(-1) || '';
      const parsed = parseAppleTvLine(line);
      if (code === 0 && parsed?.ok) {
        finish(resolve, parsed);
        return;
      }
      if (parsed?.ok === false) {
        finish(reject, new Error(parsed.error));
        return;
      }
      finish(reject, new Error(bridgeExitMessage(code)));
    });
  });
}

function takePairLine(line, writePrompt, state) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return;
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  if (parsed.event === 'pin_prompt') {
    if (typeof parsed.protocol === 'string' && Object.hasOwn(PIN_PROMPTS, parsed.protocol)) {
      writePrompt(PIN_PROMPTS[parsed.protocol]);
    }
    return;
  }
  if (parsed.ok === true || parsed.ok === false) state.finalResult = parsed;
}

export async function pairAppleTv({
  host,
  envPath = '.env',
  timeoutMs = 10000,
  pythonBin = resolvePythonBin(),
  bridgePath = BRIDGE_PATH,
  spawnImpl = spawn,
  writePrompt = text => process.stderr.write(text),
} = {}) {
  const cleanHost = assertHost(host);
  const timeoutSec = String(Math.max(3, Math.ceil(timeoutMs / 1000)));
  const result = await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(pythonBin, [bridgePath, 'pair', cleanHost, timeoutSec], {
        stdio: ['inherit', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
    } catch {
      reject(new Error('Apple TV bridge failed to start'));
      return;
    }
    const state = { finalResult: null };
    let buffer = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const consume = (chunk, flush = false) => {
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        takePairLine(line, writePrompt, state);
        nl = buffer.indexOf('\n');
      }
      if (flush && buffer.trim()) {
        takePairLine(buffer, writePrompt, state);
        buffer = '';
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => consume(chunk));
    drainStderr(child);
    child.on('error', error => finish(reject, new Error(bridgeStartMessage(error))));
    child.once('close', code => {
      consume('', true);
      const finalResult = state.finalResult;
      if (code === 0 && finalResult?.ok === true) {
        finish(resolve, finalResult);
        return;
      }
      if (finalResult?.ok === false) {
        finish(reject, new Error(formatBridgeError(safeBridgeCode(finalResult.code))));
        return;
      }
      finish(reject, new Error(Number.isInteger(code) ? bridgeExitMessage(code) : 'Apple TV pairing failed'));
    });
  });

  const updates = {
    APPLE_TV_IP: assertHost(result.host || cleanHost),
    APPLE_TV_AIRPLAY_CREDENTIALS: result.airplay || '',
    APPLE_TV_COMPANION_CREDENTIALS: result.companion || '',
  };
  await upsertEnvFile(envPath, updates);
  return result;
}
