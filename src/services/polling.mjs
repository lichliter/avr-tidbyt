import { setTimeout as delay } from 'node:timers/promises';
import { pollMs } from '../config.mjs';

const deviceDown = new Set();

export function noteDeviceTransition(name, ok, error, state = deviceDown) {
  if (!ok) {
    if (state.has(name)) return;
    state.add(name);
    console.error(`${new Date().toISOString()} ${name} unavailable: ${error?.message || 'request failed'}`);
    return;
  }
  if (!state.has(name)) return;
  state.delete(name);
  console.log(`${new Date().toISOString()} ${name} recovered`);
}

const AUDIO_FIELDS = ['codec', 'family', 'sampleRate', 'bitDepth', 'bitrate'];

function holdAudioFields(next, committed) {
  const held = { ...next };
  for (const key of AUDIO_FIELDS) {
    if (Object.hasOwn(committed, key)) held[key] = committed[key];
    else delete held[key];
  }
  return held;
}

export function createStateStabilizer({ noSignalGraceMs = 4500, rateSkewGraceMs = 2500, now = Date.now } = {}) {
  let committed = null;
  let pendingNoSignalSince = null;
  let pendingRateSkewSince = null;

  return function stabilize(next) {
    if (!next || next.power !== 'on') {
      committed = next;
      pendingNoSignalSince = null;
      pendingRateSkewSince = null;
      return next;
    }

    const t = now();
    const sameInput = committed?.power === 'on' && committed.input === next.input;

    // Hold through brief HDMI clock re-locks (NO SIGNAL for 1-2s on sample rate change).
    if (sameInput && committed.codec && committed.codec !== 'NO SIGNAL' && next.codec === 'NO SIGNAL') {
      pendingRateSkewSince = null;
      pendingNoSignalSince ??= t;
      if (t - pendingNoSignalSince < noSignalGraceMs) return holdAudioFields(next, committed);
    }
    pendingNoSignalSince = null;

    // On Apple Music, HDMI sample rate often switches 1-2s before MRP pushes the new track title.
    // Wait briefly so the new rate and new track publish together in a single clean frame.
    const sameTrack = sameInput
      && committed.appleMusicPlaying && next.appleMusicPlaying
      && committed.nowPlaying?.track
      && committed.nowPlaying.track === next.nowPlaying?.track;
    if (sameTrack && committed.sampleRate && next.sampleRate && committed.sampleRate !== next.sampleRate) {
      pendingRateSkewSince ??= t;
      if (t - pendingRateSkewSince < rateSkewGraceMs) return holdAudioFields(next, committed);
    }
    pendingRateSkewSince = null;

    committed = next;
    return next;
  };
}

export async function publishChanged(previous, state, publish, options) {
  const key = JSON.stringify(state);
  if (key === previous) return previous;
  await publish?.(state, options);
  return key;
}

export async function runWatch({
  readState: read,
  publish,
  sleep = delay,
  signal = new AbortController().signal,
  logger = console,
  pollMs: interval = pollMs,
  now = () => performance.now(),
} = {}) {
  let previous;
  let lastError;
  while (!signal.aborted) {
    const started = now();
    let publishing = false;
    try {
      const state = await read();
      if (signal.aborted) break;
      const before = previous;
      publishing = true;
      previous = await publishChanged(previous, state, publish, { signal });
      publishing = false;
      if (previous !== before) logger.log(new Date().toISOString(), previous);
      lastError = undefined;
    } catch (error) {
      if (publishing) previous = undefined;
      const message = error?.message || String(error);
      if (lastError !== message) {
        logger.error(new Date().toISOString(), message);
        lastError = message;
      }
    }
    if (signal.aborted) break;
    await sleep(Math.max(0, interval - (now() - started)));
  }
}

export function createWakeableSleep() {
  let pending = false;
  let wakeSleep;
  return {
    wake() {
      if (wakeSleep) wakeSleep();
      else pending = true;
    },
    sleep(ms) {
      if (pending || ms <= 0) {
        pending = false;
        return Promise.resolve();
      }
      return new Promise(resolve => {
        const timer = setTimeout(() => wakeSleep(), ms);
        wakeSleep = () => {
          clearTimeout(timer);
          wakeSleep = null;
          resolve();
        };
      });
    },
  };
}
