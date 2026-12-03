import { cancelBody, readBoundedBody, readBoundedJson } from './bounded-body.mjs';

const ALLOWED_APPLE_MUSIC_HOST = 'music.apple.com';
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MISS_TTL_MS = 60_000;
const DEFAULT_MAX_SEARCH_BYTES = 262144;
const DEFAULT_MAX_PAGE_BYTES = 4 * 1024 * 1024;

function normalizeCompare(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();
}

export function normalizeAppleMusicKey({ track = '', artist = '', album = '' } = {}) {
  const t = normalizeCompare(track);
  const a = normalizeCompare(artist);
  const al = normalizeCompare(album);
  if (!t) return '';
  return `${a}|${t}|${al}`;
}

function isAllowedAppleMusicUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return parsed.protocol === 'https:' && parsed.hostname === ALLOWED_APPLE_MUSIC_HOST;
  } catch {
    return false;
  }
}

export function pickBestItunesMatch(results, { track = '', artist = '', album = '' } = {}) {
  if (!Array.isArray(results) || results.length === 0) return null;
  const wantTrack = normalizeCompare(track);
  const wantArtist = normalizeCompare(artist);
  const wantAlbum = normalizeCompare(album);
  if (!wantTrack) return null;

  let best = null;
  let bestScore = 0;

  for (const item of results) {
    if (!item || !isAllowedAppleMusicUrl(item.trackViewUrl)) continue;
    const itemTrack = normalizeCompare(item.trackName);
    const itemArtist = normalizeCompare(item.artistName);
    const itemAlbum = normalizeCompare(item.collectionName);

    if (!itemTrack || (wantArtist && !itemArtist)) continue;
    let score = 0;
    if (itemTrack === wantTrack) score += 6;
    else if (itemTrack.includes(wantTrack) || wantTrack.includes(itemTrack)) score += 3;
    else continue;

    if (wantArtist) {
      if (itemArtist === wantArtist) score += 5;
      else if (itemArtist.includes(wantArtist) || wantArtist.includes(itemArtist)) score += 3;
      else continue;
    }

    if (wantAlbum) {
      if (itemAlbum === wantAlbum) score += 4;
      else if (itemAlbum && (itemAlbum.includes(wantAlbum) || wantAlbum.includes(itemAlbum))) score += 2;
    }

    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  return best;
}

function scalarId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim()) return value.trim();
  return null;
}

function addId(ids, value) {
  const id = scalarId(value);
  if (id) ids.push(id);
}

function directEntityIds(obj) {
  const ids = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ids;
  for (const key of ['id', 'trackId', 'storeAdamID', 'catalogId']) addId(ids, obj[key]);
  if (obj.playParams && typeof obj.playParams === 'object' && !Array.isArray(obj.playParams)) {
    addId(ids, obj.playParams.id);
  }
  if (obj.identifiers && typeof obj.identifiers === 'object' && !Array.isArray(obj.identifiers)) {
    addId(ids, obj.identifiers.storeAdamID);
    addId(ids, obj.identifiers.id);
  }
  const descriptor = obj.contentDescriptor;
  if (descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor)) {
    addId(ids, descriptor.id);
    addId(ids, descriptor.storeAdamID);
    if (descriptor.identifiers && typeof descriptor.identifiers === 'object' && !Array.isArray(descriptor.identifiers)) {
      addId(ids, descriptor.identifiers.storeAdamID);
    }
  }
  return ids;
}

function isAlbumEntity(obj) {
  return typeof obj?.type === 'string' && /album|collection/i.test(obj.type);
}

function isAlbumKey(key) {
  return typeof key === 'string' && /^(?:album|albums|collection|collections)$/i.test(key);
}

function badgesFrom(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    dolbyAtmos: raw.dolbyAtmos === true,
    lossless: raw.lossless === true,
    hiResLossless: raw.hiResLossless === true,
  };
}

function descriptorKind(obj) {
  const descriptor = obj?.contentDescriptor;
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) return '';
  const kind = descriptor.kind ?? descriptor.type;
  return typeof kind === 'string' ? kind : '';
}

function isAlbumDescriptor(obj) {
  return /album|collection/i.test(descriptorKind(obj));
}

function isAlbumLevel(node, key, owner, ownerKey) {
  return isAlbumEntity(owner) || isAlbumEntity(node)
    || isAlbumKey(ownerKey) || isAlbumKey(key)
    || isAlbumDescriptor(owner) || isAlbumDescriptor(node);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function walkObjects(data, visit) {
  const stack = [{ node: data, key: null, parent: null, parentKey: null }];
  while (stack.length) {
    const frame = stack.pop();
    const { node, key } = frame;
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (let index = node.length - 1; index >= 0; index -= 1) {
        stack.push({ node: node[index], key, parent: null, parentKey: null });
      }
      continue;
    }
    if (visit(frame)) return true;
    for (const [childKey, value] of Object.entries(node)) {
      if (value && typeof value === 'object') {
        stack.push({ node: value, key: childKey, parent: node, parentKey: key });
      }
    }
  }
  return false;
}

function isExplicitNonSong(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const playKind = obj.playParams && typeof obj.playParams === 'object' && !Array.isArray(obj.playParams)
    ? obj.playParams.kind
    : '';
  for (const raw of [obj.type, obj.kind, descriptorKind(obj), playKind]) {
    if (typeof raw === 'string' && raw.trim() && !/^songs?$/i.test(raw.trim())) return true;
  }
  return false;
}

function trackLevelBadges(data, trackId) {
  const want = trackId == null || trackId === '' ? null : String(trackId);
  let found = null;
  walkObjects(data, ({ node, key, parent, parentKey }) => {
    if (!node.audioBadges || typeof node.audioBadges !== 'object' || Array.isArray(node.audioBadges)) return false;
    const isAttr = key === 'attributes' && parent && !Array.isArray(parent);
    const owner = isAttr ? parent : node;
    const ownerKey = isAttr ? parentKey : key;
    if (
      isAlbumEntity(owner) || isAlbumEntity(node)
      || isAlbumKey(ownerKey) || isAlbumKey(key)
      || isExplicitNonSong(owner) || isExplicitNonSong(node) || isExplicitNonSong(node.attributes)
    ) return false;
    let accept = false;
    if (want == null) {
      accept = true;
    } else {
      let ownerIds = directEntityIds(owner);
      if (ownerIds.length === 0) {
        ownerIds = owner !== node ? directEntityIds(node) : directEntityIds(node.attributes);
      }
      accept = ownerIds.length > 0 && ownerIds.some(id => id === want);
    }
    if (!accept) return false;
    const badges = badgesFrom(node.audioBadges);
    if (!badges) return false;
    found = badges;
    return true;
  });
  return found;
}

function isSongEntity(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  if (typeof node.type === 'string' && /^songs?$/i.test(node.type.trim())) return true;
  if (typeof node.kind === 'string' && /^songs?$/i.test(node.kind.trim())) return true;
  if (/^songs?$/i.test(descriptorKind(node).trim())) return true;
  if (node.playParams && typeof node.playParams === 'object' && !Array.isArray(node.playParams)) {
    if (typeof node.playParams.kind === 'string' && /^songs?$/i.test(node.playParams.kind.trim())) return true;
  }
  if (typeof node.itemKind === 'string' && /track/i.test(node.itemKind)) return true;
  return false;
}

function isAlbumOwner(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return isAlbumDescriptor(obj)
    || isAlbumEntity(obj)
    || (typeof obj.kind === 'string' && /album|collection/i.test(obj.kind));
}

function isExplicitNonAlbum(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const playKind = obj.playParams && typeof obj.playParams === 'object' && !Array.isArray(obj.playParams)
    ? obj.playParams.kind
    : '';
  for (const raw of [obj.type, obj.kind, descriptorKind(obj), playKind]) {
    if (typeof raw === 'string' && raw.trim() && !/album|collection/i.test(raw.trim())) return true;
  }
  return false;
}

function prominentMatchesAlbum(node, want, albumId, owner = node) {
  if (scalarId(node.prominentItemIdentifier) !== want) return false;
  if (isExplicitNonAlbum(owner) || isExplicitNonAlbum(node) || isExplicitNonAlbum(node.attributes)) return false;
  if (isAlbumOwner(owner) && directEntityIds(owner).some(id => id === albumId)) return true;
  if (isAlbumOwner(node) && directEntityIds(node).some(id => id === albumId)) return true;
  for (const child of Object.values(node)) {
    if (isAlbumOwner(child) && directEntityIds(child).some(id => id === albumId)) return true;
  }
  return false;
}

function pageReferencesTrack(data, want, albumId) {
  return walkObjects(data, ({ node, key, parent }) => {
    const owner = key === 'attributes' && parent && !Array.isArray(parent) ? parent : node;
    if (prominentMatchesAlbum(node, want, albumId, owner)) return true;
    if (isAlbumEntity(owner) || isAlbumDescriptor(owner) || isAlbumEntity(node) || isAlbumDescriptor(node)) return false;
    if (!isSongEntity(node)) return false;
    return directEntityIds(node).some(id => id === want);
  });
}

function albumLevelBadges(data, albumId) {
  let found = null;
  walkObjects(data, ({ node, key, parent, parentKey }) => {
    if (!node.audioBadges || typeof node.audioBadges !== 'object' || Array.isArray(node.audioBadges)) return false;
    const isAttr = key === 'attributes' && parent && !Array.isArray(parent);
    const owner = isAttr ? parent : node;
    const ownerKey = isAttr ? parentKey : key;
    if (!isAlbumLevel(node, key, owner, ownerKey)) return false;
    let ids = directEntityIds(owner);
    if (ids.length === 0) {
      ids = owner !== node ? directEntityIds(node) : directEntityIds(node.attributes);
    }
    if (!ids.some(id => id === albumId)) return false;
    const badges = badgesFrom(node.audioBadges);
    if (!badges) return false;
    found = badges;
    return true;
  });
  return found;
}

export function parseAppleMusicBadges(html, trackId = null, options = {}) {
  const text = typeof html === 'string' ? html : '';
  if (!text) return null;
  const scriptMatch = text.match(/<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/i);
  if (!scriptMatch) return null;
  let data;
  try {
    data = JSON.parse(scriptMatch[1]);
  } catch {
    return null;
  }
  const trackBadges = trackLevelBadges(data, trackId);
  if (trackBadges) return trackBadges;
  const settings = options && typeof options === 'object' ? options : {};
  if (settings.allowAlbumFallback !== true) return null;
  const want = nonEmptyString(trackId);
  const albumId = nonEmptyString(settings.albumId);
  if (!want || !albumId) return null;
  if (!pageReferencesTrack(data, want, albumId)) return null;
  return albumLevelBadges(data, albumId);
}

function appleTrackId(match) {
  if (match?.trackId != null && String(match.trackId).trim()) return String(match.trackId).trim();
  try {
    const id = new URL(String(match?.trackViewUrl || '')).searchParams.get('i');
    if (id && id.trim()) return id.trim();
  } catch {
    return null;
  }
  return null;
}

export function parseSampleRateKhz(sampleRate) {
  const match = String(sampleRate || '').trim().toUpperCase().match(/^(\d+(?:\.\d+)?)\s*KHZ$/);
  return match ? Number(match[1]) : 0;
}

export function appleMusicAudioOverride(badges, audio = {}, mrpAudio = null, { mrpAudioChecked = false } = {}) {
  if (audio.family === 'atmos') return {};
  if (audio.family !== 'pcm') return {};

  const wireKhz = parseSampleRateKhz(audio.sampleRate);
  if (mrpAudio && typeof mrpAudio === 'object') {
    if (mrpAudio.codec === 'ALAC') {
      const mrpKhz = Number.isInteger(mrpAudio.sampleRate) && mrpAudio.sampleRate > 0
        ? mrpAudio.sampleRate / 1000
        : 0;
      const ratesCompatible = !wireKhz || !mrpKhz || Math.abs(wireKhz - mrpKhz) < 0.2;
      let bitDepth;
      if (ratesCompatible && Number.isInteger(mrpAudio.bitDepth) && mrpAudio.bitDepth > 0) {
        bitDepth = `${mrpAudio.bitDepth} BIT`;
      } else if (audio.bitDepth) {
        bitDepth = audio.bitDepth;
      } else if (wireKhz > 48) {
        bitDepth = '24 BIT';
      }
      return { codec: 'ALAC', family: 'pcm', ...(bitDepth && { bitDepth }) };
    }
    if (mrpAudio.codec === 'AAC' || mrpAudio.codec === 'EC-3') return {};
  }
  if (mrpAudioChecked) return {};

  const isHiResWire = wireKhz > 48;
  if (isHiResWire || badges?.hiResLossless) {
    return {
      codec: 'ALAC',
      family: 'pcm',
      bitDepth: audio.bitDepth || '24 BIT',
    };
  }
  if (badges?.lossless) {
    return {
      codec: 'ALAC',
      family: 'pcm',
    };
  }
  return {};
}

export function createAppleMusicLookup({
  fetchImpl = fetch,
  timeoutMs = 5000,
  maxEntries = DEFAULT_MAX_ENTRIES,
  missTtlMs = DEFAULT_MISS_TTL_MS,
  maxSearchBytes = DEFAULT_MAX_SEARCH_BYTES,
  maxPageBytes = DEFAULT_MAX_PAGE_BYTES,
  now = Date.now,
} = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
    throw new RangeError('maxEntries must be a non-negative integer');
  }
  const cache = new Map();

  function setCache(key, entry) {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  }

  function lookupSignal(signal) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  }

  function abortLookup() {
    return Object.assign(new Error('Apple Music lookup aborted'), { name: 'AbortError' });
  }

  function rememberMiss(key, signal) {
    if (signal?.aborted) throw abortLookup();
    setCache(key, { badges: null, expiresAt: now() + missTtlMs });
  }

  function albumIdFrom(item) {
    return item?.collectionId != null ? String(item.collectionId) : null;
  }

  async function fetchDirectTrack(trackId, signal) {
    if (!/^\d{1,20}$/.test(trackId)) return null;
    try {
      const response = await fetchImpl(
        `https://itunes.apple.com/lookup?id=${encodeURIComponent(trackId)}&country=US`,
        { redirect: 'error', signal: lookupSignal(signal) },
      );
      if (signal?.aborted) throw abortLookup();
      if (!response.ok) {
        await cancelBody(response);
        return null;
      }
      const data = await readBoundedJson(response, maxSearchBytes);
      if (signal?.aborted) throw abortLookup();
      const results = Array.isArray(data?.results) ? data.results : [];
      for (const item of results) {
        if (!item || typeof item !== 'object') continue;
        if (item.wrapperType !== 'track' && item.kind !== 'song') continue;
        if (String(item.trackId) !== trackId) continue;
        if (!isAllowedAppleMusicUrl(item.trackViewUrl)) continue;
        return item;
      }
      return null;
    } catch (error) {
      if (signal?.aborted) throw error?.name === 'AbortError' ? error : abortLookup();
      return null;
    }
  }

  function parseSuppliedTrackId(raw) {
    if (typeof raw === 'number') {
      if (Number.isSafeInteger(raw) && raw > 0) return String(raw);
      return '';
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return /^\d{1,20}$/.test(trimmed) ? trimmed : '';
    }
    return '';
  }

  async function lookup(input = {}, options = {}) {
    const { track = '', artist = '', album = '', trackId: requestedTrackId } = input || {};
    const { signal, allowAlbumFallback = false } = options || {};
    if (signal?.aborted) throw abortLookup();
    const identity = normalizeAppleMusicKey({ track, artist, album });
    const suppliedTrackId = parseSuppliedTrackId(requestedTrackId);
    if (!identity && !suppliedTrackId) return null;
    const useAlbumFallback = allowAlbumFallback === true;
    const key = `${identity}|${suppliedTrackId}|${useAlbumFallback ? '1' : '0'}`;

    const cached = cache.get(key);
    if (cached) {
      if (cached.badges || now() < cached.expiresAt) {
        setCache(key, cached);
        return cached.badges;
      }
      cache.delete(key);
    }

    const queryParts = [artist, track, album].map(v => String(v || '').trim()).filter(Boolean);
    const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(queryParts.join(' ').toWellFormed())}&entity=song&limit=5&country=US`;

    try {
      if (signal?.aborted) throw abortLookup();
      let match = null;
      let resolvedTrackId = null;
      let albumId = null;
      if (suppliedTrackId) {
        match = await fetchDirectTrack(suppliedTrackId, signal);
        if (match) {
          resolvedTrackId = suppliedTrackId;
          albumId = albumIdFrom(match);
        }
      }
      if (!match) {
        if (!identity) {
          rememberMiss(key, signal);
          return null;
        }
        const searchRes = await fetchImpl(searchUrl, {
          redirect: 'error',
          signal: lookupSignal(signal),
        });
        if (signal?.aborted) throw abortLookup();
        if (!searchRes.ok) {
          await cancelBody(searchRes);
          rememberMiss(key, signal);
          return null;
        }
        const searchData = await readBoundedJson(searchRes, maxSearchBytes);
        const candidates = suppliedTrackId && Array.isArray(searchData?.results)
          ? searchData.results.filter(item => appleTrackId(item) === suppliedTrackId)
          : searchData?.results;
        match = pickBestItunesMatch(candidates, { track, artist, album });
        if (!match?.trackViewUrl || !isAllowedAppleMusicUrl(match.trackViewUrl)) {
          rememberMiss(key, signal);
          return null;
        }
        resolvedTrackId = appleTrackId(match);
        if (!resolvedTrackId) {
          rememberMiss(key, signal);
          return null;
        }
        albumId = albumIdFrom(match);
      }

      if (signal?.aborted) throw abortLookup();
      const pageRes = await fetchImpl(match.trackViewUrl, {
        redirect: 'error',
        signal: lookupSignal(signal),
      });
      if (signal?.aborted) throw abortLookup();
      if (!pageRes.ok) {
        await cancelBody(pageRes);
        rememberMiss(key, signal);
        return null;
      }
      const html = await readBoundedBody(pageRes, maxPageBytes);
      if (signal?.aborted) throw abortLookup();
      const badges = parseAppleMusicBadges(html, resolvedTrackId, {
        allowAlbumFallback: useAlbumFallback,
        albumId,
      });
      setCache(key, {
        badges,
        expiresAt: badges ? Infinity : now() + missTtlMs,
      });
      return badges;
    } catch (error) {
      if (signal?.aborted) throw error?.name === 'AbortError' ? error : abortLookup();
      setCache(key, { badges: null, expiresAt: now() + missTtlMs });
      return null;
    }
  }

  return { lookup };
}
