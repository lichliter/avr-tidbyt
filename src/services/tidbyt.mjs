import { assertTidbytApiBase, assertTidbytId, timeoutMs } from '../config.mjs';
import { prepareFrame } from '../display/frame.mjs';
import { annotateNetError, redact, requestSignal } from '../http.mjs';

async function tidbytErrorDetail(body, token) {
  if (!body) return '';
  let size = 0;
  const chunks = [];
  for await (const chunk of body) {
    size += chunk.length;
    if (size > 1024) return '';
    chunks.push(chunk);
  }
  return redact(Buffer.concat(chunks).toString('utf8'), [token]).slice(0, 120);
}

export function tidbytClient(config) {
  const explicit = Boolean(config && typeof config === 'object');
  let deviceId = explicit ? undefined : process.env.TIDBYT_DEVICE_ID;
  if (explicit && config.deviceId !== undefined) {
    deviceId = assertTidbytId(config.deviceId, 'TIDBYT_DEVICE_ID');
  }
  const token = explicit ? config.apiToken : process.env.TIDBYT_API_TOKEN;
  if (!deviceId || !token) throw new Error('Set TIDBYT_DEVICE_ID and TIDBYT_API_TOKEN in .env');
  if (!explicit) assertTidbytId(deviceId, 'TIDBYT_DEVICE_ID');
  let installation;
  if (!explicit) {
    installation = process.env.TIDBYT_INSTALLATION_ID || 'yamahaavr';
  } else if (config.installationId !== undefined) {
    installation = assertTidbytId(config.installationId, 'installationId');
  } else {
    installation = 'yamahaavr';
  }
  assertTidbytId(installation, 'installationId');
  const background = explicit
    ? String(config.background ?? 'true')
    : (process.env.TIDBYT_BACKGROUND ?? 'true');
  if (background !== 'true' && background !== 'false') {
    throw new Error('TIDBYT_BACKGROUND must be true or false');
  }
  const base = assertTidbytApiBase(explicit
    ? (config.apiBase || process.env.TIDBYT_API_BASE || 'https://api.tidbyt.com/v0/devices')
    : (process.env.TIDBYT_API_BASE || 'https://api.tidbyt.com/v0/devices'));
  const requestTimeout = explicit && config.timeoutMs ? config.timeoutMs : timeoutMs;
  const fetchImpl = explicit && config.fetchImpl ? config.fetchImpl : fetch;
  const device = `${base}/${encodeURIComponent(deviceId)}`;

  const deduplicate = config?.deduplicateFrames === true;
  let previous;

  async function publish(state, { signal } = {}) {
    const standby = state.power === 'standby';
    const operation = standby ? 'delete' : 'push';
    const url = standby
      ? `${device}/installations/${encodeURIComponent(installation)}`
      : `${device}/push`;
    let response;
    let frame;
    try {
      signal?.throwIfAborted();
      if (!standby) {
        frame = prepareFrame(state);
        const { title, subtitle, pixels } = frame.key;
        if (previous && title === previous.title && subtitle === previous.subtitle
          && pixels.equals(previous.pixels)) return;
      }
      // A failed request can still have reached the display. Force the next update.
      previous = undefined;
      response = await fetchImpl(url, {
        method: standby ? 'DELETE' : 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: standby ? undefined : JSON.stringify({
          deviceID: deviceId,
          installationID: installation,
          background: background === 'true',
          image: (await frame.encode()).toString('base64'),
        }),
        redirect: 'error',
        signal: requestSignal(requestTimeout, signal),
      });
    } catch (error) {
      if (signal?.aborted) throw new Error(`Tidbyt ${operation} aborted`);
      throw annotateNetError(error, `Tidbyt ${operation}`);
    }
    if (!response.ok && !(standby && response.status === 404)) {
      const detail = await tidbytErrorDetail(response.body, token).catch(() => '');
      throw new Error(`Tidbyt ${operation}: HTTP ${response.status}${detail ? ` (${detail})` : ''}`);
    }
    await response.body?.cancel().catch(() => {});
    if (deduplicate) previous = frame?.key;
  }

  if (!deduplicate) return publish;
  // Order updates to this installation even if two callers publish together.
  let pending = Promise.resolve();
  return (state, options) => {
    const result = pending.then(() => publish(state, options));
    pending = result.catch(() => {});
    return result;
  };
}
