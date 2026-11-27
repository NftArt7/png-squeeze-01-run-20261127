// png-squeeze-01: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Approach (all original code, Node 22 built-ins only):
//   1. Decode the stored input PNG to RGBA.
//   2. Reduce the colour form: palette (<=256 colours, count/luminance order),
//      grey / grey+alpha / RGB, or RGB/RGBA with a tRNS key for a single
//      fully-transparent value. The form is chosen by real compression size.
//   3. Choose per-row PNG filters: fixed filters, minimum-sum and
//      fewest-distinct-pairs heuristics, plus brute force (each row's five
//      filters weighed by a small deflate run) for grey forms.
//   4. Compress the filtered bytes with the best of (a) zlib level 9
//      (several memLevel/strategy variants) and (b) a from-scratch
//      optimal-parsing DEFLATE encoder: lazy hash-chain LZ77 for Huffman
//      costs, then a dynamic-programming optimal parse over frontier
//      matches (including row-repeat candidates at multiples of the row
//      stride, which sit deep in the hash chain), iterated once with costs
//      recomputed from the DP's own tokens, and per-chunk dynamic Huffman
//      blocks (length-limited via package-merge). The DP stream is verified
//      by inflating it back before it is used; on any mismatch the zlib
//      stream is used instead.
//   5. Write a minimal PNG: IHDR, PLTE/tRNS only when needed, one IDAT, IEND.
// Deterministic: fixed work per image, no clock, no randomness, no network.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32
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
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(b) {
  let a = 1, c = 0;
  for (let i = 0; i < b.length;) {
    const end = Math.min(b.length, i + 5552);
    for (; i < end; i++) { a += b[i]; c += a; }
    a %= 65521; c %= 65521;
  }
  return ((c << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
// Decode any bit-depth-8 non-interlaced PNG of colour type 0,2,3,4,6 to RGBA.
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      header = { width: view.getUint32(at + 8), height: view.getUint32(at + 12), depth: data[8], colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (!header || header.depth !== 8 || !(header.colourType in CHANNELS)) throw new Error('unsupported PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad IDAT length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e]; rgba[d + 1] = palette[e + 1]; rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- image analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
// The one fully-transparent value the image may key by tRNS (all non-opaque
// pixels are exactly that value at alpha 0, and no opaque pixel uses it).
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
// All lossless colour forms for the image, in screening order.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------- PNG filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
// Filter the samples by `choice`: a fixed type 0-4, 'minsum' (least signed sum),
// 'pairs' (fewest distinct byte pairs), or 'brute' (each row's five filters
// weighed by a small deflate run after the preceding 32 KiB).
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}
const SCREEN = { level: 6, memLevel: 8 };
// Screen every form and filter choice by zlib level 6; brute force is tried
// only on the winning grey form, where it is the choice that pays.
function screenBest(rgba, width, height) {
  const forms = formsOf(rgba);
  const chunkBytes = (f) => (f.plte ? 12 + f.plte.length : 0) + (f.trns ? 12 + f.trns.length : 0);
  let best = null;
  for (const form of forms) {
    const choices = form.colourType === 3 ? [0, 'minsum'] : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const bytes = deflateSync(data, SCREEN).length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, choice, data, bytes };
    }
  }
  if ((best.form.colourType === 0 || best.form.colourType === 4) && best.choice !== 0) {
    const data = filtered(best.form.samples, width, height, best.form.bpp, 'brute');
    const bytes = deflateSync(data, SCREEN).length + chunkBytes(best.form);
    if (bytes < best.bytes) best = { form: best.form, choice: 'brute', data, bytes };
  }
  return best;
}

// ---------------------------------------------------------------- DEFLATE tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function lenSymOf(len) {
  let lo = 0, hi = 29;
  while (lo < hi) { const m = (lo + hi) >> 1; if (LEN_BASE[m] <= len) lo = m + 1; else hi = m; }
  const s = lo - 1;
  return [257 + s, len - LEN_BASE[s], LEN_EXTRA[s]];
}
function distSymOf(dist) {
  let lo = 0, hi = 30;
  while (lo < hi) { const m = (lo + hi) >> 1; if (DIST_BASE[m] <= dist) lo = m + 1; else hi = m; }
  const s = lo - 1;
  return [s, dist - DIST_BASE[s], DIST_EXTRA[s]];
}
// Huffman code lengths, length-limited to maxLen, by package-merge:
// the lengths give a complete prefix code (Kraft sum exactly 1).
function huffLengths(freq, maxLen) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) { len[0] = 1; return len; }
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const first = syms.map((s) => ({ w: freq[s], syms: [s] }));
  const lists = [first];
  for (let i = 1; i < maxLen; i++) {
    const prev = lists[i - 1];
    const packaged = [];
    for (let j = 0; j + 1 < prev.length; j += 2) {
      packaged.push({ w: prev[j].w + prev[j + 1].w, syms: prev[j].syms.concat(prev[j + 1].syms) });
    }
    const merged = [];
    let a = 0, b = 0;
    while (a < packaged.length && b < first.length) {
      if (packaged[a].w <= first[b].w) merged.push(packaged[a++]);
      else merged.push(first[b++]);
    }
    while (a < packaged.length) merged.push(packaged[a++]);
    while (b < first.length) merged.push(first[b++]);
    lists.push(merged);
  }
  const finalList = lists[maxLen - 1];
  const take = 2 * syms.length - 2;
  for (let i = 0; i < take && i < finalList.length; i++) {
    for (const s of finalList[i].syms) len[s]++;
  }
  return len;
}
function canonicalCodes(len) {
  const n = len.length;
  const max = Math.max(...len);
  const blCount = new Uint16Array(max + 1);
  for (let i = 0; i < n; i++) if (len[i]) blCount[len[i]]++;
  const next = new Uint16Array(max + 1);
  let code = 0;
  for (let b = 1; b <= max; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  const codes = new Uint16Array(n);
  for (let i = 0; i < n; i++) if (len[i]) codes[i] = next[len[i]]++;
  return { codes, max };
}
function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  putBits(val, n) {
    this.acc |= (val & ((1 << n) - 1)) << this.nbits;
    this.nbits += n;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  putCode(code, len) { this.putBits(revBits(code, len), len); }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return new Uint8Array(this.bytes);
  }
}
// Word-based match length: four Uint32 views, one per byte alignment, so a
// match is compared four bytes at a time. Reads only the original bytes,
// which is exactly what an overlapping DEFLATE match reproduces.
function wordMatcher(data) {
  const n = data.length;
  const views = [];
  for (let k = 0; k < 4; k++) {
    const buf = new Uint8Array(((n - k + 16 + 3) >> 2) << 2);
    buf.set(data.subarray(k), 0);
    views.push(new Uint32Array(buf.buffer));
  }
  return {
    len(p, q, limit) {
      let l = 0;
      const wp = views[p & 3], wq = views[q & 3];
      let ip = (p - (p & 3)) >> 2, iq = (q - (q & 3)) >> 2;
      while (l + 4 <= limit) {
        if (wp[ip] !== wq[iq]) break;
        l += 4; ip++; iq++;
      }
      while (l < limit && data[p + l] === data[q + l]) l++;
      return l;
    },
  };
}
const CHAIN_LIMIT = 128;
const STRIDE_K = 8;
const STRIDE_GATE = 258;
// Lazy hash-chain LZ77 parse of data[start, end). Tokens: kind 0 literal
// (val = byte), kind 1 match (val = length symbol, extras = length extra
// value, dsyms/dextras = distance symbol/extra). Row-repeat candidates at
// multiples of the row stride are tried directly: they sit deep in the
// hash chain on screenshots, where rows repeat vertically.
function lzParse(data, start, end, stride = 0) {
  const n = end - start;
  const kinds = new Int32Array(n + 1);
  const vals = new Int32Array(n + 1);
  const extras = new Int32Array(n + 1);
  const dsyms = new Int32Array(n + 1);
  const dextras = new Int32Array(n + 1);
  let ntok = 0;
  const HSIZE = 1 << 15;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const matcher = wordMatcher(data);
  const hashAt = (p) => (((data[start + p] << 10) ^ (data[start + p + 1] << 5) ^ data[start + p + 2]) & (HSIZE - 1));
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  };
  const findMatch = (p, maxLen, bestLen) => {
    if (p + 2 >= n) return [0, 0];
    const h = hashAt(p);
    let cur = head[h];
    if (cur === p) cur = prev[p];
    let best = bestLen, bestDist = 0;
    let tries = 0;
    const limit = Math.min(maxLen, n - p);
    while (cur >= 0 && tries++ < CHAIN_LIMIT) {
      const dist = p - cur;
      if (dist > 32768) break;
      const a = start + p, b = start + cur;
      if (best < limit && data[a + best] !== data[b + best]) { cur = prev[cur]; continue; }
      const l = matcher.len(a, b, limit);
      if (l > best) {
        best = l; bestDist = dist;
        if (l >= limit) break;
        if (l >= 200) break;
      }
      cur = prev[cur];
    }
    if (stride > 0) {
      for (let k = 1; k <= STRIDE_K; k++) {
        const q = p - k * stride;
        if (q < 0) break;
        if (best >= limit) break;
        const a2 = start + p, b2 = start + q;
        if (data[a2 + best] !== data[b2 + best]) continue;
        const l = matcher.len(a2, b2, limit);
        if (l > best) { best = l; bestDist = k * stride; if (l >= limit) break; }
      }
    }
    return [best, bestDist];
  };
  let p = 0;
  insert(0);
  while (p < n) {
    if (p + 2 >= n) { kinds[ntok] = 0; vals[ntok] = data[start + p]; ntok++; p++; continue; }
    const [len0, dist0] = findMatch(p, 258, 2);
    if (len0 >= 3) {
      let len1 = 0;
      if (p + 3 < n) [len1] = findMatch(p + 1, 258, len0);
      if (len1 > len0 + 1) {
        kinds[ntok] = 0; vals[ntok] = data[start + p]; ntok++;
        insert(p + 1);
        p++;
        continue;
      }
      const [ls, le] = lenSymOf(len0);
      const [ds, de] = distSymOf(dist0);
      kinds[ntok] = 1; vals[ntok] = ls; extras[ntok] = le; dsyms[ntok] = ds; dextras[ntok] = de;
      ntok++;
      const endP = p + len0;
      for (let q = p + 1; q < endP - 1 && q < n; q++) insert(q);
      p = endP;
    } else {
      kinds[ntok] = 0; vals[ntok] = data[start + p]; ntok++;
      insert(p + 1);
      p++;
    }
  }
  return { kinds: kinds.subarray(0, ntok), vals: vals.subarray(0, ntok), extras: extras.subarray(0, ntok), dsyms: dsyms.subarray(0, ntok), dextras: dextras.subarray(0, ntok), ntok };
}

// ---------------------------------------------------------------- optimal parse
// Per-token Huffman bit costs from a token stream's frequencies. Symbols the
// parse never used still cost something (a floor), so the DP never treats
// an untried symbol as free.
function globalCosts(toks) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < toks.ntok; i++) {
    if (toks.kinds[i] === 0) litFreq[toks.vals[i]]++;
    else { litFreq[toks.vals[i]]++; distFreq[toks.dsyms[i]]++; }
  }
  litFreq[256]++;
  if (litFreq[0] === 0) litFreq[0]++;
  let dcnt = 0; for (let i = 0; i < 30; i++) if (distFreq[i] > 0) dcnt++;
  if (dcnt === 0) { distFreq[0]++; distFreq[1]++; }
  else if (dcnt === 1) { distFreq[distFreq[0] > 0 ? 1 : 0]++; }
  const ll = huffLengths(litFreq, 15);
  const dl = huffLengths(distFreq, 15);
  let maxL = 1; for (let i = 0; i < 288; i++) if (ll[i] > maxL) maxL = ll[i];
  let maxD = 1; for (let i = 0; i < 30; i++) if (dl[i] > maxD) maxD = dl[i];
  const litCost = new Float64Array(288);
  const distCost = new Float64Array(30);
  for (let i = 0; i < 288; i++) litCost[i] = ll[i] > 0 ? ll[i] : Math.min(15, maxL + 2);
  for (let i = 0; i < 30; i++) distCost[i] = dl[i] > 0 ? dl[i] : Math.min(15, maxD + 2);
  return { litCost, distCost };
}
// Dynamic-programming optimal parse of the whole image under the given
// Huffman costs. At each position the frontier is the set of matches whose
// length is a new record as the hash chain is walked most-recent-first,
// plus row-repeat candidates at multiples of the row stride. Only the
// frontier length of each candidate is a transition (shortening a match is
// almost never cheaper than extending it at the same distance).
function dpTokens(data, stride, costs) {
  const n = data.length;
  const { litCost, distCost } = costs;
  const HSIZE = 1 << 15;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const matcher = wordMatcher(data);
  const hashAt = (p) => (((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & (HSIZE - 1));
  const dp = new Float64Array(n + 1).fill(Infinity);
  dp[0] = 0;
  const chKind = new Uint8Array(n + 1);
  const chLen = new Uint16Array(n + 1);
  const chDist = new Int32Array(n + 1);
  const frontier = [];
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hashAt(i);
      prev[i] = head[h];
      head[h] = i;
    }
    if (dp[i] === Infinity) continue;
    const lc = dp[i] + litCost[data[i]];
    if (lc < dp[i + 1]) { dp[i + 1] = lc; chKind[i + 1] = 0; }
    if (i + 2 >= n) continue;
    frontier.length = 0;
    const h = hashAt(i);
    let cur = head[h];
    if (cur === i) cur = prev[i];
    let best = 2;
    let tries = 0;
    const limit = Math.min(258, n - i);
    while (cur >= 0 && tries++ < CHAIN_LIMIT) {
      const dist = i - cur;
      if (dist > 32768) break;
      if (best < limit && data[i + best] !== data[cur + best]) { cur = prev[cur]; continue; }
      const l = matcher.len(i, cur, limit);
      if (l > best) {
        best = l;
        frontier.push([l, dist]);
        if (l >= limit) break;
      }
      cur = prev[cur];
    }
    const takeMatch = (L, D) => {
      const [ds, , dx] = distSymOf(D);
      const dc = distCost[ds] + dx;
      const [ls, , lx] = lenSymOf(L);
      const c = dp[i] + litCost[ls] + lx + dc;
      if (c < dp[i + L]) { dp[i + L] = c; chKind[i + L] = 1; chLen[i + L] = L; chDist[i + L] = D; }
    };
    for (let f = 0; f < frontier.length; f++) takeMatch(frontier[f][0], frontier[f][1]);
    if (stride > 0) {
      for (let k = 1; k <= STRIDE_K; k++) {
        const q = i - k * stride;
        if (q < 0 || i - q > 32768) break;
        if (best >= limit) break;
        if (data[i + best] !== data[q + best]) continue;
        const l = matcher.len(i, q, limit);
        if (l > best) { best = l; takeMatch(l, k * stride); if (l >= limit) break; }
      }
    }
  }
  const kinds = [], vals = [], extras = [], dsyms = [], dextras = [], starts = [];
  let i = n;
  while (i > 0) {
    if (chKind[i] === 0) { kinds.push(0); vals.push(data[i - 1]); extras.push(0); dsyms.push(0); dextras.push(0); starts.push(i - 1); i--; }
    else {
      const L = chLen[i], D = chDist[i];
      const [ls, le] = lenSymOf(L);
      const [ds, de] = distSymOf(D);
      kinds.push(1); vals.push(ls); extras.push(le); dsyms.push(ds); dextras.push(de); starts.push(i - L);
      i -= L;
    }
  }
  kinds.reverse(); vals.reverse(); extras.reverse(); dsyms.reverse(); dextras.reverse(); starts.reverse();
  return {
    kinds: Int32Array.from(kinds), vals: Int32Array.from(vals), extras: Int32Array.from(extras),
    dsyms: Int32Array.from(dsyms), dextras: Int32Array.from(dextras), ntok: kinds.length,
    starts: Int32Array.from(starts),
  };
}
// Encode one token chunk as a dynamic-Huffman DEFLATE block.
function encodeBlock(bw, toks, isFinal) {
  const { kinds, vals, extras, dsyms, dextras, ntok } = toks;
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < ntok; i++) {
    if (kinds[i] === 0) litFreq[vals[i]]++;
    else { litFreq[vals[i]]++; distFreq[dsyms[i]]++; }
  }
  litFreq[256]++;
  if (litFreq[0] === 0) litFreq[0]++;
  let dcnt = 0; for (let i = 0; i < 30; i++) if (distFreq[i] > 0) dcnt++;
  if (dcnt === 0) { distFreq[0]++; distFreq[1]++; }
  else if (dcnt === 1) { distFreq[distFreq[0] > 0 ? 1 : 0]++; }
  const litLen = huffLengths(litFreq, 15);
  const distLen = huffLengths(distFreq, 15);
  let hlit = 288; while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit)); all.set(distLen.subarray(0, hdist), hlit);
  const clItems = [];
  for (let i = 0; i < all.length;) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clItems.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { clItems.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { clItems.push([0, 0, 0]); r--; }
    } else {
      clItems.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clItems.push([16, take - 3, 2]); r -= take; }
      while (r > 0) { clItems.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of clItems) clFreq[s]++;
  const clLen = huffLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  let hclen = 19; while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.putBits(isFinal ? 1 : 0, 1);
  bw.putBits(2, 2);
  bw.putBits(hlit - 257, 5);
  bw.putBits(hdist - 1, 5);
  bw.putBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.putBits(clLen[CL_ORDER[i]], 3);
  for (const [s, ev, eb] of clItems) {
    bw.putCode(clCode.codes[s], clLen[s]);
    if (eb) bw.putBits(ev, eb);
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  for (let i = 0; i < ntok; i++) {
    if (kinds[i] === 0) {
      bw.putCode(litCode.codes[vals[i]], litLen[vals[i]]);
    } else {
      const ls = vals[i];
      bw.putCode(litCode.codes[ls], litLen[ls]);
      const lx = LEN_EXTRA[ls - 257];
      if (lx) bw.putBits(extras[i], lx);
      const ds = dsyms[i];
      bw.putCode(distCode.codes[ds], distLen[ds]);
      const dx = DIST_EXTRA[ds];
      if (dx) bw.putBits(dextras[i], dx);
    }
  }
  bw.putCode(litCode.codes[256], litLen[256]);
}
const CHUNK_TOKENS = 8192;
// The custom zlib stream for the filtered data: DP optimal parse, then the
// token stream split into chunks of CHUNK_TOKENS tokens, each its own
// dynamic Huffman block. Returns both the first-iteration stream and, when
// asked, the second-iteration stream (DP re-run with costs recomputed from
// the first run's tokens); the caller keeps the smaller.
function deflateCustom(data, stride, secondIfBelow) {
  const toks1 = dpTokens(data, stride, globalCosts(lzParse(data, 0, data.length, stride)));
  const s1 = encodeTokens(data, toks1);
  if (s1.length >= secondIfBelow) return { s1, s2: null };
  const toks2 = dpTokens(data, stride, globalCosts(toks1));
  return { s1, s2: encodeTokens(data, toks2) };
}
function encodeTokens(data, toks) {
  const bw = new BitWriter();
  const chunks = [];
  for (let t = 0; t < toks.ntok; t++) {
    const c = (t / CHUNK_TOKENS) | 0;
    while (chunks.length <= c) chunks.push([]);
    chunks[c].push(t);
  }
  for (let ci = 0; ci < chunks.length; ci++) {
    const idxs = chunks[ci];
    const sub = {
      kinds: Int32Array.from(idxs.map((t) => toks.kinds[t])),
      vals: Int32Array.from(idxs.map((t) => toks.vals[t])),
      extras: Int32Array.from(idxs.map((t) => toks.extras[t])),
      dsyms: Int32Array.from(idxs.map((t) => toks.dsyms[t])),
      dextras: Int32Array.from(idxs.map((t) => toks.dextras[t])),
      ntok: idxs.length,
    };
    encodeBlock(bw, sub, ci === chunks.length - 1);
  }
  const body = bw.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff; out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff; out[out.length - 1] = ad & 0xff;
  return out;
}
function verifyZlib(raw, comp) {
  try {
    const dec = inflateSync(comp);
    if (dec.length !== raw.length) return false;
    for (let i = 0; i < raw.length; i++) if (dec[i] !== raw[i]) return false;
    return true;
  } catch {
    return false;
  }
}
// ---------------------------------------------------------------- PNG write
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
// ---------------------------------------------------------------- per-image
function compressImage(rgba, width, height) {
  const best = screenBest(rgba, width, height);
  const data = best.data;
  const form = best.form;
  const stride = width * form.bpp + 1;
  const zvars = [
    deflateSync(data, { level: 9, memLevel: 9 }),
    deflateSync(data, { level: 9, memLevel: 8 }),
    deflateSync(data, { level: 9, memLevel: 9, strategy: 1 }),
  ];
  let zlibBest = zvars[0];
  for (const z of zvars) if (z.length < zlibBest.length) zlibBest = z;
  // Second DP iteration only when it is likely to pay: always for images up
  // to 3 MB of filtered data, and for larger ones only when the first pass
  // already beats zlib by more than 5% (on the biggest alpha images the
  // second pass gains almost nothing for a full extra pass).
  const secondIfBelow = data.length <= 3000000 ? Infinity : 0.95 * zlibBest.length;
  const { s1, s2 } = deflateCustom(data, stride, secondIfBelow);
  let chosen = s1.length <= zlibBest.length ? s1 : zlibBest;
  if (s2 !== null && s2.length < chosen.length) chosen = s2;
  if (!verifyZlib(data, chosen)) chosen = zlibBest;
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', chosen]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
// ---------------------------------------------------------------- main
const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), compressImage(image.rgba, image.width, image.height));
}
