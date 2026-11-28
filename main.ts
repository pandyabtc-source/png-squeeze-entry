// png-squeeze: a lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// For each screenshot it picks, per image, the smallest result among several
// colour layouts (palette / grey / grey+alpha / RGB / RGBA / tRNS-keyed),
// several per-row filter plans (fixed filters, minimum-sum, fewest-pairs,
// minimum-entropy, and an entropy-refined plan), and two deflate engines
// (Node's zlib and a built-in optimal-parse deflate with iterated cost
// models and block splitting). Everything is a fixed function of the input
// bytes: no clock, no environment, no randomness.
//
// Node built-in modules only.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------------------
// Checksums
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG decoding (input: colour type 6, bit depth 8, non-interlaced)
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 8; // signature
  let width = 0, height = 0, colourType = -1;
  const idat = [];
  let idatLen = 0;
  while (pos < buf.length) {
    const len = dv.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = dv.getUint32(dataStart);
      height = dv.getUint32(dataStart + 4);
      colourType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataStart + len));
      idatLen += len;
    } else if (type === 'IEND') break;
    pos = dataStart + len + 4;
  }
  if (colourType !== 6) throw new Error(`unsupported input colour type ${colourType}`);
  const raw = inflateSync(Buffer.concat(idat, idatLen));
  const bpp = 4, rowBytes = width * bpp;
  const rgba = new Uint8Array(rowBytes * height);
  let prev = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const s = y * (rowBytes + 1), f = raw[s];
    const row = rgba.subarray(y * rowBytes, (y + 1) * rowBytes);
    const src = raw.subarray(s + 1, s + 1 + rowBytes);
    if (f === 0) row.set(src);
    else if (f === 1) for (let i = 0; i < rowBytes; i++) row[i] = (src[i] + (i >= bpp ? row[i - bpp] : 0)) & 255;
    else if (f === 2) for (let i = 0; i < rowBytes; i++) row[i] = (src[i] + prev[i]) & 255;
    else if (f === 3) for (let i = 0; i < rowBytes; i++) row[i] = (src[i] + (((i >= bpp ? row[i - bpp] : 0) + prev[i]) >> 1)) & 255;
    else if (f === 4) for (let i = 0; i < rowBytes; i++) row[i] = (src[i] + paeth(i >= bpp ? row[i - bpp] : 0, prev[i], i >= bpp ? prev[i - bpp] : 0)) & 255;
    else throw new Error(`bad filter ${f}`);
    prev = row;
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // The single fully transparent value (RGB or grey level) used by no opaque
  // pixel, when every non-opaque pixel has alpha 0 and that exact value.
  let tkey = null;
  if (!opaque) {
    let key = -1, ok = true;
    for (let d = 0; d < rgba.length && ok; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) { ok = false; break; }
      const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (key === -1) key = v;
      else if (key !== v) ok = false;
    }
    if (ok && key !== -1) {
      let clash = false;
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] !== 255) continue;
        const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (v === key) { clash = true; break; }
      }
      if (!clash) tkey = key;
    }
  }
  return { opaque, grey, colours: many ? null : counts, tkey };
}

// ---------------------------------------------------------------------------
// Colour layouts: raw scanlines (no filter bytes) in a narrower form.
// A layout is { colourType, bpp, rowBytes, rows, plte, trns, overhead }.
// ---------------------------------------------------------------------------

function layoutFromChannels(rgba, width, height, pick) {
  // pick: array of channel offsets into the RGBA quad, or 'greyKey' handled by caller.
  const bpp = pick.length;
  const rows = new Uint8Array(width * bpp * height);
  for (let d = 0, o = 0; d < rgba.length; d += 4) {
    for (let c = 0; c < bpp; c++) rows[o++] = rgba[d + pick[c]];
  }
  return rows;
}

function paletteLayouts(rgba, width, height, counts) {
  const colours = [...counts.entries()].map(([word, count]) => ({
    r: (word >>> 24) & 255, g: (word >>> 16) & 255, b: (word >>> 8) & 255, a: word & 255, count,
  }));
  const npix = width * height;
  const indexOf = new Map();
  const layouts = [];
  const build = (order, name) => {
    indexOf.clear();
    order.forEach((c, i) => indexOf.set((c.r << 24) | (c.g << 16) | (c.b << 8) | c.a, i));
    const rows = new Uint8Array(npix);
    for (let d = 0, o = 0; d < rgba.length; d += 4, o++) {
      rows[o] = indexOf.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
    }
    const plte = new Uint8Array(order.length * 3);
    order.forEach((c, i) => { plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b; });
    let lastAlpha = -1;
    order.forEach((c, i) => { if (c.a !== 255) lastAlpha = i; });
    const trns = lastAlpha >= 0 ? Uint8Array.from(order.slice(0, lastAlpha + 1), (c) => c.a) : null;
    layouts.push({ colourType: 3, bpp: 1, rowBytes: width, rows, plte, trns, name });
    return rows;
  };
  // Order A: transparent entries first (short tRNS), then by count descending.
  const byTransCount = [...colours].sort((x, y) =>
    (x.a !== 255 ? 0 : 1) - (y.a !== 255 ? 0 : 1) || y.count - x.count);
  build(byTransCount, 'pal-tc');
  // Order B: by count descending.
  const byCount = [...colours].sort((x, y) => y.count - x.count);
  if (byCount.some((c, i) => c !== byTransCount[i])) build(byCount, 'pal-cnt');
  // Order C: follower-greedy — start from the most frequent colour, then keep
  // appending the unused colour that most often follows the current one in
  // scan order (ties: higher count), so horizontally adjacent indices are
  // close and Sub/Paeth residuals stay small. Works in byCount index space.
  {
    const rowsB = build(byCount, 'pal-tmp');
    layouts.pop();
    const nc = colours.length;
    const cnt = byCount.map((c) => c.count);
    const trans = new Float64Array(nc * nc);
    let prev = rowsB[0];
    for (let o = 1; o < npix; o++) {
      const cur = rowsB[o];
      trans[prev * nc + cur] += 1;
      prev = cur;
    }
    const used = new Uint8Array(nc);
    const orderIdx = [];
    let cur = 0; // byCount[0] is the most frequent colour
    for (let k = 0; k < nc; k++) {
      orderIdx.push(cur);
      used[cur] = 1;
      let best = -1, bestScore = -1;
      for (let j = 0; j < nc; j++) {
        if (used[j]) continue;
        const s = trans[cur * nc + j] * 4096 + cnt[j];
        if (s > bestScore) { bestScore = s; best = j; }
      }
      cur = best;
      if (cur < 0) break;
    }
    build(orderIdx.map((i) => byCount[i]), 'pal-fol');
  }
  return layouts;
}

function buildLayouts(rgba, width, height, an) {
  const layouts = [];
  if (an.colours) {
    for (const l of paletteLayouts(rgba, width, height, an.colours)) layouts.push(l);
    if (!an.grey) return layouts; // a palette holds the image in a byte a pixel; wider forms are not tried
    // A grey image with <= 256 colours also gets its natural grey layouts
    // below: grey values are naturally ordered, which often filters far
    // better than any palette ordering of the same bytes.
  }
  if (an.grey) {
    if (an.opaque) {
      layouts.push({ colourType: 0, bpp: 1, rowBytes: width, rows: layoutFromChannels(rgba, width, height, [0]), plte: null, trns: null, name: 'grey' });
    } else if (an.tkey !== null) {
      const trns = new Uint8Array(2);
      trns[0] = (an.tkey >> 8) & 255; trns[1] = an.tkey & 255;
      layouts.push({ colourType: 0, bpp: 1, rowBytes: width, rows: layoutFromChannels(rgba, width, height, [0]), plte: null, trns, name: 'grey-trns' });
    } else {
      layouts.push({ colourType: 4, bpp: 2, rowBytes: width * 2, rows: layoutFromChannels(rgba, width, height, [0, 3]), plte: null, trns: null, name: 'greya' });
    }
    return layouts;
  }
  if (an.opaque) {
    layouts.push({ colourType: 2, bpp: 3, rowBytes: width * 3, rows: layoutFromChannels(rgba, width, height, [0, 1, 2]), plte: null, trns: null, name: 'rgb' });
  } else if (an.tkey !== null) {
    // tRNS for colour type 2: the transparent R, G, B as 16-bit big-endian values.
    const trns = Uint8Array.of(0, (an.tkey >> 16) & 255, 0, (an.tkey >> 8) & 255, 0, an.tkey & 255);
    layouts.push({ colourType: 2, bpp: 3, rowBytes: width * 3, rows: layoutFromChannels(rgba, width, height, [0, 1, 2]), plte: null, trns, name: 'rgb-trns' });
  }
  layouts.push({ colourType: 6, bpp: 4, rowBytes: width * 4, rows: rgba, plte: null, trns: null, name: 'rgba' });
  return layouts;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

function filterRowBytes(rows, y, rowBytes, bpp, f, prev, out) {
  const s = y * rowBytes;
  if (f === 0) {
    out.set(rows.subarray(s, s + rowBytes));
  } else if (f === 1) {
    for (let i = 0; i < rowBytes; i++) out[i] = (rows[s + i] - (i >= bpp ? rows[s + i - bpp] : 0)) & 255;
  } else if (f === 2) {
    if (!prev) out.set(rows.subarray(s, s + rowBytes));
    else for (let i = 0; i < rowBytes; i++) out[i] = (rows[s + i] - prev[i]) & 255;
  } else if (f === 3) {
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? rows[s + i - bpp] : 0, b = prev ? prev[i] : 0;
      out[i] = (rows[s + i] - ((a + b) >> 1)) & 255;
    }
  } else {
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? rows[s + i - bpp] : 0, b = prev ? prev[i] : 0, c = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (rows[s + i] - paeth(a, b, c)) & 255;
    }
  }
}

const pairBits = new Uint32Array(2048);
function rowMetric(buf, mode) {
  if (mode === 0) { // minimum sum of absolute signed bytes
    let s = 0;
    for (let i = 0; i < buf.length; i++) { const v = buf[i]; s += v < 128 ? v : 256 - v; }
    return s;
  }
  if (mode === 1) { // entropy of the row's own byte histogram
    const hist = new Int32Array(256);
    for (let i = 0; i < buf.length; i++) hist[buf[i]]++;
    let s = 0;
    for (let v = 0; v < 256; v++) { const c = hist[v]; if (c) s -= c * Math.log2(c); }
    return s;
  }
  // fewest distinct adjacent byte pairs
  pairBits.fill(0);
  let prev = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    if (i) { const p = (prev << 8) | v; pairBits[p >> 5] |= 1 << (p & 31); }
    prev = v;
  }
  let s = 0;
  for (let i = 0; i < 2048; i++) { let w = pairBits[i]; while (w) { w &= w - 1; s++; } }
  return s;
}

// strategy: 'paeth' | 'sub' | 'up' | 'msad' | 'entropy' | 'pairs'
// rowStep > 1 builds a strided sample stream (rows 0, rowStep, 2*rowStep, ...)
// used only to rank strategies cheaply; filters always see the true previous
// row, so the sample's bytes are representative.
function filteredStream(layout, height, strategy, rowStep = 1) {
  const { rows, rowBytes, bpp } = layout;
  const outRows = Math.ceil(height / rowStep);
  const out = new Uint8Array(outRows * (rowBytes + 1));
  const scratch = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(rowBytes));
  const fixed = strategy === 'paeth' ? 4 : strategy === 'sub' ? 1 : strategy === 'up' ? 2 : strategy === 'avg' ? 3 : strategy === 'none' ? 0 : -1;
  const mode = strategy === 'msad' ? 0 : strategy === 'entropy' ? 1 : 2;
  let o = 0;
  for (let y = 0; y < height; y += rowStep) {
    const prev = y ? rows.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    if (fixed >= 0) {
      out[o] = fixed;
      filterRowBytes(rows, y, rowBytes, bpp, fixed, prev, out.subarray(o + 1, o + 1 + rowBytes));
    } else {
      let bestF = 0, bestM = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRowBytes(rows, y, rowBytes, bpp, f, prev, scratch[f]);
        const m = rowMetric(scratch[f], mode);
        if (m < bestM) { bestM = m; bestF = f; }
      }
      out[o] = bestF;
      out.set(scratch[bestF], o + 1);
    }
    o += rowBytes + 1;
  }
  return out;
}

// Entropy-refined plan: per-row filter chosen by cost under the byte
// frequencies of a base stream (a global model), which tracks what deflate
// will actually charge for literals far better than a per-row histogram.
function refinedStream(layout, height, base) {
  const { rows, rowBytes, bpp } = layout;
  const freq = new Float64Array(256).fill(0.25);
  for (let i = 0; i < base.length; i++) freq[base[i]] += 1;
  const cost = new Float64Array(256);
  for (let v = 0; v < 256; v++) cost[v] = -Math.log2(freq[v] / (base.length + 64));
  const out = new Uint8Array(height * (rowBytes + 1));
  const scratch = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(rowBytes));
  for (let y = 0; y < height; y++) {
    const prev = y ? rows.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    const o = y * (rowBytes + 1);
    let bestF = 0, bestM = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRowBytes(rows, y, rowBytes, bpp, f, prev, scratch[f]);
      let m = 0;
      const buf = scratch[f];
      for (let i = 0; i < rowBytes; i++) m += cost[buf[i]];
      if (m < bestM) { bestM = m; bestF = f; }
    }
    out[o] = bestF;
    out.set(scratch[bestF], o + 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG assembly
// ---------------------------------------------------------------------------

function chunk(type, data) {
  const out = new Uint8Array(data.length + 12);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngBytes(layout, width, height, zlibStream) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = layout.colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (layout.plte) parts.push(chunk('PLTE', layout.plte));
  if (layout.trns) parts.push(chunk('tRNS', layout.trns));
  parts.push(chunk('IDAT', zlibStream));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function layoutOverhead(layout) {
  return 8 + 25 + 12 + 12 + (layout.plte ? layout.plte.length + 12 : 0) + (layout.trns ? layout.trns.length + 12 : 0);
}

// ---------------------------------------------------------------------------
// Per-image driver (zlib engines; the custom deflate engine plugs in below)
// ---------------------------------------------------------------------------

function zlibBest(stream) {
  let best = deflateSync(stream, { level: 9 });
  if (stream.length <= 1_600_000) {
    const alt = deflateSync(stream, { level: 9, strategy: constants.Z_FILTERED });
    if (alt.length < best.length) best = alt;
    const rle = deflateSync(stream, { level: 9, strategy: constants.Z_RLE });
    if (rle.length < best.length) best = rle;
  }
  return best;
}

function compressImage(image) {
  const { width, height, rgba } = image;
  const an = analyse(rgba);
  const layouts = buildLayouts(rgba, width, height, an);
  const strategies = ['paeth', 'sub', 'up', 'avg', 'none', 'msad', 'entropy', 'pairs'];
  let best = null; // { layout, stream, screenSize }
  for (const layout of layouts) {
    for (const st of strategies) {
      if (st === 'pairs' && layout.rowBytes * height > 1_500_000) continue; // costly metric; rarely wins on big streams
      const stream = filteredStream(layout, height, st);
      const z = deflateSync(stream, { level: 6 });
      const total = z.length + layoutOverhead(layout);
      if (!best || total < best.screenSize) best = { layout, stream, screenSize: total };
    }
  }
  // Refine the winning layout's filter plan under a global entropy model.
  const refined = refinedStream(best.layout, height, best.stream);
  {
    const z = deflateSync(refined, { level: 6 });
    const total = z.length + layoutOverhead(best.layout);
    if (total < best.screenSize) best = { layout: best.layout, stream: refined, screenSize: total };
  }
  let payload = zlibBest(best.stream);
  const custom = customDeflate(best.stream, best.layout.rowBytes + 1, best.layout.bpp);
  if (custom.length < payload.length) payload = custom;
  return pngBytes(best.layout, width, height, payload);
}

// (The main loop lives at the end of this file, after every definition.)

// ---------------------------------------------------------------------------
// Custom deflate engine: hash-chain match finding, an optimal-parse dynamic
// program over the candidates with an iterated Huffman cost model, and block
// splitting with per-block dynamic or fixed Huffman tables. Emits a complete
// zlib stream. All budgets are fixed functions of the input size.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_SYM = new Int32Array(259);
const LEN_BP = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
for (let s = 0; s < 29; s++) {
  const cnt = 1 << LEN_EXTRA[s];
  for (let k = 0; k < cnt; k++) { const l = LEN_BASE[s] + k; if (l <= 258) LEN_SYM[l] = s; }
}
LEN_SYM[258] = 28;
const DIST_SYM = new Int32Array(32769);
for (let s = 0; s < 30; s++) {
  const cnt = 1 << DIST_EXTRA[s];
  for (let k = 0; k < cnt; k++) { const d = DIST_BASE[s] + k; if (d <= 32768) DIST_SYM[d] = s; }
}
// Lengths worth trying for a match whose longest form is L: L itself, the
// largest length-code breakpoints below it, and a ladder of short lengths.
const TRY_LEN = (() => {
  const out = [];
  for (let L = 0; L <= 258; L++) {
    const set = new Set();
    if (L >= 3) {
      set.add(L);
      let added = 0;
      for (let i = LEN_BP.length - 1; i >= 0 && added < 4; i--) {
        if (LEN_BP[i] < L) { set.add(LEN_BP[i]); added++; }
      }
      for (const s of [3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 24, 32, 48, 64]) if (s < L) set.add(s);
    }
    out.push([...set].sort((a, b) => a - b));
  }
  return out;
})();

// Length-limited Huffman code lengths by package-merge (freq: array of
// counts; returns Uint8Array of code lengths, 0 for unused symbols).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const leaves = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) leaves.push(s);
  if (leaves.length === 0) return lengths;
  if (leaves.length === 1) {
    lengths[leaves[0]] = 1;
    for (let s = 0; s < n; s++) if (s !== leaves[0]) { lengths[s] = 1; break; }
    return lengths;
  }
  leaves.sort((a, b) => freq[a] - freq[b] || a - b);
  // An item is { w, counts } where counts maps symbol -> multiplicity.
  const leafItem = (s) => { const c = new Int32Array(n); c[s] = 1; return { w: freq[s], counts: c }; };
  let list = leaves.map(leafItem);
  for (let level = maxLen - 1; level >= 1; level--) {
    const packages = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      const a = list[i], b = list[i + 1];
      const c = new Int32Array(n);
      for (let s = 0; s < n; s++) c[s] = a.counts[s] + b.counts[s];
      packages.push({ w: a.w + b.w, counts: c });
    }
    const merged = leaves.map(leafItem).concat(packages);
    merged.sort((x, y) => x.w - y.w);
    list = merged;
  }
  const need = 2 * leaves.length - 2;
  for (let i = 0; i < need && i < list.length; i++) {
    const counts = list[i].counts;
    for (let s = 0; s < n; s++) if (counts[s]) lengths[s] += counts[s];
  }
  return lengths;
}

function codesFromLengths(lengths) {
  const bl = new Int32Array(16);
  for (let s = 0; s < lengths.length; s++) if (lengths[s]) bl[lengths[s]]++;
  const next = new Int32Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  const rev = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (!l) continue;
    const c = next[l]++;
    let r = 0;
    for (let b = 0; b < l; b++) r = (r << 1) | ((c >> b) & 1);
    rev[s] = r;
  }
  return rev;
}

class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits) { this.buf[this.pos++] = this.acc & 255; this.acc = 0; this.nbits = 0; }
    return this.buf.subarray(0, this.pos);
  }
}

// RLE-encode a code-length sequence (values 0..15) into CL symbols with
// extra-bit values: returns array of [symbol, extraValue].
function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); out.push([18, take - 11]); r -= take; }
      if (r >= 3) { out.push([17, r - 3]); r = 0; }
      while (r > 0) { out.push([0, 0]); r--; }
    } else {
      out.push([v, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); out.push([16, take - 3]); r -= take; }
      while (r > 0) { out.push([v, 0]); r--; }
    }
    i += run;
  }
  return out;
}

// Dynamic-header plan for one block: trimmed HLIT/HDIST, RLE of the length
// sequence, CL lengths, and the header's exact bit cost (excluding the
// 3 block-header bits). If bw is given, also writes the header.
function dynamicHeader(litLengths, distLengths, bw) {
  let hlit = 286;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLengths[i]);
  const rle = rleLengths(seq);
  const clFreq = new Int32Array(19);
  for (const [sym] of rle) clFreq[sym]++;
  const clLengths = huffmanLengths(clFreq, 7);
  // A valid CL code needs at least two used symbols; pad if degenerate.
  let used = 0;
  for (let s = 0; s < 19; s++) if (clLengths[s]) used++;
  if (used < 2) {
    for (let s = 0; s < 19; s++) if (!clLengths[s]) { clLengths[s] = 1; break; }
  }
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + 3 * hclen;
  for (const [sym, extra] of rle) {
    bits += clLengths[sym] + (sym === 16 ? 2 : sym === 17 ? 3 : sym === 18 ? 7 : 0);
    void extra;
  }
  if (bw) {
    bw.bits(hlit - 257, 5);
    bw.bits(hdist - 1, 5);
    bw.bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) bw.bits(clLengths[CL_ORDER[i]], 3);
    const clRev = codesFromLengths(clLengths);
    for (const [sym, extra] of rle) {
      bw.bits(clRev[sym], clLengths[sym]);
      if (sym === 16) bw.bits(extra, 2);
      else if (sym === 17) bw.bits(extra, 3);
      else if (sym === 18) bw.bits(extra, 7);
    }
  }
  return bits;
}

const FIXED_LIT = (() => { const a = new Uint8Array(288); for (let i = 0; i < 288; i++) a[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8; return a; })();
const FIXED_DIST = new Uint8Array(30).fill(5);

// Exact bit cost of emitting tokens[from..to) under the given code lengths.
function tokenBits(tokens, from, to, litLengths, distLengths) {
  let bits = 0;
  for (let t = from; t < to; t++) {
    const tk = tokens[t];
    if (tk.len === 0) bits += litLengths[tk.lit];
    else {
      const ls = LEN_SYM[tk.len];
      bits += litLengths[257 + ls] + LEN_EXTRA[ls] + distLengths[DIST_SYM[tk.dist]] + DIST_EXTRA[DIST_SYM[tk.dist]];
    }
  }
  return bits + litLengths[256];
}

// Choose dynamic vs fixed for one block; returns { bits, litLengths, distLengths, dynamic }.
function planBlock(tokens, from, to) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(30);
  for (let t = from; t < to; t++) {
    const tk = tokens[t];
    if (tk.len === 0) litFreq[tk.lit]++;
    else { litFreq[257 + LEN_SYM[tk.len]]++; distFreq[DIST_SYM[tk.dist]]++; }
  }
  litFreq[256]++;
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  const dynBits = 3 + dynamicHeader(litLengths, distLengths, null) + tokenBits(tokens, from, to, litLengths, distLengths);
  const fixBits = 3 + tokenBits(tokens, from, to, FIXED_LIT, FIXED_DIST);
  if (dynBits <= fixBits) return { bits: dynBits, litLengths, distLengths, dynamic: true };
  return { bits: fixBits, litLengths: FIXED_LIT, distLengths: FIXED_DIST, dynamic: false };
}

function emitBlock(bw, tokens, from, to, plan, isFinal) {
  bw.bits(isFinal ? 1 : 0, 1);
  if (plan.dynamic) {
    bw.bits(2, 2);
    dynamicHeader(plan.litLengths, plan.distLengths, bw);
  } else {
    bw.bits(1, 2);
  }
  const litRev = codesFromLengths(plan.litLengths);
  const distRev = codesFromLengths(plan.distLengths);
  for (let t = from; t < to; t++) {
    const tk = tokens[t];
    if (tk.len === 0) {
      bw.bits(litRev[tk.lit], plan.litLengths[tk.lit]);
    } else {
      const ls = LEN_SYM[tk.len];
      bw.bits(litRev[257 + ls], plan.litLengths[257 + ls]);
      if (LEN_EXTRA[ls]) bw.bits(tk.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = DIST_SYM[tk.dist];
      bw.bits(distRev[ds], plan.distLengths[ds]);
      if (DIST_EXTRA[ds]) bw.bits(tk.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.bits(litRev[256], plan.litLengths[256]);
}

const CAND_K = 5;

function findCandidates(data, rowLen, bpp) {
  const n = data.length;
  const candCount = new Uint8Array(n);
  const candLen = new Uint16Array(n * CAND_K);
  const candDist = new Uint16Array(n * CAND_K);
  const head = new Int32Array(1 << 16).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chainCap = n > 2_500_000 ? 96 : 224;
  const locLen = new Int32Array(16);
  const locDist = new Int32Array(16);
  let inhLen = 0, inhDist = 0;

  function matchLen(i, j) {
    const maxL = Math.min(258, n - i);
    let l = 0;
    while (l + 4 <= maxL && dv.getUint32(j + l) === dv.getUint32(i + l)) l += 4;
    while (l < maxL && data[j + l] === data[i + l]) l++;
    return l;
  }

  for (let i = 0; i < n; i++) {
    if (i + 2 >= n) { inhLen = 0; continue; }
    let nc = 0;
    let bestLen = 0, bestDist = 0;
    const add = (l, d) => {
      if (l < 3) return;
      for (let k = 0; k < nc; k++) if (locDist[k] === d) { if (l > locLen[k]) locLen[k] = l; if (l > bestLen) { bestLen = l; bestDist = d; } return; }
      if (nc < 16) { locLen[nc] = l; locDist[nc] = d; nc++; }
      if (l > bestLen) { bestLen = l; bestDist = d; }
    };
    if (inhLen >= 3) add(inhLen, inhDist);
    // Cheap probes: run (dist 1), same-pixel-left (dist bpp), the byte above
    // and its neighbour in the filtered stream (dist rowLen, rowLen + 1).
    // Probes always refresh the inherited distance with a real measurement:
    // the inherited length decays blindly and understates long matches.
    const probes = [1, bpp, rowLen, rowLen + 1];
    for (let p = 0; p < probes.length; p++) {
      const d = probes[p];
      if (d >= 1 && d <= i && d <= 32768) {
        const l = matchLen(i, i - d);
        if (l >= 3) add(l, d);
        if (bestLen >= 258 && bestDist <= 2048) break;
      }
    }
    const h = ((data[i] * 251 + data[i + 1]) * 251 + data[i + 2]) & 65535;
    if (!(bestLen >= 258 && bestDist <= 2048)) {
      // The walk's budget shrinks as the best match in hand grows: a long
      // inherited or probed match leaves little for the chain to add.
      const cap = bestLen >= 258 ? 8 : inhLen >= 96 ? 24 : chainCap;
      let j = head[h];
      let steps = 0;
      while (j >= 0 && steps < cap && i - j <= 32768) {
        const l = matchLen(i, j);
        if (l >= 3) {
          add(l, i - j);
          if (l >= 258) break;
          if (steps >= 16 && bestLen >= 96) break;
          if (steps >= 40 && bestLen >= 24) break;
        }
        j = prev[j];
        steps++;
      }
    }
    prev[i] = head[h];
    head[h] = i;
    // Keep up to CAND_K non-dominated candidates (longest first), in place.
    if (nc > 0) {
      let kept = 0;
      for (let pick = 0; pick < nc && kept < CAND_K; pick++) {
        let bi = -1;
        for (let k = 0; k < nc; k++) {
          if (locLen[k] < 0) continue;
          if (bi < 0 || locLen[k] > locLen[bi] || (locLen[k] === locLen[bi] && locDist[k] < locDist[bi])) bi = k;
        }
        if (bi < 0) break;
        const l = locLen[bi], d = locDist[bi];
        locLen[bi] = -1;
        let dominated = false;
        for (let m = 0; m < kept; m++) {
          if (candLen[i * CAND_K + m] >= l && candDist[i * CAND_K + m] <= d) { dominated = true; break; }
        }
        if (dominated) continue;
        candLen[i * CAND_K + kept] = l;
        candDist[i * CAND_K + kept] = d;
        kept++;
      }
      candCount[i] = kept;
    }
    if (bestLen >= 4) { inhLen = bestLen - 1; inhDist = bestDist; } else inhLen = 0;
  }
  return { candCount, candLen, candDist };
}

function greedyTokens(data, cand) {
  const { candCount, candLen, candDist } = cand;
  const tokens = [];
  let i = 0;
  while (i < data.length) {
    const cnt = candCount[i];
    let bl = 0, bd = 0;
    for (let c = 0; c < cnt; c++) {
      const l = candLen[i * CAND_K + c], d = candDist[i * CAND_K + c];
      if (l > bl || (l === bl && d < bd)) { bl = l; bd = d; }
    }
    if (bl >= 3) { tokens.push({ len: bl, dist: bd }); i += bl; }
    else { tokens.push({ len: 0, lit: data[i] }); i++; }
  }
  return tokens;
}

function modelFromTokens(tokens, data) {
  const litFreq = new Int32Array(288);
  for (let i = 0; i < data.length; i++) litFreq[data[i]]++;
  litFreq[256] = 1;
  const distFreq = new Int32Array(30);
  for (const tk of tokens) {
    if (tk.len > 0) { litFreq[257 + LEN_SYM[tk.len]]++; distFreq[DIST_SYM[tk.dist]]++; }
  }
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  const litCost = new Float64Array(256);
  for (let s = 0; s < 256; s++) litCost[s] = litLengths[s] || 12;
  const lenCost = new Float64Array(29);
  for (let s = 0; s < 29; s++) lenCost[s] = litLengths[257 + s] || 12;
  const distCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLengths[s] || 8;
  return { litCost, lenCost, distCost };
}

function dpParse(data, cand, model) {
  const { candCount, candLen, candDist } = cand;
  const { litCost, lenCost, distCost } = model;
  const n = data.length;
  const costTo = new Float64Array(n + 1).fill(Infinity);
  const bp = new Int32Array(n + 1);
  const tokDist = new Int32Array(n + 1);
  const isMatch = new Uint8Array(n + 1);
  costTo[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = costTo[i];
    if (base === Infinity) continue;
    const cl = base + litCost[data[i]];
    if (cl < costTo[i + 1]) { costTo[i + 1] = cl; bp[i + 1] = i; isMatch[i + 1] = 0; }
    const cnt = candCount[i];
    for (let c = 0; c < cnt; c++) {
      const L = candLen[i * CAND_K + c];
      const d = candDist[i * CAND_K + c];
      const ds = DIST_SYM[d];
      const dc = distCost[ds] + DIST_EXTRA[ds];
      const tries = TRY_LEN[L];
      for (let t = 0; t < tries.length; t++) {
        const l = tries[t];
        const ls = LEN_SYM[l];
        const mc = base + lenCost[ls] + LEN_EXTRA[ls] + dc;
        if (mc < costTo[i + l]) { costTo[i + l] = mc; bp[i + l] = i; isMatch[i + l] = 1; tokDist[i + l] = d; }
      }
    }
  }
  const tokens = [];
  let p = n;
  while (p > 0) {
    const s = bp[p];
    if (isMatch[p]) tokens.push({ len: p - s, dist: tokDist[p] });
    else tokens.push({ len: 0, lit: data[s] });
    p = s;
  }
  tokens.reverse();
  return tokens;
}

function customDeflate(data, rowLen, bpp) {
  const cand = findCandidates(data, rowLen, bpp);
  let tokens = greedyTokens(data, cand);
  let model = modelFromTokens(tokens, data);
  tokens = dpParse(data, cand, model);
  const rounds = 1;
  for (let r = 0; r < rounds; r++) {
    model = modelFromTokens(tokens, data);
    tokens = dpParse(data, cand, model);
  }
  // Token start positions, for split snapping.
  const starts = new Int32Array(tokens.length + 1);
  for (let t = 0; t < tokens.length; t++) starts[t + 1] = starts[t] + (tokens[t].len || 1);
  const snap = (bytePos) => {
    let lo = 0, hi = tokens.length;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= bytePos) lo = mid; else hi = mid - 1; }
    return lo;
  };
  const n = data.length;
  const splitSets = [[], [0.5], [1 / 3, 2 / 3], [0.25, 0.5, 0.75]];
  let bestPlan = null;
  for (const fracs of splitSets) {
    const cuts = fracs.map((f) => snap(Math.round((Math.round(f * n / rowLen)) * rowLen))).filter((v, i, a) => v > 0 && v < tokens.length && a.indexOf(v) === i);
    const bounds = [0, ...cuts, tokens.length];
    let bits = 0;
    const plans = [];
    for (let b = 0; b + 1 < bounds.length; b++) {
      const plan = planBlock(tokens, bounds[b], bounds[b + 1]);
      plans.push(plan);
      bits += plan.bits;
    }
    if (!bestPlan || bits < bestPlan.bits) bestPlan = { bits, bounds, plans };
  }
  // Recursive splitting: halve a block (at a row boundary) whenever the two
  // halves' own Huffman models beat the whole block's by a clear margin.
  const planRec = (from, to, depth) => {
    const whole = planBlock(tokens, from, to);
    if (depth >= 3 || to - from < 400) return { bits: whole.bits, bounds: [from, to], plans: [whole] };
    const midByte = Math.round(((starts[from] + starts[to]) / 2 / rowLen)) * rowLen;
    const mid = snap(midByte);
    if (mid <= from || mid >= to) return { bits: whole.bits, bounds: [from, to], plans: [whole] };
    const left = planRec(from, mid, depth + 1);
    const right = planRec(mid, to, depth + 1);
    if (left.bits + right.bits < whole.bits - 16) {
      return { bits: left.bits + right.bits, bounds: [...left.bounds, ...right.bounds.slice(1)], plans: [...left.plans, ...right.plans] };
    }
    return { bits: whole.bits, bounds: [from, to], plans: [whole] };
  };
  const rec = planRec(0, tokens.length, 0);
  if (rec.bits < bestPlan.bits) bestPlan = rec;
  const bw = new BitWriter(n + (n >> 3) + 1024);
  for (let b = 0; b + 1 < bestPlan.bounds.length; b++) {
    emitBlock(bw, tokens, bestPlan.bounds[b], bestPlan.bounds[b + 1], bestPlan.plans[b], b + 2 === bestPlan.bounds.length);
  }
  const body = bw.finish();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(body, 2);
  const ad = adler32(data);
  out[body.length + 2] = (ad >>> 24) & 255;
  out[body.length + 3] = (ad >>> 16) & 255;
  out[body.length + 4] = (ad >>> 8) & 255;
  out[body.length + 5] = ad & 255;
  return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), compressImage(image));
}
