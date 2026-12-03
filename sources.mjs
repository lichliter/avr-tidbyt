import { createAppleMusicLookup } from './apple-music.mjs';
import {
  AppleTvClient,
  appleMusicNowPlaying,
  appleTvNowPlaying,
  readAppleTvOnce,
} from './appletv.mjs';
import {
  cleanBitDepth,
  cleanBitrate,
  cleanSampleRate,
  codecBadge,
  createStateStabilizer,
  createWakeableSleep,
  fetchYamaha,
  noteDeviceTransition,
  runWatch,
  tidbytClient,
} from './avr-tidbyt.mjs';
import { LgClient, assertClientKeyPinned, lgPowerStatus, readLgOnce } from './lg.mjs';
import { matchesInput, resolveDisplayState } from './resolver.mjs';
import { readSonosNowPlaying } from './sonos.mjs';

const NETUSB_INPUTS = new Set([
  'airplay', 'spotify', 'tidal', 'qobuz', 'deezer', 'amazon_music',
  'pandora', 'napster', 'siriusxm', 'net_radio', 'server', 'usb', 'mc_link',
]);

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

function yamahaAudio(signal, inputId) {
  return {
    ...codecBadge(signal?.audio, inputId),
    sampleRate: cleanSampleRate(signal?.audio?.fs),
    bitDepth: cleanBitDepth(signal?.audio?.bit),
    bitrate: cleanBitrate(signal?.audio?.bitrate ?? signal?.audio?.bit_rate),
  };
}

async function readYamahaPlaying(host, inputId, options) {
  if (!NETUSB_INPUTS.has(inputId)) return null;
  try {
    const info = await fetchYamaha(host, 'netusb/getPlayInfo', 'v1', options);
    if (info.playback !== 'play') return null;
    const track = info.track?.trim() || '';
    if (!track) return null;
    return {
      track,
      artist: info.artist?.trim() || '',
      album: info.album?.trim() || '',
    };
  } catch {
    return null;
  }
}

function sonosObservation(playing) {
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
      bitrate: null,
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
      const playingPromise = readYamahaPlaying(config.host, status.inputId, {
        signal,
        fetchImpl: fetchOf(runtime),
        timeoutMs: timeoutOf(config, runtime),
      });
      const signalInfo = await call('main/getSignalInfo', signal);
      return {
        source: 'yamaha',
        active: true,
        powerAuthority: true,
        inputId: status.inputId,
        label: status.label,
        audio: yamahaAudio(signalInfo, status.inputId),
        nowPlaying: await playingPromise,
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
      const base = {
        source: 'appletv',
        active: true,
        selected: true,
        label: 'APPLE TV',
      };
      if (!config.airplayCredentials && !config.companionCredentials) {
        return { ...base, nowPlaying: null, mediaUnavailable: true };
      }
      let state = null;
      try {
        state = oneShot
          ? await readAppleTvOnce(onceOptions(signal))
          : await client.readState({ waitMs: 2500, signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        state = null;
      }
      const audio = appleTvAudio(state?.audio);
      return {
        ...base,
        nowPlaying: appleTvNowPlaying(state),
        appleMusicPlaying: appleMusicNowPlaying(state),
        ...(audio && { audio }),
        mrpAudio: state?.audio || null,
        mrpAudioChecked: Boolean(state?.audioChecked),
        mediaUnavailable: !state?.ok,
      };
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

function createSource(config, runtime) {
  switch (config.type) {
    case 'yamaha': return createYamahaSource(config, runtime);
    case 'lg': return createLgSource(config, runtime);
    case 'appletv': return createAppleTvSource(config, runtime);
    case 'sonos': return createSonosSource(config, runtime);
    default: throw new Error(`Unknown source ${config.type}`);
  }
}

function linkAbort(signal) {
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  if (signal?.aborted) abort.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: abort.signal,
    abort,
    stop() { signal?.removeEventListener('abort', onAbort); },
  };
}

export function createDisplayController(displayConfig, runtime = {}) {
  const deviceDown = new Set();
  const wakeRef = { fn() {} };
  const timeoutMs = displayConfig.timeoutMs ?? runtime.timeoutMs ?? 5000;
  const pollMs = displayConfig.pollMs ?? runtime.pollMs ?? 4000;
  const hasYamaha = displayConfig.sources.some(source => source.type === 'yamaha');
  const sourceRuntime = {
    ...runtime,
    timeoutMs,
    deviceDown,
    deviceName: `${displayConfig.id} Sonos`,
    onUpdate: () => wakeRef.fn(),
  };
  const sources = displayConfig.sources.map((source) => {
    const next = source.type === 'lg' && hasYamaha && source.whenInputs == null
      ? { ...source, whenInputs: ['hdmi*', 'tv'] }
      : source;
    return createSource(next, sourceRuntime);
  });
  const authority = sources.find(source => source.powerAuthority) || null;
  const appleMusicLookup = runtime.appleMusicLookup || createAppleMusicLookup({ timeoutMs });
  const stabilize = createStateStabilizer(runtime.stabilizer);

  function closeSources() {
    for (const source of sources) source.close();
  }

  function close() {
    wakeRef.fn();
    closeSources();
  }

  async function readSibling(source, ctx) {
    try {
      return await source.read(ctx);
    } catch (error) {
      if (ctx.signal?.aborted || source.type !== 'sonos') throw error;
      noteDeviceTransition(sourceRuntime.deviceName, false, error, deviceDown);
      return { source: 'sonos', active: false };
    }
  }

  async function readAuthority(signal, oneShot) {
    const status = await authority.readStatus({ signal });
    if (!status.active) {
      for (const source of sources) {
        if (source !== authority) source.close();
      }
      return { power: 'standby' };
    }
    const linked = linkAbort(signal);
    try {
      const yamahaPromise = authority.readObservation({ signal: linked.signal, status });
      yamahaPromise.catch(() => linked.abort.abort());
      const ctx = { signal: linked.signal, inputId: status.inputId, oneShot };
      const siblings = sources
        .filter(source => source !== authority)
        .map(source => readSibling(source, ctx));
      const settled = await Promise.allSettled([yamahaPromise, ...siblings]);
      if (settled[0].status === 'rejected') throw settled[0].reason;
      const observations = [settled[0].value];
      for (const item of settled.slice(1)) {
        if (item.status === 'rejected') throw item.reason;
        observations.push(item.value);
      }
      return await resolveDisplayState(observations, {
        priority: displayConfig.priority,
        appleMusicLookup,
        signal: linked.signal,
      });
    } finally {
      linked.stop();
    }
  }

  async function readPeers(signal, oneShot) {
    const linked = linkAbort(signal);
    try {
      const ctx = { signal: linked.signal, oneShot };
      const settled = await Promise.allSettled(sources.map(source => source.read(ctx)));
      const observations = [];
      const failures = [];
      settled.forEach((item, index) => {
        if (item.status === 'rejected') {
          failures.push({ source: sources[index], error: item.reason });
          return;
        }
        if (item.value?.unavailable) {
          failures.push({
            source: sources[index],
            error: item.reason || new Error(`${sources[index].type} unavailable`),
          });
          return;
        }
        observations.push(item.value);
      });
      for (const failure of failures) {
        const name = failure.source.type === 'sonos'
          ? sourceRuntime.deviceName
          : `${displayConfig.id} ${failure.source.type}`;
        noteDeviceTransition(name, false, failure.error, deviceDown);
      }
      const state = await resolveDisplayState(observations, {
        priority: displayConfig.priority,
        appleMusicLookup,
        signal: linked.signal,
      });
      if (failures.length && state?.power !== 'on') throw failures[0].error;
      return state;
    } finally {
      linked.stop();
    }
  }

  async function readState({ oneShot = false, signal } = {}) {
    // A lone Sonos (or every source) network error must reject so the watch loop
    // keeps the last frame. Next to Yamaha, Sonos errors are logged and dropped.
    if (authority) return readAuthority(signal, oneShot);
    return readPeers(signal, oneShot);
  }

  async function probe() {
    for (const source of displayConfig.sources) {
      if (source.type !== 'lg') continue;
      assertClientKeyPinned({
        host: source.host,
        clientKey: source.clientKey,
        certFingerprint: source.certFingerprint,
      });
    }
    const out = {};
    await Promise.all(sources.map(async (source) => {
      const key = source.type === 'appletv' ? 'appleTv' : source.type;
      try {
        out[key] = await source.probe();
      } catch (error) {
        out[key] = { error: error.message };
      }
    }));
    const appleMusicTrack = appleMusicNowPlaying(out.appleTv);
    if (appleMusicTrack && !out.appleTv?.audio && !out.appleTv?.audioChecked) {
      out.appleMusicBadges = await appleMusicLookup.lookup(appleMusicTrack);
    } else if (Object.hasOwn(out, 'appleTv')) {
      out.appleMusicBadges = null;
    }
    return out;
  }

  async function push() {
    const state = await readState({ oneShot: true });
    await tidbytClient({ ...displayConfig.tidbyt, timeoutMs })(state);
    return state;
  }

  async function watch({ publish, signal = new AbortController().signal, logger = console, sleep } = {}) {
    const sleeper = createWakeableSleep();
    wakeRef.fn = () => sleeper.wake();
    try {
      await runWatch({
        readState: async () => stabilize(await readState({ signal })),
        publish,
        sleep: sleep || (ms => sleeper.sleep(ms)),
        signal,
        logger,
        pollMs,
      });
    } finally {
      wakeRef.fn = () => {};
      closeSources();
    }
  }

  return {
    id: displayConfig.id,
    tidbyt: displayConfig.tidbyt,
    timeoutMs,
    readState,
    probe,
    push,
    close,
    wake() { wakeRef.fn(); },
    watch,
  };
}
