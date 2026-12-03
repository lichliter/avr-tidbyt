const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const dataViewBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer').get;
const dataViewByteOffset = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset').get;
const dataViewByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer').get;
const typedArrayByteOffset = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset').get;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength').get;

function toFixedByteView(value) {
  if (ArrayBuffer.isView(value)) {
    let buffer;
    let offset;
    let length;
    try {
      buffer = dataViewBuffer.call(value);
      offset = dataViewByteOffset.call(value);
      length = dataViewByteLength.call(value);
    } catch {
      buffer = typedArrayBuffer.call(value);
      offset = typedArrayByteOffset.call(value);
      length = typedArrayByteLength.call(value);
    }
    try {
      arrayBufferByteLength.call(buffer);
    } catch {
      throw new TypeError('Unsupported response stream chunk');
    }
    return new Uint8Array(buffer, offset, length);
  }
  try {
    const length = arrayBufferByteLength.call(value);
    return new Uint8Array(value, 0, length);
  } catch {
    throw new TypeError('Unsupported response stream chunk');
  }
}

export async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // The body is already closed, locked, or not a stream.
  }
}

function contentLength(response) {
  const raw = response?.headers?.get?.('content-length');
  if (raw == null || String(raw).trim() === '') return null;
  if (!/^\d+$/.test(String(raw).trim())) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export async function readBoundedBody(response, maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('maxBytes must be a non-negative integer');
  }
  const declared = contentLength(response);
  if (declared != null && declared > maxBytes) {
    await cancelBody(response);
    throw new Error(`response exceeded ${maxBytes} bytes`);
  }

  const body = response?.body;
  if (body == null) return '';
  if (typeof body.getReader !== 'function') {
    throw new Error('response body is not streamable');
  }

  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      let bytes;
      let chunk;
      if (typeof value === 'string') {
        bytes = Buffer.byteLength(value, 'utf8');
        if (size + bytes > maxBytes) throw new Error(`response exceeded ${maxBytes} bytes`);
        chunk = bytes ? Buffer.from(value, 'utf8') : null;
      } else {
        const view = toFixedByteView(value);
        bytes = typedArrayByteLength.call(view);
        if (size + bytes > maxBytes) throw new Error(`response exceeded ${maxBytes} bytes`);
        if (bytes) {
          chunk = Buffer.allocUnsafe(bytes);
          chunk.set(view);
        }
      }
      size += bytes;
      if (chunk) chunks.push(chunk);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

export async function readBoundedJson(response, maxBytes) {
  const text = await readBoundedBody(response, maxBytes);
  if (!text) throw new SyntaxError('Unexpected end of JSON input');
  return JSON.parse(text);
}

export function annotateNetError(error, label) {
  const message = error?.message || '';
  const timedOut = error?.name === 'TimeoutError'
    || error?.name === 'AbortError'
    || /aborted due to timeout/i.test(message);
  if (timedOut) return new Error(`${label} timed out`);
  return new Error(`${label} failed: ${message || 'request failed'}`);
}

export function requestSignal(timeout, signal) {
  const timeoutSignal = AbortSignal.timeout(timeout);
  return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
}

export function redact(text, secrets) {
  let out = String(text || '');
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[redacted]');
  }
  return out;
}
