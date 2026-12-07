import { appleMusicAudioOverride, parseSampleRateKhz } from '../services/apple-music.mjs';

export const SOURCE_TYPES = ['yamaha', 'lg', 'appletv', 'sonos'];

export const DEFAULT_PRIORITIES = {
  nowPlaying: ['appletv', 'sonos', 'yamaha'],
  label: ['appletv', 'sonos', 'yamaha'],
  video: ['lg'],
  audioCodec: ['yamaha', 'sonos', 'appletv'],
  sampleRate: ['yamaha', 'sonos', 'appletv'],
  bitDepth: ['yamaha', 'sonos', 'appletv'],
  bitrate: ['yamaha', 'sonos', 'appletv'],
};

const ACTIVE_PLAYBACK_STATES = new Set(['playing', 'seeking', 'loading']);
const VIDEO_VALUES = new Set(['DV', 'HDR', 'SDR']);

export function matchesInput(inputId, patterns) {
  const id = String(inputId ?? '').trim().toLowerCase();
  const list = Array.isArray(patterns) ? patterns : String(patterns ?? '').split(',');
  return list.some((pattern) => {
    const raw = String(pattern ?? '').trim().toLowerCase();
    if (!raw) return false;
    if (raw.endsWith('*')) return id.startsWith(raw.slice(0, -1));
    return id === raw;
  });
}

function priorityOf(priority) {
  return { ...DEFAULT_PRIORITIES, ...(priority && typeof priority === 'object' ? priority : {}) };
}

function observationRank(obs) {
  return (obs.active ? 2 : 0) + (obs.selected ? 1 : 0);
}

function dedupeObservations(observations) {
  const bySource = new Map();
  for (const obs of observations || []) {
    if (!obs || typeof obs !== 'object') continue;
    if (!SOURCE_TYPES.includes(obs.source)) continue;
    const existing = bySource.get(obs.source);
    if (!existing || observationRank(obs) > observationRank(existing)) bySource.set(obs.source, obs);
  }
  return bySource;
}

function ordered(bySource, names, { selected = false } = {}) {
  const list = [];
  for (const name of names || []) {
    const obs = bySource.get(name);
    if (!obs) continue;
    if (selected ? (obs.active || obs.selected) : obs.active) list.push(obs);
  }
  return list;
}

function textValue(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function copyNowPlaying(value) {
  if (!value || typeof value !== 'object') return null;
  const track = textValue(value.track);
  if (!track) return null;
  const playing = {
    track,
    artist: textValue(value.artist),
    album: textValue(value.album),
  };
  const appName = textValue(value.appName);
  if (appName) playing.appName = appName;
  return playing;
}

function audioField(obs, field) {
  const value = obs?.audio?.[field];
  if (value == null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return value;
}

function sonosReportedAudio(obs) {
  if (obs?.lossy === true || obs?.audio?.lossy === true) return true;
  const reported = obs?.audio;
  return Boolean(reported?.codec || reported?.bitDepth || reported?.sampleRate);
}

function firstAudio(bySource, names) {
  for (const obs of ordered(bySource, names)) {
    if (obs.audio && typeof obs.audio === 'object') return { audio: obs.audio, source: obs.source };
  }
  return null;
}

function firstField(bySource, names, field) {
  for (const obs of ordered(bySource, names)) {
    const value = audioField(obs, field);
    if (value != null) return { value, source: obs.source };
  }
  return { value: null, source: null };
}

function attributableSource(source) {
  return source === 'yamaha' || source === 'appletv';
}

export async function resolveDisplayState(observations, { priority, appleMusicLookup, signal } = {}) {
  const list = Array.isArray(observations) ? observations : [];
  if (list.some(obs => obs && obs.powerAuthority === true && !obs.active && obs.unavailable !== true)) {
    return { power: 'standby' };
  }
  // A standalone Sonos room is on only while its transport is active.
  const known = list.filter(obs => obs && obs.unavailable !== true
    && (obs.source !== 'sonos' || ACTIVE_PLAYBACK_STATES.has(obs.playbackState)));
  const bySource = dedupeObservations(known);
  if (![...bySource.values()].some(obs => obs.active)) {
    if (list.some(obs => obs?.unavailable === true)) return null;
    return { power: 'standby' };
  }

  const order = priorityOf(priority);
  let nowPlaying = null;
  let nowPlayingSource = null;
  for (const obs of ordered(bySource, order.nowPlaying)) {
    if (!ACTIVE_PLAYBACK_STATES.has(obs.playbackState)) continue;
    nowPlaying = copyNowPlaying(obs.nowPlaying);
    if (nowPlaying) {
      nowPlayingSource = obs.source;
      break;
    }
  }

  let input = '';
  for (const obs of ordered(bySource, order.label, { selected: true })) {
    input = textValue(obs.label);
    if (input) break;
  }
  if (!input) input = 'INPUT';

  let video = null;
  for (const obs of ordered(bySource, order.video)) {
    const candidate = obs.video;
    if (VIDEO_VALUES.has(candidate)) {
      video = candidate;
      break;
    }
  }

  const appleTv = bySource.get('appletv');
  const sonosObs = bySource.get('sonos');
  const appleMusic = appleTv?.active && appleTv.playbackState === 'playing'
    && appleTv.appleMusicPlaying && typeof appleTv.appleMusicPlaying === 'object'
    ? appleTv.appleMusicPlaying
    : null;
  const appleMusicOwnsPlayback = nowPlayingSource === 'appletv' && Boolean(appleMusic);
  const appleTvAudioActive = ACTIVE_PLAYBACK_STATES.has(appleTv?.playbackState);
  const audioOrder = (names) => (names || []).filter(name =>
    (name !== 'appletv' || appleTvAudioActive) && (!appleMusicOwnsPlayback || attributableSource(name)));

  const primaryPick = firstAudio(bySource, audioOrder(order.audioCodec));
  const primary = primaryPick?.audio ?? null;
  const audioSource = primaryPick?.source ?? null;
  const sample = firstField(bySource, audioOrder(order.sampleRate), 'sampleRate');
  const depth = firstField(bySource, audioOrder(order.bitDepth), 'bitDepth');
  const bitrate = firstField(bySource, audioOrder(order.bitrate), 'bitrate');
  const audio = {
    codec: primary ? (primary.codec ?? null) : null,
    family: textValue(primary?.family) || 'other',
    sampleRate: sample.value,
    bitDepth: depth.value,
    bitrate: bitrate.value,
  };
  const provenance = {
    audioCodecSource: audioSource,
    sampleRateSource: sample.source,
    bitDepthSource: depth.source,
    bitrateSource: bitrate.source,
  };

  if (appleMusicOwnsPlayback) {
    if (!attributableSource(provenance.audioCodecSource)) {
      audio.codec = null;
      audio.family = 'other';
    }
    if (!attributableSource(provenance.sampleRateSource)) audio.sampleRate = null;
    if (!attributableSource(provenance.bitDepthSource)) audio.bitDepth = null;
    if (!attributableSource(provenance.bitrateSource)) audio.bitrate = null;
    const mrpAudio = appleTv.mrpAudio || null;
    const mrpAudioChecked = Boolean(appleTv.mrpAudioChecked);
    const mrpAudioKnown = Boolean(mrpAudio || mrpAudioChecked);
    let badges = null;
    if (
      !mrpAudioKnown
      && audio.family === 'pcm'
      && parseSampleRateKhz(audio.sampleRate) <= 48
      && appleMusicLookup
    ) {
      badges = await appleMusicLookup.lookup(appleMusic, { signal });
    }
    const appleDepthOnYamahaWire = depth.source === 'appletv' && sample.source === 'yamaha';
    const fallbackDepth = appleDepthOnYamahaWire
      ? firstField(bySource, audioOrder(order.bitDepth).filter(name => name !== 'appletv'), 'bitDepth').value
      : audio.bitDepth;
    const overrideInput = appleDepthOnYamahaWire ? { ...audio, bitDepth: fallbackDepth } : audio;
    const override = appleMusicAudioOverride(badges, overrideInput, mrpAudio, { mrpAudioChecked });
    if (appleDepthOnYamahaWire && !Object.hasOwn(override, 'bitDepth')) audio.bitDepth = fallbackDepth;
    Object.assign(audio, override);
  }

  const sonosAppleMusic = nowPlayingSource === 'sonos'
    && sonosObs?.playbackState === 'playing'
    && sonosObs.appleMusicPlaying
    && typeof sonosObs.appleMusicPlaying === 'object'
    ? sonosObs.appleMusicPlaying
    : null;
  const sonosWireEligible = audio.codec == null || (audioSource === 'yamaha' && audio.family === 'pcm');
  if (sonosAppleMusic && appleMusicLookup && !sonosReportedAudio(sonosObs) && sonosWireEligible) {
    const badges = await appleMusicLookup.lookup(sonosAppleMusic, { signal, allowAlbumFallback: true });
    if (badges?.lossless || badges?.hiResLossless) {
      audio.codec = 'ALAC';
      audio.family = 'pcm';
    }
  }

  return {
    power: 'on',
    input,
    mute: false,
    codec: audio.codec ?? null,
    family: audio.family || 'other',
    sampleRate: audio.sampleRate ?? null,
    bitDepth: audio.bitDepth ?? null,
    bitrate: audio.bitrate ?? null,
    ...(appleMusicOwnsPlayback && { appleMusicPlaying: true }),
    ...(appleTv?.selected && appleTv.mediaUnavailable && { mediaUnavailable: true }),
    video,
    nowPlaying,
  };
}
