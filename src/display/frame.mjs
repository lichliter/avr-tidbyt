const width = 64;
const height = 32;
const VIEW_X = 2;
const VIEW_W = 60;
const MAX_MARQUEE_FRAMES = 500;
const MIN_WEBP_DELAY_MS = 11;
const MAX_WEBP_DELAY_MS = 65535;
const BG = Buffer.from([6, 10, 16]);
const TITLE_COLOR = [242, 246, 250];
const ARTIST_COLOR = [160, 188, 214];

const glyphs = {
  A: '25755', B: '65656', C: '34443', D: '65556', E: '74647',
  F: '74644', G: '34553', H: '55755', I: '72227', J: '11152',
  K: '55655', L: '44447', M: '57555', N: '75555', O: '25552',
  P: '65644', Q: '25573', R: '65655', S: '34216', T: '72222',
  U: '55557', V: '55522', W: '55575', X: '55255', Y: '55222', Z: '71247',
  0: '75557', 1: '26227', 2: '71247', 3: '71217', 4: '55711',
  5: '74617', 6: '34653', 7: '71122', 8: '75757', 9: '35716',
  '-': '00700', '+': '02720', '.': '00002', ':': '02020', ',': '00024',
  '/': '11244', "'": '22000', '!': '22202', '&': '25253', '(': '24442',
  ')': '21112', '_': '00007', ' ': '00000', '?': '61202',
};

const CODEC_COLORS = {
  atmos: { fg: [208, 134, 255], bg: [52, 24, 80] },
  pcm: { fg: [104, 224, 152], bg: [18, 52, 34] },
  orange: { fg: [255, 168, 72], bg: [68, 36, 12] },
  other: { fg: [176, 192, 208], bg: [28, 38, 50] },
};

const VIDEO_STYLES = {
  '?': CODEC_COLORS.other,
  DV: { fg: [208, 134, 255], bg: [52, 24, 80] },
  HDR: { fg: [255, 168, 72], bg: [68, 36, 12] },
  SDR: { fg: [104, 224, 152], bg: [18, 52, 34] },
};

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\-+.:,/'!&()_? ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textWidth(text, scale = 1) {
  if (!text) return 0;
  return (text.length * 4 - 1) * scale;
}

function fitText(raw, maxPixels) {
  const clean = normalizeText(raw);
  const maxChars = Math.max(1, Math.floor((maxPixels + 1) / 4));
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 2) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 1).trimEnd()}.`;
}

function compactCodec(codec) {
  return normalizeText(codec)
    .replace(/^DOLBY\s+/, '')
    .replace(/^DTS-HD\s+MA$/, 'DTS-HD');
}

function compactRate(sampleRate) {
  const clean = normalizeText(sampleRate);
  if (!clean) return '';
  return clean.replace(/\s*KHZ$/, 'K').replace(/\s*MHZ$/, 'M');
}

function compactBitDepth(bitDepth) {
  const clean = normalizeText(bitDepth);
  if (!clean) return '';
  const match = clean.match(/^(\d+)\s*-?\s*BIT$/);
  return match ? match[1] : clean;
}

function compactBitrate(bitrate, { shortUnit = false } = {}) {
  const clean = normalizeText(bitrate);
  if (!clean) return '';
  const match = clean.match(/^(\d+)\s*KBPS$/);
  if (!match) return clean;
  return shortUnit ? `${match[1]}K` : `${match[1]}KBPS`;
}

export function formatRateLine(state) {
  const sampleRate = normalizeText(state.sampleRate);
  const bitDepth = normalizeText(state.bitDepth);
  const bitrate = normalizeText(state.bitrate);
  const compactBit = compactBitDepth(bitDepth);
  const compactFs = compactRate(sampleRate);

  if (bitDepth && sampleRate && bitrate) {
    const short = `${compactBit}/${compactFs} ${compactBitrate(bitrate, { shortUnit: true })}`;
    if (textWidth(short) <= 60) return short;
    return `${compactBit}/${sampleRate}`;
  }
  if (bitDepth && sampleRate) return `${compactBit}/${sampleRate}`;
  if (sampleRate && bitrate) {
    const full = `${compactFs} ${compactBitrate(bitrate)}`;
    if (textWidth(full) <= 60) return full;
    return `${compactFs} ${compactBitrate(bitrate, { shortUnit: true })}`;
  }
  if (bitDepth && bitrate) return `${compactBit}B ${compactBitrate(bitrate)}`;
  if (sampleRate) return sampleRate;
  if (bitDepth) return bitDepth;
  if (bitrate) return bitrate;
  return state.family === 'analog' ? 'ANALOG' : '';
}

export function formatMusicFooter(state, maxPixels = 60) {
  const codec = compactCodec(state.codec);
  const sampleRate = normalizeText(state.sampleRate);
  const bitDepth = normalizeText(state.bitDepth);
  const bitrate = normalizeText(state.bitrate);
  const compactBit = compactBitDepth(bitDepth);
  const compactFs = compactRate(sampleRate);
  const bitRatePart = bitDepth && sampleRate
    ? `${compactBit}/${compactFs}`
    : (compactFs || (compactBit ? `${compactBit}B` : ''));
  const kbpsFull = compactBitrate(bitrate);
  const kbpsShort = compactBitrate(bitrate, { shortUnit: true });

  const candidates = [];
  if (bitrate) {
    if (bitRatePart) {
      if (!bitDepth) candidates.push([codec, bitRatePart, kbpsFull].filter(Boolean).join(' '));
      candidates.push([codec, bitRatePart, kbpsShort].filter(Boolean).join(' '));
      candidates.push([codec, bitRatePart].filter(Boolean).join(' '));
    } else {
      candidates.push([codec, kbpsFull].filter(Boolean).join(' '));
      candidates.push([codec, kbpsShort].filter(Boolean).join(' '));
    }
  } else {
    candidates.push([codec, bitRatePart].filter(Boolean).join(' '));
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (textWidth(candidate) <= maxPixels) return candidate;
  }
  return fitText(candidates.at(-1) || '', maxPixels);
}

function phaseFrames(axis, period, holdMs, stepMs) {
  const frames = [{
    tOff: 0,
    aOff: 0,
    tWrap: axis === 'title' ? period : 0,
    aWrap: axis === 'artist' ? period : 0,
    delay: holdMs,
  }];
  for (let s = 1; s < period; s++) {
    frames.push({
      tOff: axis === 'title' ? s : 0,
      aOff: axis === 'artist' ? s : 0,
      tWrap: axis === 'title' ? period : 0,
      aWrap: axis === 'artist' ? period : 0,
      delay: stepMs,
    });
  }
  return frames;
}

function edgeAlpha(x, clipLeft, clipRight) {
  let alpha = 1;
  if (clipLeft) {
    if (x === VIEW_X) alpha = 0.28;
    else if (x === VIEW_X + 1) alpha = 0.65;
  }
  if (clipRight) {
    const right = VIEW_X + VIEW_W - 1;
    if (x === right) alpha = Math.min(alpha, 0.28);
    else if (x === right - 1) alpha = Math.min(alpha, 0.65);
  }
  return alpha;
}

function blendTowardBg(color, alpha) {
  return [
    Math.round(BG[0] + (color[0] - BG[0]) * alpha),
    Math.round(BG[1] + (color[1] - BG[1]) * alpha),
    Math.round(BG[2] + (color[2] - BG[2]) * alpha),
  ];
}

function paintClippedText(pixels, clean, offsetPx, wrapPeriod, y, color, edgeFade) {
  if (!clean) return;
  const fullWidth = textWidth(clean);
  blit(VIEW_X - offsetPx);
  if (wrapPeriod > 0) blit(VIEW_X - offsetPx + wrapPeriod);

  function blit(origin) {
    const viewRight = VIEW_X + VIEW_W;
    const clipLeft = origin < VIEW_X;
    const clipRight = origin + fullWidth > viewRight;
    const first = Math.max(0, Math.ceil((VIEW_X - origin - 2) / 4));
    const end = Math.min(clean.length, Math.ceil((viewRight - origin) / 4));
    for (let i = first; i < end; i++) {
      const cursor = origin + 4 * i;
      const rows = glyphs[clean[i]];
      for (let row = 0; row < 5; row++) {
        const bits = Number(rows[row]);
        const py = y + row;
        for (let col = 0; col < 3; col++) {
          if ((bits & (4 >> col)) === 0) continue;
          const x = cursor + col;
          if (x < VIEW_X || x >= viewRight) continue;
          const alpha = edgeFade ? edgeAlpha(x, clipLeft, clipRight) : 1;
          const rgb = alpha < 1 ? blendTowardBg(color, alpha) : color;
          const offset = (py * width + x) * 3;
          pixels[offset] = rgb[0];
          pixels[offset + 1] = rgb[1];
          pixels[offset + 2] = rgb[2];
        }
      }
    }
  }
}

function requireMarqueeInt(name, value, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
    const limit = max === undefined ? `>= ${min}` : `from ${min} to ${max}`;
    throw new RangeError(`${name} must be an integer ${limit}`);
  }
}

export function buildMarqueePlan(rawTitle, rawSubtitle, options = {}) {
  const slotMs = options.slotMs ?? 15000;
  const baseStepMs = options.baseStepMs ?? 65;
  const minStepMs = options.minStepMs ?? 35;
  const baseHoldMs = options.baseHoldMs ?? 1400;
  const minHoldMs = options.minHoldMs ?? 800;
  const gapPx = options.gapPx ?? 16;
  const maxFrames = options.maxFrames ?? MAX_MARQUEE_FRAMES;

  requireMarqueeInt('baseStepMs', baseStepMs, MIN_WEBP_DELAY_MS, MAX_WEBP_DELAY_MS);
  requireMarqueeInt('minStepMs', minStepMs, MIN_WEBP_DELAY_MS, MAX_WEBP_DELAY_MS);
  requireMarqueeInt('baseHoldMs', baseHoldMs, MIN_WEBP_DELAY_MS, MAX_WEBP_DELAY_MS);
  requireMarqueeInt('minHoldMs', minHoldMs, MIN_WEBP_DELAY_MS, MAX_WEBP_DELAY_MS);
  if (minStepMs > baseStepMs) throw new RangeError('minStepMs must be <= baseStepMs');
  if (minHoldMs > baseHoldMs) throw new RangeError('minHoldMs must be <= baseHoldMs');
  requireMarqueeInt('gapPx', gapPx, 0);
  requireMarqueeInt('maxFrames', maxFrames, 2, MAX_MARQUEE_FRAMES);

  const fullTitle = normalizeText(rawTitle);
  const fullSubtitle = normalizeText(rawSubtitle);
  const overflowing = (text) => textWidth(text) > VIEW_W;
  const still = (trimmed) => ({
    animated: false,
    title: trimmed ? fitText(fullTitle, VIEW_W) : fullTitle,
    subtitle: trimmed ? fitText(fullSubtitle, VIEW_W) : fullSubtitle,
    frames: [{ tOff: 0, aOff: 0, tWrap: 0, aWrap: 0, delay: 0 }],
    totalMs: 0,
    stepMs: baseStepMs,
    holdMs: baseHoldMs,
    trimmed,
  });

  const titleOverflows = overflowing(fullTitle);
  const subtitleOverflows = overflowing(fullSubtitle);
  if (!titleOverflows && !subtitleOverflows) return still(false);

  const slotIsInt = typeof slotMs === 'number' && Number.isInteger(slotMs);
  if (!slotIsInt || slotMs < minHoldMs + minStepMs) return still(true);

  // Sixteen characters is the shortest string wider than the 60px viewport.
  const minOverflowScroll = 62 + gapPx;

  function scrollRoom(holdsCount) {
    const frameRoom = maxFrames - holdsCount;
    const timeBudget = slotMs - holdsCount * minHoldMs;
    if (frameRoom < 1 || timeBudget < minStepMs) return 0;
    return Math.min(frameRoom, Math.floor(timeBudget / minStepMs));
  }

  function pace(holdsCount, scrollFrames) {
    if (holdsCount * baseHoldMs + scrollFrames * baseStepMs <= slotMs) {
      return { holdMs: baseHoldMs, stepMs: baseStepMs };
    }
    const pacedStep = Math.floor((slotMs - holdsCount * baseHoldMs) / scrollFrames);
    if (pacedStep >= minStepMs) return { holdMs: baseHoldMs, stepMs: pacedStep };
    const tightStep = Math.floor((slotMs - holdsCount * minHoldMs) / scrollFrames);
    if (tightStep >= minStepMs) return { holdMs: minHoldMs, stepMs: Math.min(baseStepMs, tightStep) };
    return null;
  }

  function assemble(titleText, subtitleText, tOver, aOver, trimmed) {
    const holdsCount = (tOver ? 1 : 0) + (aOver ? 1 : 0);
    const tPeriod = tOver ? textWidth(titleText) + gapPx : 0;
    const aPeriod = aOver ? textWidth(subtitleText) + gapPx : 0;
    const scrollFrames = (tOver ? tPeriod - 1 : 0) + (aOver ? aPeriod - 1 : 0);
    const paced = pace(holdsCount, scrollFrames);
    if (!paced || scrollFrames < 1 || holdsCount + scrollFrames > maxFrames) return null;
    const totalMs = holdsCount * paced.holdMs + scrollFrames * paced.stepMs;
    if (totalMs > slotMs) return null;
    const frames = [];
    // The wrapped copy sits at VIEW_X + period, outside the viewport while offset is 0.
    if (tOver) frames.push(...phaseFrames('title', tPeriod, paced.holdMs, paced.stepMs));
    if (aOver) frames.push(...phaseFrames('artist', aPeriod, paced.holdMs, paced.stepMs));
    return {
      animated: true,
      title: titleText,
      subtitle: subtitleText,
      frames,
      totalMs,
      stepMs: paced.stepMs,
      holdMs: paced.holdMs,
      trimmed,
    };
  }

  function planLines(titleText, subtitleText, tOver, aOver, trimmed) {
    const holdsCount = (tOver ? 1 : 0) + (aOver ? 1 : 0);
    if (holdsCount === 0) return null;
    const room = scrollRoom(holdsCount);
    if (tOver && aOver && room < minOverflowScroll * 2) return null;

    let titleOut = titleText;
    let subtitleOut = subtitleText;
    let titleScrolls = tOver;
    let artistScrolls = aOver;
    const tPeriod = tOver ? textWidth(titleText) + gapPx : 0;
    const aPeriod = aOver ? textWidth(subtitleText) + gapPx : 0;
    const scrollFrames = (tOver ? tPeriod - 1 : 0) + (aOver ? aPeriod - 1 : 0);
    if (scrollFrames > room) {
      if (room < 1) return null;
      if (tOver && aOver) {
        const maxPeriodSum = room + 2;
        const shortPeriod = Math.min(tPeriod, aPeriod);
        const shortBudget = Math.min(shortPeriod, Math.floor(maxPeriodSum / 2));
        const longBudget = maxPeriodSum - shortBudget;
        const titleIsShort = tPeriod <= aPeriod;
        const tBudget = titleIsShort ? shortBudget : longBudget;
        const aBudget = titleIsShort ? longBudget : shortBudget;
        const fitPair = (tb, ab) => [
          tPeriod > tb ? fitText(titleText, Math.max(VIEW_W, tb - gapPx)) : titleText,
          aPeriod > ab ? fitText(subtitleText, Math.max(VIEW_W, ab - gapPx)) : subtitleText,
        ];
        [titleOut, subtitleOut] = fitPair(tBudget, aBudget);
        // A space at the 16-char boundary trims a line back into the static width; shift one glyph if room allows.
        const paddedOverflow = 67 + gapPx;
        const minOverflow = 63 + gapPx;
        if (!overflowing(titleOut) && tBudget < paddedOverflow && maxPeriodSum - paddedOverflow >= minOverflow) {
          [titleOut, subtitleOut] = fitPair(paddedOverflow, maxPeriodSum - paddedOverflow);
        } else if (!overflowing(subtitleOut) && aBudget < paddedOverflow && maxPeriodSum - paddedOverflow >= minOverflow) {
          [titleOut, subtitleOut] = fitPair(maxPeriodSum - paddedOverflow, paddedOverflow);
        }
      } else {
        const limit = Math.max(VIEW_W, room + 1 - gapPx);
        if (tOver) titleOut = fitText(titleText, limit);
        if (aOver) subtitleOut = fitText(subtitleText, limit);
      }
      titleScrolls = overflowing(titleOut);
      artistScrolls = overflowing(subtitleOut);
      if (tOver && aOver && (!titleScrolls || !artistScrolls)) return null;
      if (!titleScrolls && !artistScrolls) return null;
      const nextHolds = (titleScrolls ? 1 : 0) + (artistScrolls ? 1 : 0);
      const nextScroll = (titleScrolls ? textWidth(titleOut) + gapPx - 1 : 0)
        + (artistScrolls ? textWidth(subtitleOut) + gapPx - 1 : 0);
      if (nextScroll > scrollRoom(nextHolds)) return null;
      trimmed = true;
    }
    return assemble(titleOut, subtitleOut, titleScrolls, artistScrolls, trimmed);
  }

  const paired = planLines(fullTitle, fullSubtitle, titleOverflows, subtitleOverflows, false);
  if (paired) return paired;
  // A shared slot that cannot keep both lines scrolling is given to the title,
  // or to the artist if trimming the title leaves it static.
  if (titleOverflows && subtitleOverflows) {
    const titleOnly = planLines(fullTitle, fitText(fullSubtitle, VIEW_W), true, false, true);
    if (titleOnly) return titleOnly;
    const artistOnly = planLines(fitText(fullTitle, VIEW_W), fullSubtitle, false, true, true);
    if (artistOnly) return artistOnly;
  }
  return still(true);
}

function encodeMarquee(sharp, base, plan, edgeFade) {
  const frameCount = plan.frames.length;
  if (!Number.isInteger(frameCount) || frameCount < 2 || frameCount > MAX_MARQUEE_FRAMES) {
    throw new RangeError(`marquee frame count must be an integer from 2 to ${MAX_MARQUEE_FRAMES}`);
  }
  const delays = plan.frames.map(frame => frame.delay);
  if (delays.some(delay => !Number.isInteger(delay) || delay < MIN_WEBP_DELAY_MS || delay > MAX_WEBP_DELAY_MS)) {
    throw new RangeError(`marquee frame delay must be an integer from ${MIN_WEBP_DELAY_MS} to ${MAX_WEBP_DELAY_MS}`);
  }
  const frameBytes = width * height * 3;
  // Each phase scrolls just one line. Draw its stationary companion once.
  const titlePhase = Buffer.from(base);
  paintClippedText(titlePhase, plan.subtitle, 0, 0, 9, ARTIST_COLOR, edgeFade);
  const artistPhase = Buffer.from(base);
  paintClippedText(artistPhase, plan.title, 0, 0, 2, TITLE_COLOR, edgeFade);
  const stacked = Buffer.allocUnsafe(frameBytes * frameCount);
  for (let i = 0; i < frameCount; i++) {
    const slice = stacked.subarray(i * frameBytes, (i + 1) * frameBytes);
    const frame = plan.frames[i];
    if (frame.tWrap) {
      titlePhase.copy(slice);
      paintClippedText(slice, plan.title, frame.tOff, frame.tWrap, 2, TITLE_COLOR, edgeFade);
    } else {
      artistPhase.copy(slice);
      paintClippedText(slice, plan.subtitle, frame.aOff, frame.aWrap, 9, ARTIST_COLOR, edgeFade);
    }
  }
  return sharp(stacked, {
    raw: { width, height: height * frameCount, channels: 3, pageHeight: height },
  })
    .webp({ lossless: true, effort: 0, delay: delays, loop: 0 })
    .toBuffer();
}

export function prepareFrame(state, options = {}) {
  const pixels = Buffer.allocUnsafe(width * height * 3);
  pixels.fill(BG);
  let marquee = null;

  function rect(x, y, w, h, color) {
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(width, x + w);
    const y1 = Math.min(height, y + h);
    for (let row = y0; row < y1; row++) {
      for (let col = x0; col < x1; col++) {
        const offset = (row * width + col) * 3;
        pixels[offset] = color[0];
        pixels[offset + 1] = color[1];
        pixels[offset + 2] = color[2];
      }
    }
  }

  function text(value, x, y, color, sx = 1, sy = 1) {
    const clean = normalizeText(value);
    let cursor = x;
    for (const ch of clean) {
      const rows = glyphs[ch] ?? glyphs['?'];
      for (let row = 0; row < 5; row++) {
        for (let col = 0; col < 3; col++) {
          if (Number(rows[row]) & (4 >> col)) {
            rect(cursor + col * sx, y + row * sy, sx, sy, color);
          }
        }
      }
      cursor += 4 * sx;
    }
  }

  const white = [228, 236, 244];
  const artistColor = ARTIST_COLOR;
  const dim = [148, 170, 190];
  const muted = [255, 158, 74];
  const divider = [34, 46, 60];
  const codecStyle = CODEC_COLORS[state.family] || CODEC_COLORS.other;
  const accent = codecStyle.fg;

  const isAppleTv = normalizeText(state.input) === 'APPLE TV';
  const videoTag = VIDEO_STYLES[state.video] ? state.video : (isAppleTv ? '?' : null);
  const hasNowPlaying = Boolean(state.nowPlaying?.track);

  if (hasNowPlaying || isAppleTv) {
    const media = state.nowPlaying;
    if (hasNowPlaying) {
      const title = normalizeText(media.track) || normalizeText(media.appName) || (isAppleTv ? 'MEDIA' : '');
      const subtitle = media.artist || media.album;
      const plan = buildMarqueePlan(title, subtitle, options);
      if (plan.animated) {
        marquee = plan;
      } else {
        text(plan.title, 2, 2, TITLE_COLOR);
        text(plan.subtitle, 2, 9, artistColor);
      }
    } else {
      text(state.mediaUnavailable ? 'UNAVAILABLE' : 'NO MEDIA', 2, 2, dim);
    }

    let infoX = 2;
    if (videoTag) {
      const vs = VIDEO_STYLES[videoTag];
      const pillW = textWidth(videoTag) + 5;
      rect(infoX, 15, pillW, 7, vs.bg);
      rect(infoX, 15, 1, 7, vs.fg);
      text(videoTag, infoX + 3, 16, vs.fg);
      infoX += pillW + 3;
    }
    const rate = compactRate(state.sampleRate);
    const depth = compactBitDepth(state.bitDepth);
    if (isAppleTv && state.codec === 'ALAC' && /^\d+$/.test(depth) && /^\d+(?:\.\d+)?K$/.test(rate)) {
      text('ALAC', infoX, 16, accent);
      const rateX = infoX + textWidth('ALAC') + 3;
      const pair = depth + '/' + rate.slice(0, -1);
      const label = textWidth(pair) <= 62 - rateX ? pair : pair.split('.')[0];
      text(label, rateX, 16, accent);
    } else {
      const audioInfo = formatMusicFooter(state, 62 - infoX);
      if (audioInfo) text(audioInfo, infoX, 16, accent);
    }
  } else {
    // Cinema / A/V mode: Row 1 = 50% Video (left) + 50% Audio (right), Row 2 = Sample Rate
    const pillY = 3;
    const pillH = 9;
    const pillTextY = 5;
    let audioX = 2;

    if (videoTag) {
      const vs = VIDEO_STYLES[videoTag];
      const halfW = 29;
      rect(2, pillY, halfW, pillH, vs.bg);
      rect(2, pillY, 2, pillH, vs.fg);
      const videoTextX = 4 + Math.round((halfW - 2 - textWidth(videoTag)) / 2);
      text(videoTag, videoTextX, pillTextY, vs.fg);
      audioX = 2 + halfW + 2;
    }

    const rawCodec = state.codec === null
      ? ''
      : (videoTag ? compactCodec(state.codec || 'NO SIGNAL') : (state.codec || 'NO SIGNAL'));
    if (rawCodec) {
      const audioW = 62 - audioX;
      rect(audioX, pillY, audioW, pillH, codecStyle.bg);
      rect(audioX, pillY, 2, pillH, accent);

      const badge = fitText(rawCodec, Math.max(8, audioW - 4));
      const badgeX = audioX + 2 + Math.round((audioW - 2 - textWidth(badge)) / 2);
      text(badge, badgeX, pillTextY, accent);
    }

    const rateLabel = formatRateLine(state);
    if (rateLabel) {
      text(fitText(rateLabel, 60), 2, 15, dim);
    }
  }

  // Bottom bar: divider (y = 23) + right-aligned Input (y = 25..29), MUTE on left when muted
  rect(2, 23, 60, 1, divider);
  if (state.mute) {
    const muteWidth = textWidth('MUTE');
    const input = fitText(state.input || 'AVR', Math.max(8, 60 - muteWidth - 3));
    text('MUTE', 2, 25, muted);
    text(input, 62 - textWidth(input), 25, white);
  } else {
    const input = fitText(state.input || 'AVR', 60);
    text(input, 62 - textWidth(input), 25, white);
  }

  const edgeFade = options.edgeFade !== false;
  return {
    // Publishing always uses the default marquee timing. For those options the
    // two planned lines and the stationary pixels fully describe the animation.
    key: { pixels, title: marquee?.title, subtitle: marquee?.subtitle },
    async encode() {
      const { default: sharp } = await import('sharp');
      if (marquee) return encodeMarquee(sharp, pixels, marquee, edgeFade);
      return sharp(pixels, { raw: { width, height, channels: 3 } })
        .webp({ lossless: true, effort: 1 })
        .toBuffer();
    },
  };
}

export async function renderFrame(state, options = {}) {
  return prepareFrame(state, options).encode();
}
