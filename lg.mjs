import { open, readFile, rename, unlink } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { parseEnv } from 'node:util';
import WebSocket from 'ws';

const PAIRING_MANIFEST = {
  manifestVersion: 1,
  appVersion: '1.1',
  signed: {
    created: '20140509',
    appId: 'com.lge.test',
    vendorId: 'com.lge',
    localizedAppNames: { '': 'AVR Tidbyt Display' },
    localizedVendorNames: { '': 'Home Audio' },
    permissions: [
      'TEST_SECURE', 'CONTROL_INPUT_TEXT', 'CONTROL_MOUSE_AND_KEYBOARD',
      'READ_INSTALLED_APPS', 'READ_LGE_SDX', 'READ_NOTIFICATIONS',
      'SEARCH', 'WRITE_SETTINGS', 'WRITE_NOTIFICATION_ALERT',
      'CONTROL_POWER', 'READ_CURRENT_CHANNEL', 'READ_RUNNING_APPS',
      'READ_UPDATE_INFO', 'UPDATE_FROM_REMOTE_APP', 'READ_LGE_TV_INPUT_EVENTS',
      'READ_TV_CURRENT_TIME',
    ],
    serial: '2f930e2d2cfe083771f68e4fe7bb07',
  },
  permissions: [
    'LAUNCH', 'LAUNCH_WEBAPP', 'APP_TO_APP', 'CLOSE', 'TEST_OPEN', 'TEST_PROTECTED',
    'CONTROL_AUDIO', 'CONTROL_DISPLAY', 'CONTROL_INPUT_JOYSTICK',
    'CONTROL_INPUT_MEDIA_RECORDING', 'CONTROL_INPUT_MEDIA_PLAYBACK', 'CONTROL_INPUT_TV',
    'CONTROL_POWER', 'READ_APP_STATUS', 'READ_CURRENT_CHANNEL',
    'READ_INPUT_DEVICE_LIST', 'READ_NETWORK_STATE', 'READ_RUNNING_APPS',
    'READ_TV_CHANNEL_LIST', 'WRITE_NOTIFICATION_TOAST', 'READ_POWER_STATE',
    'READ_COUNTRY_INFO', 'READ_SETTINGS', 'CONTROL_TV_SCREEN',
    'READ_TV_CONTENT_STATE', 'READ_TV_CURRENT_TIME',
  ],
};

const SDR_PICTURE_MODES = /^(cinema|expert[12]?|filmmaker|game|standard|vivid|eco|aps|sports|photo|isf.*|normal)$/i;
const unknownPictureModes = new Set();

export function normalizeFingerprint(value) {
  return String(value || '').toUpperCase().replace(/[^0-9A-F]/g, '');
}

export function fingerprintsMatch(actual, expected) {
  const left = normalizeFingerprint(actual);
  const right = normalizeFingerprint(expected);
  return left.length === 64 && left === right;
}

export const LG_PIN_REQUIRED = 'LG disabled: LG_TV_CERT_FINGERPRINT is required with LG_CLIENT_KEY (run npm run pin-lg-cert or npm run pair-lg)';

export function validateCertFingerprint(value) {
  return typeof value === 'string' && /^[A-F0-9]{2}(?::[A-F0-9]{2}){31}$/i.test(value.trim());
}

export function hasValidFingerprint(value) {
  return validateCertFingerprint(value);
}

export function storedFingerprintMatches(existing, expected) {
  if (!validateCertFingerprint(existing) || !validateCertFingerprint(expected)) return false;
  return existing.trim().toUpperCase() === expected.trim().toUpperCase();
}

export function splitEnvLines(text) {
  const records = [];
  let quote = '';
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (quote) {
      records[records.length - 1] += '\n' + line;
      if (line.includes(quote)) quote = '';
    } else {
      records.push(line);
      if (line.trimStart().startsWith('#')) continue;
      // Any non-comment assignment, including tab-separated `export`, not only space-separated names.
      const start = line.match(/^\s*[^#\s=][^=]*=\s*(["'`])(.*)$/);
      if (start && !start[2].includes(start[1])) quote = start[1];
    }
  }
  if (quote) throw new Error('Unterminated quoted .env value');
  return records;
}

export function assertFingerprint(fingerprint) {
  if (!hasValidFingerprint(fingerprint)) {
    throw new Error('Invalid LG TV certificate fingerprint');
  }
  return fingerprint.trim().toUpperCase();
}

export function assertClientKeyPinned({ host, clientKey, certFingerprint } = {}) {
  if (host && clientKey && !hasValidFingerprint(certFingerprint)) {
    throw new Error(LG_PIN_REQUIRED);
  }
}

export function validateClientKey(clientKey) {
  if (typeof clientKey !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(clientKey)) {
    throw new Error('Invalid LG client key');
  }
  return clientKey;
}

const LG_INACTIVE_POWER = new Set([
  'power off', 'suspend', 'active standby', 'screen off', 'off', 'standby',
]);

export function lgPowerStatus(state) {
  const raw = typeof state === 'string' ? state.trim() : '';
  const key = raw.toLowerCase();
  if (key === 'active') return 'active';
  if (LG_INACTIVE_POWER.has(key)) return 'inactive';
  return 'unknown';
}

function assertHost(host) {
  if (typeof host !== 'string' || !host) throw new Error('Invalid LG TV host');
  let value = host;
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1);
    if (!net.isIPv6(inner)) throw new Error('Invalid LG TV host');
    value = inner;
  }
  if (net.isIP(value)) return value;
  if (!/^[A-Za-z0-9._:-]{1,253}$/.test(value)) {
    throw new Error('Invalid LG TV host');
  }
  return value;
}

export function checkLgFingerprint(cert, expected) {
  if (!expected) return undefined;
  const actual = cert?.fingerprint256 || '';
  if (!fingerprintsMatch(actual, expected)) {
    const error = new Error('LG TV certificate fingerprint mismatch');
    error.code = 'ERR_TLS_CERT_ALTNAME_INVALID';
    return error;
  }
  return undefined;
}

export function classifyDynamicRange(pictureMode) {
  const mode = typeof pictureMode === 'string' ? pictureMode.trim() : '';
  if (!mode) return null;
  if (/^dolby/i.test(mode)) return 'DV';
  if (/^hdr/i.test(mode)) return 'HDR';
  if (SDR_PICTURE_MODES.test(mode)) return 'SDR';
  if (!unknownPictureModes.has(mode)) {
    unknownPictureModes.add(mode);
    console.error(`LG pictureMode unrecognized: ${mode}`);
  }
  return null;
}

function settle(promise) {
  return promise.then(
    value => ({ value }),
    error => ({ error }),
  );
}

function lgAbort() {
  return Object.assign(new Error('LG read aborted'), { name: 'AbortError' });
}

export function openSocket({ host, port = 3001, certFingerprint = '', timeoutMs = 2500, signal } = {}) {
  host = assertHost(host);
  const pin = assertFingerprint(certFingerprint);
  return new Promise((resolve, reject) => {
    let settled = false;
    let pinError;
    let timer;
    const checkServerIdentity = (_hostname, cert) => checkLgFingerprint(cert, pin);

    const fail = (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      if (ws) {
        ws.removeAllListeners();
        ws.on('error', () => {});
        try { ws.terminate(); } catch {}
      }
      reject(error instanceof Error ? error : new Error(String(error || 'LG TV connection failed')));
    };

    const succeed = (socket) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      resolve(socket);
    };

    let ws;
    const onAbort = () => fail(lgAbort());
    if (signal?.aborted) {
      queueMicrotask(onAbort);
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const options = {
      rejectUnauthorized: false,
      handshakeTimeout: timeoutMs,
      checkServerIdentity,
      createConnection: (tlsOptions) => {
        tlsOptions.path = undefined;
        if (!tlsOptions.servername && tlsOptions.servername !== '') {
          tlsOptions.servername = net.isIP(tlsOptions.host) ? '' : tlsOptions.host;
        }
        const socket = tls.connect({
          ...tlsOptions,
          rejectUnauthorized: false,
          checkServerIdentity,
        });
        const emit = socket.emit.bind(socket);
        socket.emit = (event, ...args) => {
          if (event === 'secureConnect' && !socket.destroyed) {
            const cert = socket.getPeerCertificate(false);
            const error = checkServerIdentity(tlsOptions.servername || tlsOptions.host, cert);
            if (error) {
              pinError = error;
              socket.destroy(error);
              return false;
            }
          }
          return emit(event, ...args);
        };
        return socket;
      },
    };

    try {
      ws = new WebSocket(`wss://${net.isIPv6(host) ? `[${host}]` : host}:${port}`, options);
    } catch (error) {
      queueMicrotask(() => fail(error));
      return;
    }

    timer = setTimeout(() => fail(new Error(`LG TV timeout (${host})`)), timeoutMs);

    const onError = (error) => fail(pinError || error);
    const onUnexpected = () => fail(pinError || new Error(`LG TV rejected WebSocket (${host})`));

    ws.once('open', () => {
      const cert = ws._socket?.getPeerCertificate?.(false);
      const error = checkServerIdentity(host, cert);
      if (error) {
        fail(error);
        return;
      }
      ws.peerFingerprint256 = cert?.fingerprint256 || '';
      ws.removeListener('error', onError);
      ws.removeListener('unexpected-response', onUnexpected);
      succeed(ws);
    });
    ws.once('error', onError);
    ws.once('unexpected-response', onUnexpected);
  });
}

export class LgClient {
  constructor({
    host,
    clientKey,
    certFingerprint = '',
    timeoutMs = 2500,
    retryCooldownMs = 15000,
    port = 3001,
    now = Date.now,
    openSocket: connect,
    log,
  } = {}) {
    this.host = host;
    this.clientKey = clientKey;
    this.certFingerprint = certFingerprint;
    this.timeoutMs = timeoutMs;
    this.retryCooldownMs = retryCooldownMs;
    this.port = port;
    this.now = now;
    this.connect = connect || openSocket;
    this.log = log || ((level, message) => {
      const line = `${new Date().toISOString()} ${message}`;
      if (level === 'error') console.error(line);
      else console.log(line);
    });
    this.ws = null;
    this.connecting = null;
    this.connectController = null;
    this.readers = new Set();
    this.generation = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.nextConnectAt = 0;
    this.down = false;
    this.pinWarned = false;
  }

  warnPinRequired() {
    if (this.pinWarned) return;
    this.pinWarned = true;
    this.log('error', LG_PIN_REQUIRED);
  }

  get enabled() {
    return Boolean(this.host && this.clientKey);
  }

  close() {
    this.generation += 1;
    this.readers.clear();
    this.connectController?.abort();
    this.connectController = null;
    this.disconnect();
  }

  disconnect() {
    this.connecting = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => {});
      try {
        if (typeof ws.terminate === 'function') ws.terminate();
        else ws.close?.();
      } catch {}
    }
    const pending = this.pending;
    this.pending = new Map();
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error('LG TV socket closed'));
    }
  }

  dropReader(reader, { aborted = false } = {}) {
    if (!this.readers.has(reader)) return;
    this.readers.delete(reader);
    if (aborted && this.readers.size === 0) {
      this.connectController?.abort();
      this.disconnect();
    }
  }

  noteTransition(ok, error) {
    if (!ok) {
      if (this.down) return;
      this.down = true;
      this.log('error', `LG unavailable: ${error?.message || 'request failed'}`);
      return;
    }
    if (!this.down) return;
    this.down = false;
    this.log('info', 'LG recovered');
  }

  connectionFailed(error) {
    this.close();
    this.nextConnectAt = this.now() + this.retryCooldownMs;
    this.noteTransition(false, error);
  }

  async ensureConnected() {
    if (this.clientKey && !hasValidFingerprint(this.certFingerprint)) {
      throw new Error(LG_PIN_REQUIRED);
    }
    if (this.connecting) return this.connecting;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.now() < this.nextConnectAt) return;
    const generation = this.generation;
    const controller = new AbortController();
    const connecting = this.register(generation, controller);
    this.connecting = connecting;
    this.connectController = controller;
    try {
      await connecting;
    } catch (error) {
      const aborted = error?.name === 'AbortError' || controller.signal.aborted;
      if (this.generation === generation && !aborted) this.connectionFailed(error);
      throw error;
    } finally {
      if (this.connecting === connecting) {
        this.connecting = null;
        this.connectController = null;
      }
    }
  }

  discardSocket(ws) {
    if (!ws) return;
    ws.on?.('error', () => {});
    try {
      if (typeof ws.terminate === 'function') ws.terminate();
      else ws.close?.();
    } catch {}
  }

  async register(generation, controller) {
    const signal = controller.signal;
    const ws = await this.connect({
      host: this.host,
      port: this.port,
      certFingerprint: this.certFingerprint,
      timeoutMs: this.timeoutMs,
      signal,
    });
    if (generation !== this.generation) {
      this.discardSocket(ws);
      return;
    }
    if (signal.aborted || this.readers.size === 0) {
      this.discardSocket(ws);
      throw lgAbort();
    }
    this.ws = ws;
    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      const entry = this.pending.get(String(msg?.id));
      if (!entry) return;
      this.pending.delete(String(msg?.id));
      clearTimeout(entry.timer);
      if (msg.type === 'error') entry.reject(new Error(msg.error || 'LG SSAP error'));
      else entry.resolve(msg);
    });
    ws.on('close', () => {
      if (this.ws === ws) this.connectionFailed(new Error('LG TV socket closed'));
    });
    ws.on('error', error => {
      if (this.ws === ws) this.connectionFailed(error);
    });

    const reg = await this.send('register', undefined, { 'client-key': this.clientKey }, { signal });
    if (reg?.type !== 'registered') {
      throw new Error(`LG TV registration failed (${reg?.type})`);
    }
  }

  send(type, uri, payload, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(lgAbort());
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('LG TV not connected'));
    }
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => finish(reject, lgAbort());
      const timer = setTimeout(() => {
        finish(reject, new Error(`LG TV timeout on ${uri || type}`));
      }, this.timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (value) => finish(resolve, value),
        reject: (error) => finish(reject, error),
      });
      if (signal) {
        if (signal.aborted) {
          finish(reject, lgAbort());
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      try {
        this.ws.send(JSON.stringify({ id, type, uri, payload }), error => {
          if (!error) return;
          finish(reject, error);
        });
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  async readVideoState({ signal } = {}) {
    if (signal?.aborted) throw lgAbort();
    if (this.host && this.clientKey && !hasValidFingerprint(this.certFingerprint)) {
      this.warnPinRequired();
      return null;
    }
    if (!this.enabled) return null;
    // Cooldown must return before the failure catch, or every poll extends nextConnectAt.
    if (this.now() < this.nextConnectAt) return null;
    if (signal?.aborted) throw lgAbort();
    const generation = this.generation;
    const reader = {};
    this.readers.add(reader);
    let onAbort = null;
    let rejectAbort = null;
    const abortPromise = signal
      ? new Promise((_, reject) => { rejectAbort = reject; })
      : null;
    abortPromise?.catch(() => {});
    onAbort = () => {
      this.dropReader(reader, { aborted: true });
      rejectAbort?.(lgAbort());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) throw lgAbort();
      const connected = this.ensureConnected();
      connected.catch(() => {});
      if (abortPromise) await Promise.race([connected, abortPromise]);
      else await connected;
      if (signal?.aborted) throw lgAbort();
      if (generation !== this.generation) return null;
      if (!this.readers.has(reader)) throw lgAbort();
      if (this.now() < this.nextConnectAt || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return null;
      }
      const [powerResult, pictureResult] = await Promise.all([
        settle(this.send('request', 'ssap://com.webos.service.tvpower/power/getPowerState', undefined, { signal })),
        settle(this.send('request', 'ssap://settings/getSystemSettings', {
          category: 'picture',
          keys: ['pictureMode'],
        }, { signal })),
      ]);
      if (signal?.aborted) throw lgAbort();
      if (generation !== this.generation) return null;
      if (powerResult.error) throw powerResult.error;
      const powerMsg = powerResult.value;
      const powerKind = lgPowerStatus(powerMsg?.payload?.state);
      if (powerKind === 'unknown') return null;
      if (powerKind === 'inactive') {
        this.noteTransition(true);
        return {
          power: String(powerMsg.payload.state).trim(),
          dynamicRange: null,
          pictureMode: null,
          appId: null,
        };
      }
      const pictureMode = pictureResult.error
        ? null
        : (pictureResult.value?.payload?.settings?.pictureMode || null);
      this.noteTransition(true);
      return {
        power: 'Active',
        dynamicRange: classifyDynamicRange(pictureMode),
        pictureMode,
        appId: null,
      };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw lgAbort();
      if (generation !== this.generation) return null;
      this.connectionFailed(error);
      return null;
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      this.dropReader(reader);
    }
  }
}

export async function readLgOnce({
  host,
  clientKey,
  certFingerprint = '',
  timeoutMs = 2500,
  port = 3001,
  signal,
  openSocket: connect,
} = {}) {
  assertClientKeyPinned({ host, clientKey, certFingerprint });
  if (signal?.aborted) throw lgAbort();
  const client = new LgClient({
    host,
    clientKey,
    certFingerprint,
    timeoutMs,
    retryCooldownMs: 0,
    port,
    ...(connect && { openSocket: connect }),
  });
  const onAbort = () => client.close();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const state = await client.readVideoState({ signal });
    if (!state || state.power !== 'Active') return state;
    try {
      const appMsg = await client.send(
        'request',
        'ssap://com.webos.applicationManager/getForegroundAppInfo',
        undefined,
        { signal },
      );
      return { ...state, appId: appMsg.payload?.appId || null };
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw lgAbort();
      return state;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    client.close();
  }
}

export async function upsertEnvFile(envPath, updates, { guardPin = false, rotate = false } = {}) {
  for (const [key, value] of Object.entries(updates)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || /[\r\n\0]/u.test(value)) {
      throw new Error('Invalid single-line .env assignment');
    }
  }
  const target = path.resolve(envPath);
  const lockPath = target + '.lock';
  let lock;
  try {
    lock = await open(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Another .env update holds ' + lockPath + '. Retry when it finishes, or remove the lock after confirming its writer has stopped.');
  }
  let installed = false;
  try {
    let envText = '';
    try {
      envText = await readFile(target, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const originalParsed = parseEnv(envText);
    const changes = { ...updates };
    if (guardPin && Object.hasOwn(changes, 'LG_TV_CERT_FINGERPRINT')) {
      const existing = readEnvAssignment(envText, 'LG_TV_CERT_FINGERPRINT');
      if (existing && storedFingerprintMatches(existing, changes.LG_TV_CERT_FINGERPRINT)) {
        delete changes.LG_TV_CERT_FINGERPRINT;
      } else if (existing && !rotate) {
        throw new Error('Refusing to overwrite LG_TV_CERT_FINGERPRINT because it does not match the TV certificate. Pass --rotate to replace it.');
      }
    }
    if (!Object.keys(changes).length) return false;
    // guardPin drops an already-matching pin from changes, so expected still carries it and every unrelated key.
    const expected = { ...originalParsed, ...changes };
    const keys = new Set(Object.keys(changes));
    const kept = splitEnvLines(envText).filter(line => !keys.has(matchEnvAssignment(line)?.key));
    while (kept.length && kept.at(-1) === '') kept.pop();
    const body = [...kept, ...Object.entries(changes).map(([key, value]) => key + '=' + value), ''].join('\n');
    const verified = parseEnv(body);
    const expectedKeys = Object.keys(expected);
    const verifiedKeys = Object.keys(verified);
    if (
      expectedKeys.length !== verifiedKeys.length
      || expectedKeys.some(key => !Object.hasOwn(verified, key) || verified[key] !== expected[key])
    ) {
      throw new Error('Refusing to write .env because the rewrite did not round-trip through the environment parser');
    }
    await lock.writeFile(body);
    await lock.chmod(0o600);
    await rename(lockPath, target);
    installed = true;
    return true;
  } finally {
    try {
      await lock.close();
    } finally {
      if (!installed) await unlink(lockPath);
    }
  }
}

export function readPeerFingerprint({ host, port = 3001, timeoutMs = 5000 } = {}) {
  host = assertHost(host);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      fn(value);
    };
    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      finish(reject, new Error(`LG TV certificate probe timed out (${host})`));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate(false);
      const fingerprint = cert?.fingerprint256 || '';
      if (!fingerprint) {
        finish(reject, new Error(`LG TV presented no certificate fingerprint (${host})`));
        return;
      }
      finish(resolve, fingerprint);
    });
    socket.once('error', error => finish(reject, error));
  });
}

export function unquoteEnvValue(raw) {
  const value = String(raw ?? '').trim();
  if (/^["'`]/.test(value)) {
    const end = value.indexOf(value[0], 1);
    if (end > 0) return value.slice(1, end).trim();
  }
  return value.split('#', 1)[0].trim();
}

export function matchEnvAssignment(line) {
  const match = String(line).match(/^\s*(?:export +)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/s);
  if (!match) return undefined;
  return { key: match[1], value: unquoteEnvValue(match[2]) };
}

export function readEnvAssignment(text, key) {
  const source = String(text ?? '');
  splitEnvLines(source);
  const parsed = parseEnv(source);
  return Object.hasOwn(parsed, key) ? parsed[key] : undefined;
}

export async function pinLgCert({
  host,
  envPath = '.env',
  port = 3001,
  timeoutMs = 5000,
  rotate = false,
  readFingerprint = readPeerFingerprint,
} = {}) {
  host = assertHost(host);
  const fingerprint = assertFingerprint(await readFingerprint({ host, port, timeoutMs }));
  const updated = await upsertEnvFile(envPath, { LG_TV_CERT_FINGERPRINT: fingerprint }, { guardPin: true, rotate });
  return { fingerprint, updated };
}

export async function pairLg({
  host,
  envPath = '.env',
  timeoutMs = 65000,
  certFingerprint = '',
  port = 3001,
  openSocket: connect = openSocket,
  readFingerprint = readPeerFingerprint,
} = {}) {
  host = assertHost(host);
  let envText = '';
  try {
    envText = await readFile(envPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const storedPin = readEnvAssignment(envText, 'LG_TV_CERT_FINGERPRINT');
  let pinnedFingerprint;
  if (storedPin) {
    if (!validateCertFingerprint(storedPin) || (certFingerprint && !storedFingerprintMatches(storedPin, certFingerprint))) {
      throw new Error('Refusing to overwrite LG_TV_CERT_FINGERPRINT because it does not match the TV certificate. Pass --rotate to replace it.');
    }
    pinnedFingerprint = assertFingerprint(storedPin);
  } else if (certFingerprint) {
    pinnedFingerprint = assertFingerprint(certFingerprint);
  } else {
    pinnedFingerprint = assertFingerprint(await readFingerprint({ host, port, timeoutMs: Math.min(timeoutMs, 4000) }));
  }
  const ws = await connect({
    host,
    port,
    certFingerprint: pinnedFingerprint,
    timeoutMs: Math.min(timeoutMs, 4000),
  });
  let timer;
  try {
    const clientKey = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      timer = setTimeout(() => finish(reject, new Error('LG TV pairing timed out')), timeoutMs);
      if (!fingerprintsMatch(ws.peerFingerprint256 || '', pinnedFingerprint)) {
        finish(reject, new Error('LG TV certificate fingerprint mismatch'));
        return;
      }
      ws.on('message', raw => {
        let msg;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        if (msg?.id !== 'reg') return;
        if (msg.type === 'response' && msg.payload?.pairingType === 'PROMPT') {
          console.log('Pairing prompt displayed on LG TV — click Accept with your remote.');
        } else if (msg.type === 'registered' && msg.payload?.['client-key']) {
          finish(resolve, msg.payload['client-key']);
        } else if (msg.type === 'error') {
          finish(reject, new Error(`LG pairing error: ${msg.error}`));
        }
      });
      ws.once('error', error => finish(reject, error));
      ws.once('close', () => {
        finish(reject, new Error('LG TV closed connection before pairing completed'));
      });
      ws.send(JSON.stringify({
        id: 'reg',
        type: 'register',
        payload: { forcePairing: false, pairingType: 'PROMPT', manifest: PAIRING_MANIFEST },
      }));
    });

    const key = validateClientKey(clientKey);
    await upsertEnvFile(envPath, {
      LG_TV_IP: host,
      LG_CLIENT_KEY: key,
      LG_TV_CERT_FINGERPRINT: pinnedFingerprint,
    }, { guardPin: true });
    return key;
  } finally {
    clearTimeout(timer);
    try { ws.close(); } catch {}
  }
}
