import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { cancelBody, readBoundedBody } from './bounded-body.mjs';

const MAX_ZONE_DEPTH = 16;
const IDLE_TRANSPORT = new Set(['PAUSED_PLAYBACK', 'STOPPED', 'NO_MEDIA_PRESENT']);
const LOSSY_MP3 = new Set(['audio/mpeg', 'audio/mp3', 'mp3']);
const LOSSY_AAC = new Set(['audio/aac', 'audio/aacp', 'mp4a.40.2', 'mp4a.40.5', 'mp4a.40.29', 'aac']);
const LOSSY_OGG = new Set(['audio/ogg', 'application/ogg', 'vorbis', 'ogg']);
const LOSSY_OPUS = new Set(['audio/opus', 'opus']);
const LOSSY_AC3 = new Set(['audio/ac3', 'audio/vnd.dolby.dd-raw', 'ac-3', 'ac3']);
const LOSSY_EAC3 = new Set(['audio/eac3', 'ec-3', 'eac3']);
const LOSSY_ATMOS = new Set(['audio/eac3-joc', 'eac3-joc', 'atmos']);
const LOSSLESS_FLAC = new Set(['audio/flac', 'audio/x-flac', 'flac']);
const LOSSLESS_ALAC = new Set(['audio/alac', 'alac']);
const LOSSLESS_PCM = new Set(['audio/l16', 'audio/pcm', 'pcm', 'lpcm']);
const LOSSLESS_CODEC_NAMES = new Set(['alac', 'flac', 'pcm', 'lpcm']);

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function isTimeout(error) {
  const message = error?.message || '';
  return error?.name === 'TimeoutError'
    || error?.name === 'AbortError'
    || /aborted due to timeout/i.test(message);
}

function entityToChar(hex, dec) {
  const code = hex != null ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
  if (!Number.isInteger(code) || code < 0 || code > 0x10FFFF) return null;
  if (code >= 0xD800 && code <= 0xDBFF) return { high: code };
  if (code >= 0xDC00 && code <= 0xDFFF) return { low: code };
  return { char: String.fromCodePoint(code) };
}

export function decodeXml(value) {
  const source = typeof value === 'string' ? value : '';
  if (!source) return '';
  const re = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([A-Za-z][A-Za-z0-9]+));/g;
  const parts = [];
  let last = 0;
  let pendingHigh = null;
  const flushHigh = () => {
    if (pendingHigh == null) return;
    parts.push(String.fromCharCode(pendingHigh));
    pendingHigh = null;
  };
  for (const match of source.matchAll(re)) {
    if (pendingHigh != null && match.index !== last) flushHigh();
    parts.push(source.slice(last, match.index));
    last = match.index + match[0].length;
    const [, hex, dec, name] = match;
    if (name) {
      flushHigh();
      parts.push(Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : match[0]);
      continue;
    }
    const decoded = entityToChar(hex, dec);
    if (!decoded) {
      flushHigh();
      parts.push(match[0]);
      continue;
    }
    if (decoded.high != null) {
      flushHigh();
      pendingHigh = decoded.high;
      continue;
    }
    if (decoded.low != null && pendingHigh != null) {
      const point = 0x10000 + ((pendingHigh - 0xD800) << 10) + (decoded.low - 0xDC00);
      pendingHigh = null;
      parts.push(String.fromCodePoint(point));
      continue;
    }
    flushHigh();
    if (decoded.low != null) {
      parts.push(String.fromCharCode(decoded.low));
      continue;
    }
    parts.push(decoded.char);
  }
  flushHigh();
  parts.push(source.slice(last));
  return parts.join('');
}

function skipXmlMarkup(source, pos) {
  if (source.startsWith('<![CDATA[', pos)) {
    const end = source.indexOf(']]>', pos + 9);
    return end === -1 ? source.length : end + 3;
  }
  if (source.startsWith('<!--', pos)) {
    const end = source.indexOf('-->', pos + 4);
    return end === -1 ? source.length : end + 3;
  }
  if (source.startsWith('<?', pos)) {
    const end = source.indexOf('?>', pos + 2);
    return end === -1 ? source.length : end + 2;
  }
  if (source.startsWith('<!', pos)) {
    const end = source.indexOf('>', pos + 2);
    return end === -1 ? source.length : end + 1;
  }
  return -1;
}

function readXmlTag(source, pos) {
  const skipped = skipXmlMarkup(source, pos);
  if (skipped !== -1) return { type: 'skip', end: skipped };
  let cursor = pos + 1;
  let closing = false;
  if (source[cursor] === '/') {
    closing = true;
    cursor += 1;
  }
  const nameStart = cursor;
  while (cursor < source.length && /[A-Za-z0-9:_.-]/.test(source[cursor])) cursor += 1;
  if (cursor === nameStart) return { type: 'skip', end: pos + 1 };
  const name = source.slice(nameStart, cursor);
  let quote = '';
  while (cursor < source.length) {
    const ch = source[cursor];
    if (quote) {
      if (ch === quote) quote = '';
      cursor += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cursor += 1;
      continue;
    }
    if (ch === '>') {
      const selfClosing = !closing && source[cursor - 1] === '/';
      return {
        type: closing ? 'close' : selfClosing ? 'self' : 'open',
        name,
        end: cursor + 1,
      };
    }
    cursor += 1;
  }
  return { type: 'skip', end: source.length };
}

export function extractXmlTag(xml, tag) {
  const source = String(xml || '');
  const want = String(tag || '').toLowerCase();
  if (!want) return '';
  let pos = 0;
  while (pos < source.length) {
    const start = source.indexOf('<', pos);
    if (start === -1) return '';
    const token = readXmlTag(source, start);
    if (!token || token.end <= start) return '';
    if (token.type === 'skip' || token.name.toLowerCase() !== want || token.type !== 'open') {
      if (token.end >= source.length) return '';
      pos = token.end;
      continue;
    }
    let depth = 1;
    let cursor = token.end;
    while (cursor < source.length && depth > 0) {
      const next = source.indexOf('<', cursor);
      if (next === -1) return '';
      const inner = readXmlTag(source, next);
      if (!inner || inner.end <= next) return '';
      if (inner.type !== 'skip' && inner.name.toLowerCase() === want) {
        if (inner.type === 'open') depth += 1;
        else if (inner.type === 'close') depth -= 1;
      }
      if (depth === 0) return source.slice(token.end, next);
      if (inner.end >= source.length) return '';
      cursor = inner.end;
    }
    return '';
  }
  return '';
}

export function xmlTag(xml, tag) {
  const raw = extractXmlTag(xml, tag).trim();
  // Captured CDATA sections are literal text. Decode entities only between sections.
  return raw.split(/<!\[CDATA\[([\s\S]*?)\]\]>/)
    .map((part, i) => i % 2 === 1 ? part : decodeXml(part))
    .join('').trim();
}

export function parseSonosStreamInfo(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  const fields = new Map();
  for (const part of text.split(',')) {
    const [key, value] = part.split(':').map(item => item.trim());
    if (key && value != null) fields.set(key.toLowerCase(), value);
  }
  const bd = Number(fields.get('bd'));
  const sr = Number(fields.get('sr'));
  const bitDepth = Number.isInteger(bd) && bd > 0 ? `${bd} BIT` : null;
  let sampleRate = null;
  if (Number.isFinite(sr) && sr > 0) {
    sampleRate = sr >= 1000
      ? `${Number((sr / 1000).toFixed(2))} KHZ`
      : `${Math.round(sr)} HZ`;
  }
  if (!bitDepth && !sampleRate) return null;
  return { bitDepth, sampleRate };
}

export function parseSonosStreamFlags(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return null;
  const fields = new Map();
  for (const part of text.split(',')) {
    const splitAt = part.indexOf(':');
    if (splitAt <= 0) continue;
    const key = part.slice(0, splitAt).trim().toLowerCase();
    const value = part.slice(splitAt + 1).trim();
    if (key && value !== '') fields.set(key, value);
  }
  const info = parseSonosStreamInfo(text);
  const flag = fields.get('l');
  const lossless = flag === '1' ? true : flag === '0' ? false : null;
  if (!info && lossless == null) return null;
  return {
    bitDepth: info?.bitDepth ?? null,
    sampleRate: info?.sampleRate ?? null,
    lossless,
  };
}

function formatHost(host) {
  const value = String(host || '').trim();
  const bare = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  return bare.includes(':') ? `[${bare}]` : bare;
}

function bareHost(value) {
  const text = String(value || '').trim();
  return text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
}

function normalizedIp(value) {
  const bare = bareHost(value).split('%')[0].trim();
  if (!bare || bare.length > 253 || bare.includes('%') || bare.includes('@')) return '';
  const version = isIP(bare);
  if (!version) return '';
  try {
    const hostname = version === 6
      ? new URL(`http://[${bare}]/`).hostname
      : new URL(`http://${bare}/`).hostname;
    const normalized = bareHost(hostname).toLowerCase();
    return isIP(normalized) ? normalized : '';
  } catch {
    return '';
  }
}

function ipv4Parts(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    nums.push(value);
  }
  return nums;
}

function ipv4Kind(ip) {
  const parts = ipv4Parts(ip);
  if (!parts) return '';
  const [a, b] = parts;
  if (a === 127) return 'loopback';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
    return 'prefix24';
  }
  if (a === 100 && b >= 64 && b <= 127) return 'exact';
  return 'public';
}

function sameSlash24(left, right) {
  const a = ipv4Parts(left);
  const b = ipv4Parts(right);
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function ipv6Hextets(ip) {
  const bare = String(ip || '').split('%')[0].toLowerCase();
  if (!bare || bare.includes('.')) return null;
  const halves = bare.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side) => {
    if (!side) return [];
    const parts = side.split(':');
    const nums = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      nums.push(Number.parseInt(part, 16));
    }
    return nums;
  };
  const head = parseSide(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parseSide(halves[1]);
  if (!tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
}

function ipv6Kind(ip) {
  const parts = ipv6Hextets(ip);
  if (!parts) return '';
  if (parts[7] === 1 && parts.slice(0, 7).every(part => part === 0)) return 'loopback';
  if ((parts[0] & 0xfe00) === 0xfc00) return 'prefix64';
  if ((parts[0] & 0xffc0) === 0xfe80) return 'prefix64';
  return 'public';
}

function sameSlash64(left, right) {
  const a = ipv6Hextets(left);
  const b = ipv6Hextets(right);
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function speakerIpList(speakerIps) {
  const ips = [];
  for (const candidate of speakerIps || []) {
    const normalized = normalizedIp(candidate);
    if (normalized && !ips.includes(normalized)) ips.push(normalized);
  }
  return ips;
}

function isTrustedCoordinatorIp(hostname, speakerIps) {
  const address = normalizedIp(hostname);
  const speakers = speakerIpList(speakerIps);
  if (!address || !speakers.length) return false;
  const version = isIP(address);
  if (version === 4) {
    const kind = ipv4Kind(address);
    if (kind === 'loopback' || kind === 'exact') return speakers.includes(address);
    if (kind !== 'prefix24') return false;
    return speakers.some(speaker => isIP(speaker) === 4 && ipv4Kind(speaker) === 'prefix24' && sameSlash24(address, speaker));
  }
  if (version === 6) {
    const kind = ipv6Kind(address);
    if (kind === 'loopback') return speakers.includes(address);
    if (kind !== 'prefix64') return false;
    return speakers.some(speaker => isIP(speaker) === 6 && ipv6Kind(speaker) === 'prefix64' && sameSlash64(address, speaker));
  }
  return false;
}

function isNameStart(ch) {
  return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_' || ch === ':';
}

function isNameChar(ch) {
  return isNameStart(ch) || (ch >= '0' && ch <= '9') || ch === '.' || ch === '-';
}

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function parseAttrs(tagText) {
  const source = String(tagText || '');
  const attrs = {};
  let cursor = 0;
  if (source[cursor] === '<') {
    cursor += 1;
    if (source[cursor] === '/') cursor += 1;
    if (!isNameStart(source[cursor] || '')) throw malformedZoneXml();
    cursor += 1;
    while (cursor < source.length && isNameChar(source[cursor])) cursor += 1;
  }
  while (cursor < source.length) {
    while (cursor < source.length && isSpace(source[cursor])) cursor += 1;
    if (cursor >= source.length) break;
    const ch = source[cursor];
    if (ch === '>') break;
    if (ch === '/' && source[cursor + 1] === '>') break;
    if (!isNameStart(ch)) throw malformedZoneXml();
    const nameStart = cursor;
    cursor += 1;
    while (cursor < source.length && isNameChar(source[cursor])) cursor += 1;
    const name = source.slice(nameStart, cursor);
    while (cursor < source.length && isSpace(source[cursor])) cursor += 1;
    if (source[cursor] !== '=') throw malformedZoneXml();
    cursor += 1;
    while (cursor < source.length && isSpace(source[cursor])) cursor += 1;
    const quote = source[cursor];
    if (quote !== '"' && quote !== "'") throw malformedZoneXml();
    cursor += 1;
    const valueStart = cursor;
    while (cursor < source.length && source[cursor] !== quote) cursor += 1;
    if (cursor >= source.length) throw malformedZoneXml();
    const key = name.toLowerCase();
    if (Object.hasOwn(attrs, key)) throw malformedZoneXml();
    attrs[key] = decodeXml(source.slice(valueStart, cursor));
    cursor += 1;
    if (cursor < source.length) {
      const next = source[cursor];
      const end = next === '>' || (next === '/' && source[cursor + 1] === '>');
      if (!end && !isSpace(next)) throw malformedZoneXml();
    }
  }
  return attrs;
}

function malformedZoneXml() {
  return new Error('Sonos ZoneGroupState XML is malformed');
}

function skipZoneMarkup(source, pos) {
  if (source.startsWith('<![CDATA[', pos)) {
    const end = source.indexOf(']]>', pos + 9);
    if (end === -1) throw malformedZoneXml();
    return end + 3;
  }
  if (source.startsWith('<!--', pos)) {
    const end = source.indexOf('-->', pos + 4);
    if (end === -1) throw malformedZoneXml();
    return end + 3;
  }
  if (source.startsWith('<?', pos)) {
    const end = source.indexOf('?>', pos + 2);
    if (end === -1) throw malformedZoneXml();
    return end + 2;
  }
  if (source.startsWith('<!', pos)) {
    const end = source.indexOf('>', pos + 2);
    if (end === -1) throw malformedZoneXml();
    return end + 1;
  }
  return -1;
}

function parseCoordinatorLocation(location, expectedPort, speakerIps) {
  let url;
  try {
    url = new URL(String(location || ''));
  } catch {
    return null;
  }
  if (url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const port = url.port ? Number(url.port) : 80;
  if (!Number.isInteger(port) || port !== Number(expectedPort)) return null;
  const host = normalizedIp(url.hostname);
  if (!host || !isTrustedCoordinatorIp(host, speakerIps)) return null;
  return { host, port };
}

function scanZoneGroups(zoneXml) {
  const source = String(zoneXml || '');
  const groups = [];
  const stack = [];
  const groupStack = [];
  let pos = 0;
  while (pos < source.length) {
    const start = source.indexOf('<', pos);
    if (start === -1) break;
    const skipped = skipZoneMarkup(source, start);
    if (skipped !== -1) {
      pos = skipped;
      continue;
    }
    const token = readXmlTag(source, start);
    if (!token || token.end <= start || token.type === 'skip') throw malformedZoneXml();
    const name = token.name.toLowerCase();
    if (token.type === 'open' || token.type === 'self') {
      if (stack.length + 1 > MAX_ZONE_DEPTH) {
        throw new Error('Sonos ZoneGroupState XML is nested too deeply');
      }
    }
    const attrs = token.type === 'close' ? null : parseAttrs(source.slice(start, token.end));
    if (token.type === 'open') {
      stack.push(name);
      if (name === 'zonegroup') {
        const group = { attrs, members: [], satellites: [] };
        groups.push(group);
        groupStack.push(group);
      } else if (groupStack.length && name === 'zonegroupmember') {
        groupStack[groupStack.length - 1].members.push({ attrs });
      } else if (groupStack.length && name === 'satellite') {
        groupStack[groupStack.length - 1].satellites.push({ attrs });
      }
    } else if (token.type === 'self') {
      if (name === 'zonegroup') groups.push({ attrs, members: [], satellites: [] });
      else if (groupStack.length && name === 'zonegroupmember') {
        groupStack[groupStack.length - 1].members.push({ attrs });
      } else if (groupStack.length && name === 'satellite') {
        groupStack[groupStack.length - 1].satellites.push({ attrs });
      }
    } else if (token.type === 'close') {
      const open = stack.pop();
      if (open !== name) throw malformedZoneXml();
      if (name === 'zonegroup') {
        if (!groupStack.length) throw malformedZoneXml();
        groupStack.pop();
      }
    }
    pos = token.end;
  }
  if (stack.length) throw malformedZoneXml();
  return groups;
}

function rejectCoordinator(strict) {
  if (strict) throw new Error('Sonos coordinator could not be identified');
  return null;
}

function findCoordinator(zoneXml, speakerIps, port, { strict = false } = {}) {
  const wanted = new Set(speakerIpList(speakerIps));
  if (!wanted.size) return null;
  const groups = scanZoneGroups(zoneXml);
  let matchedGroup = null;
  let totalMatches = 0;
  for (const group of groups) {
    for (const item of [...group.members, ...group.satellites]) {
      const parsed = parseCoordinatorLocation(item.attrs?.location, port, speakerIps);
      if (parsed && wanted.has(parsed.host)) {
        totalMatches += 1;
        matchedGroup = group;
      }
    }
  }
  if (totalMatches !== 1 || !matchedGroup) return rejectCoordinator(strict);
  const group = matchedGroup;
  const coordUuid = String(group.attrs?.coordinator || '').trim();
  if (!coordUuid) return rejectCoordinator(strict);
  const coordinators = [...group.members, ...group.satellites].filter((item) => {
    const uuid = String(item.attrs?.uuid || '').trim();
    return uuid !== '' && uuid === coordUuid;
  });
  if (coordinators.length !== 1) return rejectCoordinator(strict);
  const coordinator = coordinators[0];
  const parsed = parseCoordinatorLocation(coordinator.attrs?.location, port, speakerIps);
  if (!parsed) return rejectCoordinator(strict);
  const zoneName = String(coordinator.attrs?.zonename || '').trim();
  return { host: parsed.host, port: parsed.port, zoneName: zoneName || null };
}

async function lookupHostRecords(bare, lookup, timeoutMs, signal) {
  const abortSignal = requestSignal(timeoutMs, signal);
  let onAbort;
  const pending = new Promise((resolve, reject) => {
    try {
      Promise.resolve(lookup(bare, { all: true })).then(resolve, reject);
    } catch (error) {
      reject(error);
    }
  });
  pending.catch(() => {});
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => {
        onAbort = () => {
          reject(signal?.aborted
            ? new Error('Sonos DNS lookup aborted')
            : new Error('Sonos DNS lookup timed out'));
        };
        if (abortSignal.aborted) onAbort();
        else abortSignal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    abortSignal.removeEventListener?.('abort', onAbort);
  }
}

async function resolveSpeakerIps(host, lookupImpl, { signal, timeoutMs = 5000 } = {}) {
  const bare = bareHost(host).split('%')[0].trim();
  if (!bare) return [];
  if (isIP(bare)) {
    const normalized = normalizedIp(bare);
    return normalized ? [normalized] : [];
  }
  const lookup = lookupImpl || dnsLookup;
  const records = await lookupHostRecords(bare, lookup, timeoutMs, signal);
  const list = Array.isArray(records) ? records : [records];
  const ips = [];
  for (const record of list) {
    const address = typeof record === 'string' ? record : record?.address;
    const normalized = normalizedIp(address);
    if (normalized && !ips.includes(normalized)) ips.push(normalized);
  }
  return ips;
}

const LOSSLESS_FLAC_SERVICES = new Set(['SPOTIFY', 'TIDAL', 'QOBUZ', 'AMAZON MUSIC']);

function sidPresent(text, sid) {
  return new RegExp(`(?:^|[?&#\\s])sid=${sid}(?:&|#|\\s|$)`, 'i').test(text);
}

export function detectSonosService({ trackUri = '', mediaUri = '', meta = '' } = {}) {
  const uris = `${trackUri}\n${mediaUri}`.toLowerCase();
  const all = `${uris}\n${typeof meta === 'string' ? meta : ''}`.toLowerCase();
  if (uris.includes('x-sonos-vli:') && uris.includes('spotify')) {
    return { service: 'SPOTIFY', viaConnect: true };
  }
  if (uris.includes('x-sonos-spotify:') || sidPresent(all, 9) || sidPresent(all, 12)) {
    return { service: 'SPOTIFY', viaConnect: false };
  }
  if (sidPresent(all, 204)) return { service: 'APPLE MUSIC', viaConnect: false };
  if (
    uris.includes('x-sonos-airplay:')
    || uris.includes('x-rincon-airplay:')
    || (uris.includes('x-sonos-vli:') && uris.includes('airplay'))
  ) {
    return { service: 'AIRPLAY', viaConnect: false };
  }
  if (sidPresent(all, 174)) return { service: 'TIDAL', viaConnect: false };
  if (sidPresent(all, 31)) return { service: 'QOBUZ', viaConnect: false };
  if (sidPresent(all, 201)) return { service: 'AMAZON MUSIC', viaConnect: false };
  if (sidPresent(all, 284)) return { service: 'YOUTUBE MUSIC', viaConnect: false };
  if (sidPresent(all, 303)) return { service: 'SONOS RADIO', viaConnect: false };
  if (
    sidPresent(all, 254)
    || uris.includes('x-rincon-mp3radio:')
    || uris.includes('x-sonosapi-stream:')
    || uris.includes('x-sonosapi-radio:')
    || uris.includes('hls-radio:')
  ) {
    return { service: 'RADIO', viaConnect: false };
  }
  if (uris.includes('x-rincon-stream:')) return { service: 'LINE-IN', viaConnect: false };
  if (uris.includes('x-sonos-htastream:')) return { service: 'TV', viaConnect: false };
  return { service: 'SONOS', viaConnect: false };
}

const APPLE_MUSIC_SONG_DECODED = /^x-sonos-http:song:(\d{1,20})(?=$|[.?#&/])/i;
const APPLE_MUSIC_SONG_RAW = /^x-sonos-http:song(?:%3a|:)(\d{1,20})(?=$|[.?#&/])/i;

export function extractAppleMusicTrackId(trackUri) {
  if (typeof trackUri !== 'string') return null;
  const raw = trackUri.trim();
  if (!raw) return null;
  let decoded = null;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = null;
  }
  const appleMusic = detectSonosService({ trackUri: raw }).service === 'APPLE MUSIC'
    || (decoded != null && detectSonosService({ trackUri: decoded }).service === 'APPLE MUSIC');
  if (!appleMusic) return null;
  if (decoded != null) {
    const id = decoded.match(APPLE_MUSIC_SONG_DECODED)?.[1];
    return id && /^\d{1,20}$/.test(id) ? id : null;
  }
  const id = raw.match(APPLE_MUSIC_SONG_RAW)?.[1];
  return id && /^\d{1,20}$/.test(id) ? id : null;
}

function protocolInfoOf(meta) {
  const source = String(meta || '');
  const match = source.match(/protocolInfo\s*=\s*"([^"]*)"/i)
    || source.match(/protocolInfo\s*=\s*'([^']*)'/i);
  return match ? decodeXml(match[1]) : '';
}

function protocolContentType(protocolInfo) {
  const parts = String(protocolInfo || '').split(':');
  return parts.length >= 3 ? parts[2].trim().toLowerCase() : '';
}

function explicitProtocolAudio(protocolInfo) {
  const contentType = protocolContentType(protocolInfo);
  if (!contentType) return null;
  const [mimePart, ...paramParts] = contentType.split(';');
  const mime = mimePart.trim().toLowerCase();
  const codecMatch = paramParts.join(';').match(/codecs\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i);
  const codec = String(codecMatch?.[1] ?? codecMatch?.[2] ?? codecMatch?.[3] ?? '').trim().toLowerCase();
  const ids = [mime, codec].filter(Boolean);
  const has = (set) => ids.some(id => set.has(id));
  if (has(LOSSY_OPUS)) return { codec: 'OPUS', family: 'orange', lossy: true, mime };
  if (has(LOSSY_ATMOS)) return { codec: 'DOLBY ATMOS', family: 'atmos', lossy: true, mime };
  if (has(LOSSY_EAC3)) return { codec: 'DOLBY DD+', family: 'orange', lossy: true, mime };
  if (has(LOSSY_AC3)) return { codec: 'DOLBY DD', family: 'orange', lossy: true, mime };
  if (has(LOSSY_MP3)) return { codec: 'MP3', family: 'orange', lossy: true, mime };
  if (has(LOSSY_AAC)) return { codec: 'AAC', family: 'orange', lossy: true, mime };
  if (has(LOSSY_OGG)) return { codec: 'OGG', family: 'orange', lossy: true, mime };
  if (codec && !LOSSLESS_CODEC_NAMES.has(codec)) {
    return { codec: null, family: 'orange', lossy: true, mime };
  }
  if (has(LOSSLESS_ALAC)) return { codec: 'ALAC', family: 'pcm', lossy: false, mime };
  if (has(LOSSLESS_FLAC)) return { codec: 'FLAC', family: 'orange', lossy: false, mime };
  if (has(LOSSLESS_PCM)) return { codec: 'PCM', family: 'pcm', lossy: false, mime };
  if (mime === 'audio/mp4' && codec) return { codec: 'AAC', family: 'orange', lossy: true, mime };
  if (mime === 'audio/mp4') return { codec: null, family: 'orange', lossy: false, mime };
  return null;
}

export function inferSonosAudio({ meta = '', trackUri = '', service = 'SONOS', viaConnect = false } = {}) {
  const flags = parseSonosStreamFlags(xmlTag(meta, 'r:streamInfo'));
  const bitDepth = flags?.bitDepth ?? null;
  const sampleRate = flags?.sampleRate ?? null;
  const lossless = flags?.lossless ?? null;
  const explicit = explicitProtocolAudio(protocolInfoOf(meta));
  // An explicit lossy MIME/codec, or l:0, wins before any lossless classification.
  if (explicit?.lossy || lossless === false) {
    if (explicit?.lossy) {
      return { codec: explicit.codec, family: explicit.family || 'orange', bitDepth: null, sampleRate };
    }
    if (explicit?.mime === 'audio/mp4') return { codec: 'AAC', family: 'orange', bitDepth: null, sampleRate };
    if (viaConnect) return { codec: 'CONNECT', family: 'other', bitDepth: null, sampleRate };
    return { codec: null, family: 'other', bitDepth: null, sampleRate };
  }
  if (explicit?.codec) return { codec: explicit.codec, family: explicit.family, bitDepth, sampleRate };
  const hint = String(trackUri || '').toLowerCase();
  const has = (token) => hint.includes(token);
  const lossyCodec = has('aac') ? 'AAC'
    : has('mp3') ? 'MP3'
      : (has('ogg') || has('vorbis')) ? 'OGG'
        : null;
  if (lossyCodec) return { codec: lossyCodec, family: 'orange', bitDepth: null, sampleRate };
  const bothRates = Boolean(bitDepth && sampleRate);
  const losslessMarked = lossless === true
    || (lossless == null && (has('alac') || has('flac') || bothRates));
  if (losslessMarked) {
    if (service === 'APPLE MUSIC' || has('alac')) {
      return { codec: 'ALAC', family: 'pcm', bitDepth, sampleRate };
    }
    if (has('flac') || LOSSLESS_FLAC_SERVICES.has(service)) {
      return { codec: 'FLAC', family: 'orange', bitDepth, sampleRate };
    }
    return { codec: 'PCM', family: 'pcm', bitDepth, sampleRate };
  }
  if (viaConnect) return { codec: 'CONNECT', family: 'other', bitDepth: null, sampleRate: null };
  if (service === 'AIRPLAY') return { codec: null, family: 'other', bitDepth: null, sampleRate: null };
  return { codec: null, family: 'other', bitDepth: null, sampleRate: null };
}

function titleLooksLikeUri(track) {
  return !track || /^x-sonos|^aac:|^https?:/i.test(track);
}

function isExplicitlyLossyMeta(meta) {
  const flags = parseSonosStreamFlags(xmlTag(meta, 'r:streamInfo'));
  const explicit = explicitProtocolAudio(protocolInfoOf(meta));
  return Boolean(explicit?.lossy || flags?.lossless === false);
}

export function parseSonosPosition(positionXml) {
  const metaRaw = xmlTag(positionXml, 'TrackMetaData');
  const meta = metaRaw && metaRaw !== 'NOT_IMPLEMENTED' ? metaRaw : '';
  const trackUri = xmlTag(positionXml, 'TrackURI') || xmlTag(positionXml, 'TrackUri');
  const mediaUri = xmlTag(positionXml, 'CurrentURI');
  let track = meta ? xmlTag(meta, 'dc:title') : '';
  let artist = meta ? (xmlTag(meta, 'dc:creator') || xmlTag(meta, 'r:albumArtist')) : '';
  const album = meta ? xmlTag(meta, 'upnp:album') : '';
  if (titleLooksLikeUri(track)) {
    const content = meta ? xmlTag(meta, 'r:streamContent') : '';
    if (content && !titleLooksLikeUri(content)) {
      const splitAt = content.indexOf(' - ');
      if (splitAt >= 0) {
        const contentArtist = content.slice(0, splitAt).trim();
        track = content.slice(splitAt + 3).trim();
        if (!artist && contentArtist) artist = contentArtist;
      } else {
        track = content.trim();
      }
    } else {
      track = '';
    }
  }
  const detected = detectSonosService({ trackUri, mediaUri, meta });
  const audio = inferSonosAudio({
    meta,
    trackUri: trackUri || mediaUri,
    service: detected.service,
    viaConnect: detected.viaConnect,
  });
  const lossy = isExplicitlyLossyMeta(meta);
  const appleMusicTrackId = extractAppleMusicTrackId(trackUri) || extractAppleMusicTrackId(mediaUri);
  return {
    track: track || '',
    artist: artist || '',
    album: album || '',
    bitDepth: audio.bitDepth,
    sampleRate: audio.sampleRate,
    service: detected.service,
    viaConnect: detected.viaConnect,
    codec: audio.codec,
    family: audio.family,
    ...(lossy && { lossy: true }),
    ...(appleMusicTrackId && { appleMusicTrackId }),
  };
}

export function trackFromPositionXml(positionXml) {
  const meta = xmlTag(positionXml, 'TrackMetaData');
  if (!meta || meta === 'NOT_IMPLEMENTED') return null;
  const track = xmlTag(meta, 'dc:title');
  const artist = xmlTag(meta, 'dc:creator') || xmlTag(meta, 'r:albumArtist');
  const album = xmlTag(meta, 'upnp:album');
  if (!track || /^x-sonos|^aac:|^https?:/i.test(track)) return null;
  const result = { track, artist, album };
  const stream = parseSonosStreamInfo(xmlTag(meta, 'r:streamInfo'));
  if (stream) {
    if (stream.bitDepth) result.bitDepth = stream.bitDepth;
    if (stream.sampleRate) result.sampleRate = stream.sampleRate;
  }
  return result;
}

function requestSignal(timeoutMs, signal) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
}

async function soap(host, action, timeoutMs, port, {
  signal,
  maxBytes = 262144,
  fetchImpl = fetch,
  serviceUrn = 'urn:schemas-upnp-org:service:AVTransport:1',
  controlPath = '/MediaRenderer/AVTransport/Control',
  inner = '<InstanceID>0</InstanceID>',
} = {}) {
  const body = `<?xml version="1.0" encoding="utf-8"?>`
    + `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" `
    + `s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">`
    + `<s:Body><u:${action} xmlns:u="${serviceUrn}">`
    + `${inner}</u:${action}></s:Body></s:Envelope>`;
  const label = `Sonos ${action}`;
  try {
    const response = await fetchImpl(`http://${formatHost(host)}:${port}${controlPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${serviceUrn}#${action}"`,
      },
      body,
      redirect: 'error',
      signal: requestSignal(timeoutMs, signal),
    });
    if (!response.ok) {
      await cancelBody(response);
      throw new Error(`${label}: HTTP ${response.status}`);
    }
    return await readBoundedBody(response, maxBytes);
  } catch (error) {
    if (signal?.aborted) throw new Error(`${label} aborted`);
    if (isTimeout(error)) throw new Error(`${label} timed out`);
    if (typeof error?.message === 'string' && error.message.startsWith(`${label}:`)) throw error;
    throw new Error(`${label} failed: ${error?.message || 'request failed'}`);
  }
}

export async function resolveSonosCoordinator({
  host,
  port = 1400,
  timeoutMs = 5000,
  signal,
  maxBytes = 262144,
  fetchImpl = fetch,
  lookupImpl,
  strict = false,
} = {}) {
  const fallback = { host, port, zoneName: null };
  if (!host) return fallback;
  try {
    const speakerIps = await resolveSpeakerIps(host, lookupImpl, { signal, timeoutMs });
    if (!speakerIps.length) throw new Error('Sonos coordinator could not be identified');
    const speakerIp = speakerIps[0];
    const xml = await soap(speakerIp, 'GetZoneGroupState', timeoutMs, port, {
      signal,
      maxBytes,
      fetchImpl,
      service: 'ZoneGroupTopology',
      serviceUrn: 'urn:schemas-upnp-org:service:ZoneGroupTopology:1',
      controlPath: '/ZoneGroupTopology/Control',
      inner: '',
    });
    const zoneXml = xmlTag(xml, 'ZoneGroupState');
    const found = findCoordinator(zoneXml, [speakerIp], port, { strict });
    if (!found) throw new Error('Sonos coordinator could not be identified');
    return found;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (strict) throw error;
    return fallback;
  }
}

export async function readSonosNowPlaying({
  host,
  timeoutMs = 5000,
  port = 1400,
  signal,
  maxBytes = 262144,
  fetchImpl = fetch,
  lookupImpl,
  followCoordinator = false,
} = {}) {
  if (!host) return null;
  let targetHost = host;
  let targetPort = port;
  let coordinatorHost;
  if (followCoordinator) {
    const resolved = await resolveSonosCoordinator({
      host, port, timeoutMs, signal, maxBytes, fetchImpl, lookupImpl, strict: true,
    });
    targetHost = resolved.host;
    targetPort = resolved.port;
    if (resolved.zoneName != null) coordinatorHost = resolved.host;
  }
  const transportXml = await soap(targetHost, 'GetTransportInfo', timeoutMs, targetPort, { signal, maxBytes, fetchImpl });
  const transportState = xmlTag(transportXml, 'CurrentTransportState');
  if (IDLE_TRANSPORT.has(transportState)) return null;
  if (transportState !== 'PLAYING') {
    throw new Error(transportState === 'TRANSITIONING'
      ? 'Sonos GetTransportInfo: transient CurrentTransportState'
      : 'Sonos GetTransportInfo: invalid or missing CurrentTransportState');
  }

  const positionXml = await soap(targetHost, 'GetPositionInfo', timeoutMs, targetPort, { signal, maxBytes, fetchImpl });
  const playing = parseSonosPosition(positionXml);
  const needsService = playing.service === 'SONOS';
  const needsAppleAudio = playing.service === 'APPLE MUSIC'
    && !playing.codec && !playing.bitDepth && !playing.sampleRate && !playing.lossy;
  if (needsService || needsAppleAudio) {
    try {
      const mediaXml = await soap(targetHost, 'GetMediaInfo', timeoutMs, targetPort, { signal, maxBytes, fetchImpl });
      const currentUri = xmlTag(mediaXml, 'CurrentURI');
      const currentMetaRaw = xmlTag(mediaXml, 'CurrentURIMetaData');
      const currentMeta = currentMetaRaw && currentMetaRaw !== 'NOT_IMPLEMENTED' ? currentMetaRaw : '';
      const trackMetaRaw = xmlTag(positionXml, 'TrackMetaData');
      const trackMeta = trackMetaRaw && trackMetaRaw !== 'NOT_IMPLEMENTED' ? trackMetaRaw : '';
      const trackUri = xmlTag(positionXml, 'TrackURI') || xmlTag(positionXml, 'TrackUri');
      if (needsService) {
        const detected = detectSonosService({
          trackUri,
          mediaUri: currentUri,
          meta: `${trackMeta} ${currentMeta}`.trim(),
        });
        if (detected.service !== 'SONOS') {
          const trackExplicit = explicitProtocolAudio(protocolInfoOf(trackMeta));
          const trackFlags = parseSonosStreamFlags(xmlTag(trackMeta, 'r:streamInfo'));
          const hasTrackAudio = Boolean(trackExplicit?.codec || trackExplicit?.lossy || trackFlags);
          const audioMeta = hasTrackAudio ? trackMeta : (currentMeta || trackMeta);
          const audio = inferSonosAudio({
            meta: audioMeta,
            trackUri: trackUri || currentUri,
            service: detected.service,
            viaConnect: detected.viaConnect,
          });
          playing.service = detected.service;
          playing.viaConnect = detected.viaConnect;
          playing.codec = audio.codec;
          playing.family = audio.family;
          playing.bitDepth = audio.bitDepth;
          playing.sampleRate = audio.sampleRate;
          const explicitLossy = isExplicitlyLossyMeta(audioMeta)
            || (!hasTrackAudio && isExplicitlyLossyMeta(currentMeta));
          if (explicitLossy) playing.lossy = true;
          else delete playing.lossy;
          const appleMusicTrackId = extractAppleMusicTrackId(trackUri) || extractAppleMusicTrackId(currentUri);
          if (appleMusicTrackId) playing.appleMusicTrackId = appleMusicTrackId;
          else if (detected.service !== 'APPLE MUSIC') delete playing.appleMusicTrackId;
        }
      } else if (needsAppleAudio && currentMeta && currentUri && currentUri === trackUri) {
        const audio = inferSonosAudio({
          meta: currentMeta,
          trackUri,
          service: playing.service,
          viaConnect: playing.viaConnect,
        });
        if (audio.codec || audio.bitDepth || audio.sampleRate) {
          playing.codec = audio.codec;
          playing.family = audio.family;
          playing.bitDepth = audio.bitDepth;
          playing.sampleRate = audio.sampleRate;
        }
        if (isExplicitlyLossyMeta(currentMeta)) playing.lossy = true;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  if (coordinatorHost) playing.coordinatorHost = coordinatorHost;
  return playing;
}
