import { timeoutMs } from '../config.mjs';
import { annotateNetError, cancelBody, readBoundedJson, requestSignal } from '../http.mjs';

const NETUSB_INPUTS = new Set([
  'airplay', 'spotify', 'tidal', 'qobuz', 'deezer', 'amazon_music',
  'pandora', 'napster', 'siriusxm', 'net_radio', 'server', 'usb', 'mc_link',
]);
const NETUSB_PLAYBACK_STATES = new Map([
  ['play', 'playing'], ['pause', 'paused'], ['stop', 'stopped'], ['idle', 'idle'],
  ['fast_forward', 'seeking'], ['fast_reverse', 'seeking'], ['loading', 'loading'],
]);
const ANALOG_INPUTS = new Set(['phono', 'audio1', 'audio2', 'audio3', 'audio4']);

function formatHttpHost(host) {
  const value = String(host || '').trim();
  const bare = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  return bare.includes(':') ? `[${bare}]` : bare;
}

export async function fetchYamaha(host, pathname, version = 'v1', {
  signal,
  fetchImpl = fetch,
  maxBytes = 262144,
  timeoutMs: requestTimeout,
} = {}) {
  const timeout = requestTimeout ?? timeoutMs;
  const label = `Yamaha ${pathname}`;
  let response;
  try {
    response = await fetchImpl(
      `http://${formatHttpHost(host)}/YamahaExtendedControl/${version}/${pathname}`,
      { redirect: 'error', signal: requestSignal(timeout, signal) },
    );
  } catch (error) {
    throw annotateNetError(error, label);
  }
  if (!response.ok) {
    await cancelBody(response);
    throw new Error(`${label}: HTTP ${response.status}`);
  }
  let data;
  try {
    data = await readBoundedJson(response, maxBytes);
  } catch (error) {
    throw annotateNetError(error, label);
  }
  if (data.response_code !== 0) {
    throw new Error(`${label}: response_code ${data.response_code}`);
  }
  return data;
}

export function cleanSampleRate(fs) {
  const value = typeof fs === 'string' ? fs.trim().toUpperCase() : '';
  if (!value || /^-+$/.test(value)) return null;
  return value;
}

export function cleanBitDepth(bit) {
  if (typeof bit === 'number') {
    if (!Number.isFinite(bit) || bit <= 0) return null;
    return `${Math.round(bit)} BIT`;
  }
  const value = typeof bit === 'string' ? bit.trim().toUpperCase() : '';
  if (!value || /^-+$/.test(value)) return null;
  const match = value.match(/^(\d+)\s*(?:-?\s*BIT)?$/);
  if (match) {
    const bits = Number(match[1]);
    return bits > 0 ? `${bits} BIT` : null;
  }
  return value;
}

export function cleanBitrate(bitrate) {
  if (typeof bitrate === 'number') {
    if (!Number.isFinite(bitrate) || bitrate <= 0) return null;
    return `${Math.round(bitrate)} KBPS`;
  }
  const value = typeof bitrate === 'string' ? bitrate.trim().toUpperCase() : '';
  if (!value || /^-+$/.test(value)) return null;
  const match = value.match(/^(\d+(?:\.\d+)?)\s*(?:KBPS|K)?$/);
  if (match) {
    const rate = Math.round(Number(match[1]));
    return rate > 0 ? `${rate} KBPS` : null;
  }
  return value;
}

export function codecBadge(audio, inputId) {
  const input = String(inputId || '').trim().toLowerCase();
  const format = typeof audio?.format === 'string' ? audio.format.trim().toUpperCase() : '';
  if (format === 'ANALOG' || (ANALOG_INPUTS.has(input) && (!format || /^-+$/.test(format)))) {
    return { codec: 'ANALOG', family: 'orange' };
  }
  if (audio?.error || !format || /^-+$/.test(format)) {
    return { codec: 'NO SIGNAL', family: 'other' };
  }
  if (input === 'airplay' && format === 'DIGITAL') {
    return { codec: null, family: 'other' };
  }
  if (format.includes('ATMOS')) return { codec: 'DOLBY ATMOS', family: 'atmos' };
  if (/DTS[- :]*X\b/.test(format)) return { codec: 'DTS:X', family: 'orange' };
  if (/DTS[- ]*HD\s*(MSTR|MA)/.test(format)) return { codec: 'DTS-HD MA', family: 'orange' };
  if (/DTS[- ]*HD/.test(format)) return { codec: 'DTS-HD', family: 'orange' };
  if (format.includes('TRUEHD')) return { codec: 'DOLBY TRUEHD', family: 'orange' };
  if (/DOLBY DIGITAL\+|DOLBY DIGITAL PLUS|DD\+|E-?AC-?3/.test(format)) {
    return { codec: 'DOLBY DD+', family: 'orange' };
  }
  if (/DOLBY DIGITAL|AC-?3/.test(format)) return { codec: 'DOLBY DD', family: 'orange' };
  if (format.includes('PCM')) return { codec: 'PCM', family: 'pcm' };
  if (format.includes('DSD')) return { codec: 'DSD', family: 'orange' };
  return { codec: format, family: 'orange' };
}

export function yamahaAudio(signal, inputId) {
  return {
    ...codecBadge(signal?.audio, inputId),
    sampleRate: cleanSampleRate(signal?.audio?.fs),
    bitDepth: cleanBitDepth(signal?.audio?.bit),
    bitrate: cleanBitrate(signal?.audio?.bitrate ?? signal?.audio?.bit_rate),
  };
}

export async function readYamahaPlaying(host, inputId, options) {
  if (!NETUSB_INPUTS.has(inputId)) return null;
  try {
    const info = await fetchYamaha(host, 'netusb/getPlayInfo', 'v1', options);
    const track = info.track?.trim() || '';
    return {
      playbackState: NETUSB_PLAYBACK_STATES.get(info.playback) ?? null,
      nowPlaying: track ? { track, artist: info.artist?.trim() || '', album: info.album?.trim() || '' } : null,
    };
  } catch {
    return null;
  }
}
