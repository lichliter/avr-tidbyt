import { readFile } from 'node:fs/promises';
import { BlockList, isIP, isIPv6 } from 'node:net';
import path from 'node:path';

const SOURCE_TYPES = ['yamaha', 'lg', 'appletv', 'sonos'];
const SECRET_KEY = /token|secret|key|credential|password/i;
const DISPLAY_ID = /^[a-zA-Z0-9_-]{1,64}$/;
const TIDBYT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ROOT_KEYS = new Set(['displays']);
const DISPLAY_KEYS = new Set(['id', 'tidbyt', 'sources', 'pollMs', 'timeoutMs', 'priority']);
const TIDBYT_KEYS = new Set(['deviceId', 'deviceIdEnv', 'tokenEnv', 'installationId', 'background']);
const SOURCE_KEYS = {
  yamaha: new Set(['type', 'host']),
  sonos: new Set(['type', 'host', 'port', 'whenInputs']),
  lg: new Set(['type', 'host', 'whenInputs', 'clientKeyEnv', 'certFingerprintEnv']),
  appletv: new Set(['type', 'host', 'whenInputs', 'airplayCredentialsEnv', 'companionCredentialsEnv']),
};
const ENV_PATTERNS = {
  tokenEnv: /^TIDBYT_API_TOKEN(?:_[A-Z0-9_]+)?$/,
  deviceIdEnv: /^TIDBYT_DEVICE_ID(?:_[A-Z0-9_]+)?$/,
  clientKeyEnv: /^LG_CLIENT_KEY(?:_[A-Z0-9_]+)?$/,
  certFingerprintEnv: /^LG_TV_CERT_FINGERPRINT(?:_[A-Z0-9_]+)?$/,
  airplayCredentialsEnv: /^APPLE_TV_AIRPLAY_CREDENTIALS(?:_[A-Z0-9_]+)?$/,
  companionCredentialsEnv: /^APPLE_TV_COMPANION_CREDENTIALS(?:_[A-Z0-9_]+)?$/,
};
const LOCAL_HTTP_HOSTS = new BlockList();
LOCAL_HTTP_HOSTS.addSubnet('127.0.0.0', 8, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('10.0.0.0', 8, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('172.16.0.0', 12, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('192.168.0.0', 16, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('169.254.0.0', 16, 'ipv4');
LOCAL_HTTP_HOSTS.addSubnet('100.64.0.0', 10, 'ipv4');
LOCAL_HTTP_HOSTS.addAddress('::1', 'ipv6');
LOCAL_HTTP_HOSTS.addSubnet('fc00::', 7, 'ipv6');
LOCAL_HTTP_HOSTS.addSubnet('fe80::', 10, 'ipv6');
const MAX_TIMER_MS = 2147483647;
const PRIORITY_KEYS = ['nowPlaying', 'label', 'video', 'audioCodec', 'sampleRate', 'bitDepth', 'bitrate'];
const KNOWN_KEYS = new Set([
  ...ROOT_KEYS,
  ...DISPLAY_KEYS,
  ...TIDBYT_KEYS,
  ...SOURCE_KEYS.yamaha,
  ...SOURCE_KEYS.sonos,
  ...SOURCE_KEYS.lg,
  ...SOURCE_KEYS.appletv,
  ...PRIORITY_KEYS,
]);

export let pollMs = 4000;
export let timeoutMs = 5000;

export function parseMillisEnv(name, raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isInteger(value) || value < 1000 || value > MAX_TIMER_MS) {
    throw new Error(`${name} must be an integer from 1000 to ${MAX_TIMER_MS}`);
  }
  return value;
}

export function applyTiming() {
  pollMs = parseMillisEnv('POLL_MS', process.env.POLL_MS, 4000);
  timeoutMs = parseMillisEnv('TIMEOUT_MS', process.env.TIMEOUT_MS, 5000);
}

function assertKeys(object, allowed, where) {
  for (const key of Object.keys(object)) {
    if (allowed.has(key)) continue;
    if (SECRET_KEY.test(key)) {
      throw new Error(`${where} must not contain ${key}; store secrets in .env`);
    }
    throw new Error(`${where} has unknown field ${key}`);
  }
}

function isLocalHttpHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const address = bare.split('%')[0];
  if (address === 'localhost' || address.endsWith('.local')) return true;
  const family = isIP(address);
  if (family === 4) return LOCAL_HTTP_HOSTS.check(address, 'ipv4');
  if (family === 6) return LOCAL_HTTP_HOSTS.check(address, 'ipv6');
  return false;
}

export function assertTidbytApiBase(value) {
  const text = String(value || '').trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('TIDBYT_API_BASE is invalid');
  }
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(text)) {
    throw new Error('TIDBYT_API_BASE must not include credentials, a query, or a fragment');
  }
  if (url.protocol === 'https:') return url.href.replace(/\/+$/, '');
  if (url.protocol === 'http:' && isLocalHttpHost(url.hostname)) return url.href.replace(/\/+$/, '');
  throw new Error('TIDBYT_API_BASE must be https, or http only for a local or private host');
}

export function assertTidbytId(value, where) {
  if (typeof value !== 'string' || !TIDBYT_ID.test(value)) {
    throw new Error(`${where} must be a safe identifier`);
  }
  return value;
}

function assertHost(host, where) {
  if (typeof host !== 'string' || !host.trim()) {
    throw new Error(`${where} host must be a non-empty string`);
  }
  if (host !== host.trim() || /[\s\x00-\x1f\x7f]/u.test(host)) {
    throw new Error(`${where} host is invalid`);
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1);
    if (!isIPv6(inner)) throw new Error(`${where} host is invalid`);
    return inner;
  }
  if (isIP(host)) return host;
  if (/^[a-z][a-z0-9+.-]*:/i.test(host) || /[\/\\@?#\[\]]/.test(host)) {
    throw new Error(`${where} host is invalid`);
  }
  if (host.split(':').length === 2) {
    throw new Error(`${where} host is invalid`);
  }
  return host;
}

function assertNoSecrets(value, where) {
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecrets(item, where);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (!KNOWN_KEYS.has(key) && SECRET_KEY.test(key)) {
      throw new Error(`${where} must not contain ${key}; store secrets in .env`);
    }
    assertNoSecrets(child, where);
  }
}

function requiredText(value, where) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${where} must be a non-empty string`);
  }
  return value.trim();
}

function envName(value, where, pattern) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Error(`${where} must name an environment variable matching ${pattern}`);
  }
  return value;
}

function envValue(env, name) {
  if (!name) return '';
  const value = env[name];
  return value == null ? '' : String(value);
}

function millis(value, where) {
  if (value == null || value === '') return undefined;
  const number = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(number) || number < 1000 || number > MAX_TIMER_MS) {
    throw new Error(`${where} must be an integer from 1000 to ${MAX_TIMER_MS}`);
  }
  return number;
}

function stringList(value, where) {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${where} must be an array of non-empty strings`);
  }
  return value.map(item => item.trim());
}

function optionalPort(value, where) {
  if (value == null || value === '') return undefined;
  const port = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${where} must be a port from 1 to 65535`);
  }
  return port;
}

function backgroundValue(value, fallback) {
  const raw = value == null || value === '' ? fallback : value;
  const text = String(raw);
  if (text !== 'true' && text !== 'false') {
    throw new Error('TIDBYT_BACKGROUND must be true or false');
  }
  return text;
}

function parsePriority(priority, where) {
  if (priority == null) return undefined;
  if (!priority || typeof priority !== 'object' || Array.isArray(priority)) {
    throw new Error(`${where} priority must be an object`);
  }
  const parsed = {};
  for (const [key, value] of Object.entries(priority)) {
    if (!PRIORITY_KEYS.includes(key)) throw new Error(`${where} priority has unknown field ${key}`);
    if (!Array.isArray(value) || value.some(item => !SOURCE_TYPES.includes(item))) {
      throw new Error(`${where} priority.${key} must be an array of source types`);
    }
    parsed[key] = [...value];
  }
  return parsed;
}

function resolveTidbyt(tidbyt, env, { displayId, legacy = false }) {
  const block = tidbyt && typeof tidbyt === 'object' && !Array.isArray(tidbyt) ? tidbyt : {};
  if (!legacy) assertKeys(block, TIDBYT_KEYS, `Display ${displayId} tidbyt`);
  const deviceIdEnv = envName(block.deviceIdEnv, `Display ${displayId} tidbyt.deviceIdEnv`, ENV_PATTERNS.deviceIdEnv);
  const explicitDevice = block.deviceId !== undefined
    ? requiredText(block.deviceId, `Display ${displayId} tidbyt.deviceId`)
    : '';
  if (!legacy && !explicitDevice && !deviceIdEnv) {
    throw new Error(`Display ${displayId} tidbyt requires deviceId or deviceIdEnv`);
  }
  const deviceId = explicitDevice || envValue(env, deviceIdEnv || (legacy ? 'TIDBYT_DEVICE_ID' : ''));
  if (!legacy && !deviceId) {
    throw new Error(`Display ${displayId} tidbyt requires deviceId or deviceIdEnv`);
  }
  if (deviceId) assertTidbytId(deviceId, `Display ${displayId} tidbyt.deviceId`);
  const tokenEnv = envName(block.tokenEnv, `Display ${displayId} tidbyt.tokenEnv`, ENV_PATTERNS.tokenEnv) || 'TIDBYT_API_TOKEN';
  const installationId = block.installationId !== undefined
    ? requiredText(block.installationId, `Display ${displayId} tidbyt.installationId`)
    : (legacy ? (env.TIDBYT_INSTALLATION_ID || 'yamahaavr') : displayId);
  assertTidbytId(installationId, `Display ${displayId} tidbyt.installationId`);
  return {
    deviceId,
    apiToken: envValue(env, tokenEnv),
    installationId,
    background: backgroundValue(block.background, env.TIDBYT_BACKGROUND ?? 'true'),
    apiBase: assertTidbytApiBase(env.TIDBYT_API_BASE || 'https://api.tidbyt.com/v0/devices'),
  };
}

function parseSource(source, env, where) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error(`${where} must be an object`);
  }
  if (!SOURCE_TYPES.includes(source.type)) {
    throw new Error(`${where} type must be one of ${SOURCE_TYPES.join(', ')}`);
  }
  assertKeys(source, SOURCE_KEYS[source.type], where);
  const host = assertHost(source.host, where);
  const whenInputs = stringList(source.whenInputs, `${where} whenInputs`);
  const parsed = { type: source.type, host };
  if (whenInputs) parsed.whenInputs = whenInputs;
  if (source.type === 'sonos') {
    const port = optionalPort(source.port, `${where} port`);
    if (port) parsed.port = port;
  }
  if (source.type === 'lg') {
    const clientKeyEnv = envName(source.clientKeyEnv, `${where} clientKeyEnv`, ENV_PATTERNS.clientKeyEnv) || 'LG_CLIENT_KEY';
    const certFingerprintEnv = envName(source.certFingerprintEnv, `${where} certFingerprintEnv`, ENV_PATTERNS.certFingerprintEnv) || 'LG_TV_CERT_FINGERPRINT';
    parsed.clientKey = envValue(env, clientKeyEnv);
    parsed.certFingerprint = envValue(env, certFingerprintEnv);
  }
  if (source.type === 'appletv') {
    const airplayCredentialsEnv = envName(source.airplayCredentialsEnv, `${where} airplayCredentialsEnv`, ENV_PATTERNS.airplayCredentialsEnv) || 'APPLE_TV_AIRPLAY_CREDENTIALS';
    const companionCredentialsEnv = envName(source.companionCredentialsEnv, `${where} companionCredentialsEnv`, ENV_PATTERNS.companionCredentialsEnv) || 'APPLE_TV_COMPANION_CREDENTIALS';
    parsed.airplayCredentials = envValue(env, airplayCredentialsEnv);
    parsed.companionCredentials = envValue(env, companionCredentialsEnv);
  }
  return parsed;
}

function parseDisplay(display, env, ids, index) {
  if (!display || typeof display !== 'object' || Array.isArray(display)) {
    throw new Error(`displays[${index}] must be an object`);
  }
  assertKeys(display, DISPLAY_KEYS, `displays[${index}]`);
  const id = display.id;
  if (typeof id !== 'string' || !DISPLAY_ID.test(id)) {
    throw new Error(`displays[${index}] id must match ${DISPLAY_ID}`);
  }
  if (ids.has(id)) throw new Error(`Duplicate display id ${id}`);
  ids.add(id);
  if (!Array.isArray(display.sources) || display.sources.length === 0) {
    throw new Error(`Display ${id} sources must be a non-empty array`);
  }
  const sources = display.sources.map((source, sourceIndex) => parseSource(source, env, `Display ${id} source ${sourceIndex}`));
  const seenTypes = new Set();
  for (const source of sources) {
    if (seenTypes.has(source.type)) {
      throw new Error(`Display ${id} has duplicate source type ${source.type}`);
    }
    seenTypes.add(source.type);
  }
  if (!seenTypes.has('yamaha')) {
    for (const source of sources) {
      if (source.whenInputs != null) {
        throw new Error(`Display ${id} source ${source.type} cannot use whenInputs without a yamaha source`);
      }
    }
  }
  const pollMs = millis(display.pollMs, `Display ${id} pollMs`);
  const timeoutMs = millis(display.timeoutMs, `Display ${id} timeoutMs`);
  const priority = parsePriority(display.priority, `Display ${id}`);
  return {
    id,
    sources,
    tidbyt: resolveTidbyt(display.tidbyt, env, { displayId: id }),
    ...(pollMs != null && { pollMs }),
    ...(timeoutMs != null && { timeoutMs }),
    ...(priority && { priority }),
  };
}

function splitInputs(value) {
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function legacyTidbyt(env, displayId, legacy) {
  return resolveTidbyt({}, env, { displayId, legacy });
}

function legacyDisplay(env) {
  const avr = String(env.AVR_IP || '').trim();
  const standaloneSonos = String(env.SONOS_IP || '').trim();
  if (standaloneSonos && !avr) {
    const port = optionalPort(env.SONOS_PORT, 'SONOS_PORT');
    return {
      id: 'sonos',
      sources: [{
        type: 'sonos',
        host: assertHost(standaloneSonos, 'SONOS_IP'),
        ...(port ? { port } : {}),
      }],
      tidbyt: legacyTidbyt(env, 'sonos', true),
    };
  }
  const sources = [{
    type: 'yamaha',
    host: assertHost(avr || 'yamaha.local', 'AVR_IP'),
  }];
  const lgHost = String(env.LG_TV_IP || '').trim();
  if (lgHost) {
    sources.push({
      type: 'lg',
      host: assertHost(lgHost, 'LG_TV_IP'),
      clientKey: String(env.LG_CLIENT_KEY || ''),
      certFingerprint: String(env.LG_TV_CERT_FINGERPRINT || ''),
      whenInputs: ['hdmi*', 'tv'],
    });
  }
  const appleHost = String(env.APPLE_TV_IP || '').trim();
  if (appleHost) {
    const whenInputs = splitInputs(env.APPLE_TV_INPUT);
    sources.push({
      type: 'appletv',
      host: assertHost(appleHost, 'APPLE_TV_IP'),
      airplayCredentials: String(env.APPLE_TV_AIRPLAY_CREDENTIALS || ''),
      companionCredentials: String(env.APPLE_TV_COMPANION_CREDENTIALS || ''),
      ...(whenInputs.length ? { whenInputs } : { whenInputs: [] }),
    });
  }
  const sonosHost = String(env.SONOS_PORT_IP || '').trim();
  if (sonosHost) {
    sources.push({
      type: 'sonos',
      host: assertHost(sonosHost, 'SONOS_PORT_IP'),
      whenInputs: splitInputs(env.SONOS_PORT_INPUT),
    });
  }
  return {
    id: 'default',
    sources,
    tidbyt: legacyTidbyt(env, 'default', true),
  };
}

export async function loadDisplayConfigs({ configPath, env = process.env, cwd = process.cwd() } = {}) {
  const explicitPath = configPath != null && configPath !== '';
  const explicitEnv = env.DISPLAYS_CONFIG != null && String(env.DISPLAYS_CONFIG).trim() !== '';
  const file = explicitPath
    ? configPath
    : (explicitEnv ? env.DISPLAYS_CONFIG : path.join(cwd, 'displays.json'));
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (explicitEnv || explicitPath) {
        throw new Error(`Display config not found: ${file}`);
      }
      return [legacyDisplay(env)];
    }
    throw error;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Display config is not valid JSON: ${file}`);
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('displays.json must be an object');
  }
  assertNoSecrets(json, 'displays.json');
  assertKeys(json, ROOT_KEYS, 'displays.json');
  if (!Array.isArray(json.displays) || json.displays.length === 0) {
    throw new Error('displays.json displays must be a non-empty array');
  }
  const ids = new Set();
  json.displays.forEach((display, index) => {
    if (!display || typeof display !== 'object' || Array.isArray(display)) return;
    const id = display.id;
    if (typeof id !== 'string' || !DISPLAY_ID.test(id)) return;
    if (ids.has(id)) throw new Error(`Duplicate display id ${id}`);
    ids.add(id);
  });
  ids.clear();
  const displays = json.displays.map((display, index) => parseDisplay(display, env, ids, index));
  const installations = new Map();
  for (const display of displays) {
    const tidbyt = display.tidbyt;
    const key = `${tidbyt.apiBase}\0${tidbyt.deviceId}\0${tidbyt.installationId}`;
    const other = installations.get(key);
    if (other) {
      throw new Error(`Displays ${other} and ${display.id} publish to the same Tidbyt installation`);
    }
    installations.set(key, display.id);
  }
  return displays;
}
