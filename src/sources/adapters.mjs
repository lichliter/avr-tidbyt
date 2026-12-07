import {
  AppleTvClient,
  appleMusicNowPlaying,
  appleTvNowPlaying,
  appleTvPlaybackState,
  readAppleTvOnce,
} from './appletv.mjs';
import { LgClient, assertClientKeyPinned, lgPowerStatus, readLgOnce } from './lg.mjs';
import { readSonosNowPlaying } from './sonos.mjs';
import { cleanBitrate, fetchYamaha, readYamahaPlaying, yamahaAudio } from './yamaha.mjs';
import { matchesInput } from '../display/resolver.mjs';
import { noteDeviceTransition } from '../services/polling.mjs';

function timeoutOf(config, runtime) {
  return config.timeoutMs ?? runtime.timeoutMs ?? 5000;
}

function fetchOf(runtime) {
  return runtime.fetchImpl || fetch;
}

function inputAllowed(whenInputs, inputId) {
  if (whenInputs == null) return true;
  return matchesInput(inputId, whenInputs);
}

function gatedWithoutAuthority(whenInputs, inputId) {
  return whenInputs != null && (inputId == null || String(inputId).trim() === '');
}

function formatAppleRate(sampleRate) {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) return null;
  const khz = Math.round((sampleRate / 1000) * 1000) / 1000;
  return `${khz} KHZ`;
}

function formatAppleDepth(bitDepth) {
  if (!Number.isInteger(bitDepth) || bitDepth <= 0) return null;
  return `${bitDepth} BIT`;
}

function appleTvAudio(mrpAudio) {
  if (!mrpAudio || typeof mrpAudio !== 'object') return null;
  const raw = typeof mrpAudio.codec === 'string' ? mrpAudio.codec.trim() : '';
  let codec = raw || null;
  let family = 'orange';
  if (raw === 'ALAC' || raw === 'PCM') family = 'pcm';
  else if (raw === 'EC-3') codec = 'DOLBY DD+';
  else if (raw === 'AAC') codec = 'AAC';
  if (mrpAudio.atmos === true || raw === 'ATMOS' || raw === 'DOLBY ATMOS') {
    codec = raw === 'EC-3' ? 'DOLBY DD+' : (codec || 'DOLBY ATMOS');
    family = 'atmos';
  }
  if (!codec && !mrpAudio.sampleRate && !mrpAudio.bitDepth) return null;
  return {
    codec,
    family,
    sampleRate: formatAppleRate(mrpAudio.sampleRate),
    bitDepth: formatAppleDepth(mrpAudio.bitDepth),
    bitrate: mrpAudio.bitrate > 0 ? cleanBitrate(Math.round(mrpAudio.bitrate / 1000)) : null,
  };
}

export function appleTvObservation(state, selected = true) {
  return {
    source: 'appletv',
    active: true,
    selected,
    label: selected ? 'APPLE TV' : '',
    playbackState: appleTvPlaybackState(state),
    nowPlaying: appleTvNowPlaying(state),
    appleMusicPlaying: appleMusicNowPlaying(state),
    audio: appleTvAudio(state?.audio),
    mrpAudio: state?.audio ?? null,
    mrpAudioChecked: Boolean(state?.audioChecked),
    mediaUnavailable: selected && !state?.ok,
  };
}

export function sonosObservation(playing) {
  if (!playing) return { source: 'sonos', active: false };
  const track = playing.track?.trim() || '';
  const appleMusicPlaying = playing.service === 'APPLE MUSIC' && track
    ? {
      track,
      artist: playing.artist?.trim() || '',
      album: playing.album?.trim() || '',
      ...(playing.appleMusicTrackId && { trackId: playing.appleMusicTrackId }),
    }
    : null;
  return {
    source: 'sonos',
    active: true,
    playbackState: playing.playbackState,
    label: playing.service || 'SONOS',
    nowPlaying: track ? {
      track,
      artist: playing.artist?.trim() || '',
      album: playing.album?.trim() || '',
    } : null,
    ...(appleMusicPlaying && { appleMusicPlaying }),
    ...(playing.lossy && { lossy: true }),
    audio: {
      codec: playing.codec ?? null,
      family: playing.family || 'other',
      sampleRate: playing.sampleRate ?? null,
      bitDepth: playing.bitDepth ?? null,
      bitrate: playing.bitrate ?? null,
    },
  };
}

export function createYamahaSource(config, runtime = {}) {
  const call = (pathname, signal) => fetchYamaha(config.host, pathname, 'v1', {
    signal,
    fetchImpl: fetchOf(runtime),
    timeoutMs: timeoutOf(config, runtime),
  });
  return {
    type: 'yamaha',
    powerAuthority: true,
    close() {},
    async probe() {
      const [status, signal, netusb] = await Promise.allSettled([
        call('main/getStatus'),
        call('main/getSignalInfo'),
        call('netusb/getPlayInfo'),
      ]);
      const unwrap = (result) => (result.status === 'fulfilled' ? result.value : { error: result.reason.message });
      return { status: unwrap(status), signal: unwrap(signal), netusb: unwrap(netusb) };
    },
    async readStatus({ signal } = {}) {
      const status = await call('main/getStatus', signal);
      if (status.power === 'standby') return { active: false, power: 'standby' };
      if (status.power !== 'on') throw new Error(`Unexpected Yamaha power state: ${status.power}`);
      const rawInput = typeof status.input === 'string' ? status.input.trim() : '';
      const inputId = rawInput ? rawInput.toLowerCase() : null;
      const text = typeof status.input_text === 'string' ? status.input_text.trim() : '';
      return {
        active: true,
        power: 'on',
        inputId,
        label: text || rawInput || 'INPUT',
      };
    },
    async readObservation({ signal, status }) {
      const [playing, signalInfo] = await Promise.all([
        readYamahaPlaying(config.host, status.inputId, {
          signal,
          fetchImpl: fetchOf(runtime),
          timeoutMs: timeoutOf(config, runtime),
        }),
        call('main/getSignalInfo', signal),
      ]);
      return {
        source: 'yamaha',
        active: true,
        powerAuthority: true,
        inputId: status.inputId,
        label: status.label,
        audio: yamahaAudio(signalInfo, status.inputId),
        playbackState: playing?.playbackState ?? null,
        nowPlaying: playing?.nowPlaying ?? null,
      };
    },
  };
}

export function createLgSource(config, runtime = {}) {
  const client = runtime.lgClient || new LgClient({
    host: config.host,
    clientKey: config.clientKey || '',
    certFingerprint: config.certFingerprint || '',
    timeoutMs: timeoutOf(config, runtime),
    retryCooldownMs: runtime.retryCooldownMs ?? 15000,
  });
  return {
    type: 'lg',
    close() { client.close(); },
    async probe() {
      if (!config.host || !config.clientKey) return { skipped: 'LG host / client key not set' };
      return readLgOnce({
        host: config.host,
        clientKey: config.clientKey,
        certFingerprint: config.certFingerprint || '',
        timeoutMs: timeoutOf(config, runtime),
      });
    },
    async read({ inputId, signal } = {}) {
      if (signal?.aborted) {
        throw Object.assign(new Error('LG read aborted'), { name: 'AbortError' });
      }
      if (gatedWithoutAuthority(config.whenInputs, inputId)) {
        client.close();
        return { source: 'lg', active: false, unavailable: true };
      }
      if (!inputAllowed(config.whenInputs, inputId)) {
        client.close();
        return { source: 'lg', active: false };
      }
      const state = await client.readVideoState({ signal });
      const power = lgPowerStatus(state?.power);
      if (!state || power === 'unknown') return { source: 'lg', active: false, unavailable: true };
      const active = power === 'active';
      return {
        source: 'lg',
        active,
        ...(active && { video: state.dynamicRange || null }),
      };
    },
  };
}

export function createAppleTvSource(config, runtime = {}) {
  const client = new AppleTvClient({
    host: config.host,
    airplayCredentials: config.airplayCredentials || '',
    companionCredentials: config.companionCredentials || '',
    timeoutMs: timeoutOf(config, runtime),
    onUpdate: () => runtime.onUpdate?.(),
    spawnImpl: runtime.spawnImpl,
    pythonBin: runtime.pythonBin,
    bridgePath: runtime.bridgePath,
    log: runtime.log,
  });
  const onceOptions = (signal) => ({
    host: config.host,
    airplayCredentials: config.airplayCredentials || '',
    companionCredentials: config.companionCredentials || '',
    timeoutMs: timeoutOf(config, runtime),
    signal,
    spawnImpl: runtime.spawnImpl,
    pythonBin: runtime.pythonBin,
    bridgePath: runtime.bridgePath,
  });
  return {
    type: 'appletv',
    close() { client.close(); },
    async probe() {
      if (!config.host || (!config.airplayCredentials && !config.companionCredentials)) {
        return { skipped: 'Apple TV host / credentials not set' };
      }
      return readAppleTvOnce(onceOptions());
    },
    async read({ inputId, oneShot = false, signal } = {}) {
      if (gatedWithoutAuthority(config.whenInputs, inputId)) {
        client.close();
        return { source: 'appletv', active: false, unavailable: true };
      }
      if (!inputAllowed(config.whenInputs, inputId)) {
        client.close();
        return { source: 'appletv', active: false };
      }
      if (!config.airplayCredentials && !config.companionCredentials) return appleTvObservation(null);
      let state = null;
      try {
        state = oneShot
          ? await readAppleTvOnce(onceOptions(signal))
          : await client.readState({ waitMs: 2500, signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        state = null;
      }
      return appleTvObservation(state);
    },
  };
}

export function createSonosSource(config, runtime = {}) {
  const down = runtime.deviceDown || new Set();
  const name = runtime.deviceName || 'Sonos';
  const read = (signal) => readSonosNowPlaying({
    host: config.host,
    port: config.port || 1400,
    timeoutMs: timeoutOf(config, runtime),
    signal,
    fetchImpl: fetchOf(runtime),
    lookupImpl: runtime.lookupImpl,
    followCoordinator: true,
  });
  return {
    type: 'sonos',
    close() {},
    async probe() {
      return read();
    },
    async read({ inputId, signal } = {}) {
      if (gatedWithoutAuthority(config.whenInputs, inputId)) {
        return { source: 'sonos', active: false, unavailable: true };
      }
      if (!inputAllowed(config.whenInputs, inputId)) {
        return { source: 'sonos', active: false };
      }
      const playing = await read(signal);
      noteDeviceTransition(name, true, null, down);
      return sonosObservation(playing);
    },
  };
}

export function createSource(config, runtime) {
  switch (config.type) {
    case 'yamaha': return createYamahaSource(config, runtime);
    case 'lg': return createLgSource(config, runtime);
    case 'appletv': return createAppleTvSource(config, runtime);
    case 'sonos': return createSonosSource(config, runtime);
    default: throw new Error(`Unknown source ${config.type}`);
  }
}
