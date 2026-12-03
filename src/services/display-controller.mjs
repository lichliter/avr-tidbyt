import { createAppleMusicLookup } from './apple-music.mjs';
import { createStateStabilizer, createWakeableSleep, noteDeviceTransition, runWatch } from './polling.mjs';
import { tidbytClient } from './tidbyt.mjs';
import { resolveDisplayState } from '../display/resolver.mjs';
import { createSource } from '../sources/adapters.mjs';
import { appleMusicNowPlaying } from '../sources/appletv.mjs';
import { assertClientKeyPinned } from '../sources/lg.mjs';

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
