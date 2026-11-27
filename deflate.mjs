// A small deflate encoder written for this entry: lazy-matching LZ77 over a 32 KiB
// window, then one dynamic-Huffman deflate block per slice of the token stream, so
// each block's trees fit the data it covers. It writes a single zlib stream.
// Deterministic: every choice is a function of the input bytes only.
import { } from 'node:zlib';

const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
// Length codes 257..285: base length and extra bits, by code index (0..28).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes 0..29: base distance and extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// The order the code-length code's lengths are written in.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** The length symbol for a match of `len` bytes, and its extra bits value. */
function lengthSymbol(len) {
  return [257 + LEN_SYM[len], len - LEN_BASE[LEN_SYM[len]], LEN_EXTRA[LEN_SYM[len]]];
}

/** The distance symbol for a match at `dist`, and its extra bits value. */
function distanceSymbol(dist) {
  return [DIST_SYM[dist], dist - DIST_BASE[DIST_SYM[dist]], DIST_EXTRA[DIST_SYM[dist]]];
}

// Precomputed lookups (built once, deterministic): the length symbol and extra
// bits for every match length, the distance symbol and extra bits for every
// distance, and the candidate lengths (length-symbol range tops) for every length.
const LEN_SYM = new Uint8Array(259);
for (let len = 0; len <= 258; len++) {
  let s = 0;
  while (s < 28 && LEN_BASE[s + 1] <= len) s++;
  LEN_SYM[len] = s;
}
const DIST_SYM = new Uint8Array(32769);
const DIST_EXT = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 0;
  while (s < 29 && DIST_BASE[s + 1] <= d) s++;
  DIST_SYM[d] = s;
  DIST_EXT[d] = DIST_EXTRA[s];
}

/** Bit-reversed copy of `code` over `len` bits (deflate writes Huffman codes MSB-first). */
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

/** A bit writer: bits go in LSB-first, Huffman codes already reversed. */
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.at = 0;
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.buf[this.at++] = this.acc & 0xff;
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.buf[this.at++] = this.acc & 0xff;
      this.acc = 0;
      this.nbits = 0;
    }
  }
  bytes() {
    return this.buf.subarray(0, this.at);
  }
}

/**
 * Huffman code lengths (at most `maxLen`) for `freq` (a Uint32Array over the symbols).
 * Builds an optimal tree with a heap, then flattens skewed frequencies and rebuilds
 * while any length exceeds the limit (equal frequencies give depth <= log2(symbols)).
 */
function codeLengths(freq, maxLen) {
  const n = freq.length;
  const work = new Uint32Array(freq);
  for (;;) {
    const lengths = treeLengths(work, n);
    let worst = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > worst) worst = lengths[i];
    if (worst <= maxLen) return lengths;
    for (let i = 0; i < n; i++) if (work[i] > 0) work[i] = 1 + ((work[i] / 4) | 0);
  }
}

/** Optimal (unlimited) Huffman lengths for `freq` via a binary heap. */
function treeLengths(freq, n) {
  const lengths = new Uint8Array(n);
  // Heap of node ids; leaves are symbols, internal nodes are n + k.
  const heap = [];
  const nodeFreq = [];
  const nodeLeft = [];
  const nodeRight = [];
  let count = 0;
  for (let s = 0; s < n; s++) {
    if (freq[s] > 0) {
      nodeFreq[s] = freq[s];
      nodeLeft[s] = -1;
      heap.push(s);
      count++;
    }
  }
  if (count === 0) return lengths;
  if (count === 1) {
    lengths[heap[0]] = 1;
    return lengths;
  }
  const less = (a, b) => nodeFreq[a] < nodeFreq[b] || (nodeFreq[a] === nodeFreq[b] && a < b);
  const heapPush = (x) => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const t = heap[i];
      heap[i] = heap[p];
      heap[p] = t;
      i = p;
    }
  };
  const heapPop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i];
        heap[i] = heap[m];
        heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < heap.length; i++) {
    // heapify: build in place (heap array starts unsorted)
  }
  // Rebuild the heap bottom-up (the pushes above did not heapify).
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
    let j = i;
    for (;;) {
      const l = j * 2 + 1;
      const r = l + 1;
      let m = j;
      if (l < heap.length && less(heap[l], heap[m])) m = l;
      if (r < heap.length && less(heap[r], heap[m])) m = r;
      if (m === j) break;
      const t = heap[j];
      heap[j] = heap[m];
      heap[m] = t;
      j = m;
    }
  }
  let next = n;
  while (heap.length > 1) {
    const a = heapPop();
    const b = heapPop();
    nodeFreq[next] = nodeFreq[a] + nodeFreq[b];
    nodeLeft[next] = a;
    nodeRight[next] = b;
    heapPush(next);
    next++;
  }
  // Depths by walking the tree.
  const stack = [[heap[0], 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop();
    if (nodeLeft[node] === -1) lengths[node] = d;
    else {
      stack.push([nodeLeft[node], d + 1]);
      stack.push([nodeRight[node], d + 1]);
    }
  }
  return lengths;
}

/**
 * Optimal-parse the data into literals and matches (kind 0 = literal, kind 1 =
 * match with length and distance), minimising the estimated bit cost under the
 * given literal/distance costs. For each position it walks the hash chain for
 * the longest match and records the sublen frontier (the nearest distance for
 * each match length), then a dynamic program picks the cheapest token sequence.
 * Returns the tokens plus the per-position match tables.
 */
/** Canonical Huffman codes for a code-length array: codes[i] is the code for symbol i (bit-reversed, ready to write MSB-first). */
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = reverseBits(nextCode[len]++, len);
  }
  return codes;
}

/** Adler-32 checksum of `data` (the zlib trailer). */
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export function optimalParse(data, maxChain, litCost, distCost) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint32Array(n + 1);
  const lenArr = new Uint16Array(n);
  const distArr = new Uint32Array(n);
  cost[0] = 0;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const hashAt = (i) => (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 2654435761) >>> (32 - HASH_BITS);
  const prefixEqual = (cur, i, len) => {
    // A native memcmp over the two ranges, without allocating slices.
    return buf.compare(buf, cur, cur + len, i, i + len) === 0;
  };
  // Segments of the sublen frontier: [endK, dist] pairs (endK increasing).
  const segs = [];
  const cands = [];
  for (let i = 0; i < n; i++) {
    // The longest match at i, with its sublen frontier in `segs`.
    let bestLen = 0;
    let bestDist = 0;
    segs.length = 0;
    const maxLen = Math.min(MAX_MATCH, n - i);
    if (i + 2 < n && maxLen >= MIN_MATCH) {
      let cur = head[hashAt(i)];
      let chain = 0;
      while (cur >= 0 && i - cur <= WINDOW && chain < maxChain) {
        chain++;
        if (bestLen >= MIN_MATCH) {
          if (cur + bestLen >= n || data[cur + bestLen] !== data[i + bestLen] || !prefixEqual(cur, i, bestLen)) {
            cur = prev[cur];
            continue;
          }
        } else if (data[cur] !== data[i] || data[cur + 1] !== data[i + 1] || data[cur + 2] !== data[i + 2]) {
          cur = prev[cur];
          continue;
        }
        let len = bestLen >= MIN_MATCH ? bestLen : MIN_MATCH;
        while (len < maxLen && data[cur + len] === data[i + len]) len++;
        if (len > bestLen) {
          segs.push([len, i - cur]);
          bestLen = len;
          bestDist = i - cur;
          if (len >= 128 || len === maxLen) break;
        } else if (len === bestLen && bestLen >= MIN_MATCH && i - cur < bestDist) {
          // Same length, nearer distance: the fallback distance improves.
          bestDist = i - cur;
        }
        cur = prev[cur];
      }
    }
    if (bestLen >= MIN_MATCH) {
      lenArr[i] = bestLen;
      distArr[i] = bestDist;
    }
    // Insert this position for later ones.
    if (i + 2 < n) {
      const h = hashAt(i);
      prev[i] = head[h];
      head[h] = i;
    }
    const c = cost[i];
    if (c === Infinity) continue;
    // Literal.
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      choiceLen[i + 1] = 0;
    }
    if (bestLen < MIN_MATCH) continue;
    // Candidate match lengths: each segment's end (the lengths where the
    // nearest distance changes). Range tops are skipped: they rarely beat a
    // segment end and cost most of the DP's time.
    cands.length = 0;
    for (const [endK] of segs) cands.push(endK);
    if (cands.length === 0 || cands[cands.length - 1] !== bestLen) cands.push(bestLen);
    for (const k of cands) {
      // The distance achieving length k: the segment covering k (first with endK >= k),
      // or the longest match's distance (which also achieves every shorter length).
      let d = bestDist;
      for (let q = 0; q < segs.length; q++) {
        if (segs[q][0] >= k) {
          d = segs[q][1];
          break;
        }
      }
      const s = LEN_SYM[k];
      const base = c + litCost[257 + s] + LEN_EXTRA[s];
      // Try both distances; the nearer one usually wins, the longest match's
      // distance is the fallback when the segment's is farther.
      let bestNc = Infinity;
      let bestD = d;
      for (const dd of d === bestDist ? [d] : [d, bestDist]) {
        const ds = DIST_SYM[dd];
        const nc = base + distCost[ds] + DIST_EXT[dd];
        if (nc < bestNc) {
          bestNc = nc;
          bestD = dd;
        }
      }
      const j = i + k;
      if (bestNc < cost[j]) {
        cost[j] = bestNc;
        choiceLen[j] = k;
        choiceDist[j] = bestD;
      }
    }
  }
  // Walk back from the end, counting tokens, then fill them in from the end.
  let count = 0;
  for (let p = n; p > 0; ) {
    count++;
    p -= choiceLen[p] === 0 ? 1 : choiceLen[p];
  }
  const kind = new Uint8Array(count);
  const val = new Uint32Array(count);
  const dist = new Uint32Array(count);
  let t = count;
  for (let p = n; p > 0; ) {
    t--;
    const l = choiceLen[p];
    if (l === 0) {
      kind[t] = 0;
      val[t] = data[p - 1];
      p -= 1;
    } else {
      kind[t] = 1;
      val[t] = l;
      dist[t] = choiceDist[p];
      p -= l;
    }
  }
  return { kind, val, dist, count, lenArr, distArr };
}
/** Fixed-Huffman code lengths (deflate's fixed trees), as a starting cost model. */
function fixedCosts() {
  const litCost = new Float64Array(286);
  for (let s = 0; s < 286; s++) litCost[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  const distCost = new Float64Array(30).fill(5);
  return { litCost, distCost };
}

/**
 * Compress `data` (Uint8Array) into one zlib stream. `blockBytes` is how many input
 * bytes each dynamic-Huffman block covers; `maxChain` bounds the match search.
 */
export function deflateZlib(data, blockBytes = 65536, maxChain = 1024) {
  const n = data.length;
  const { litCost, distCost } = fixedCosts();
  const { kind, val, dist, count } = optimalParse(data, maxChain, litCost, distCost);
  // Input position of each token (for splitting the stream into blocks).
  const tokPos = new Uint32Array(count + 1);
  {
    let p = 0;
    for (let t = 0; t < count; t++) {
      tokPos[t] = p;
      p += kind[t] === 0 ? 1 : val[t];
    }
    tokPos[count] = p;
  }
  const w = new BitWriter(n + 1024);
  w.bits(0x78, 8);
  w.bits(0x9c, 8);
  let t = 0;
  while (t < count) {
    // One block: tokens covering up to blockBytes of input.
    const start = t;
    const endPos = tokPos[t] + blockBytes;
    while (t < count && tokPos[t] < endPos) t++;
    const last = t === count;
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (let k = start; k < t; k++) {
      if (kind[k] === 0) litFreq[val[k]]++;
      else {
        const [ls] = lengthSymbol(val[k]);
        litFreq[ls]++;
        const [ds] = distanceSymbol(dist[k]);
        distFreq[ds]++;
      }
    }
    litFreq[256]++; // end of block
    if (litFreq.reduce((a, b) => a + (b > 0 ? 1 : 0), 0) < 2) litFreq[0]++; // need two lit/len codes
    if (distFreq.reduce((a, b) => a + (b > 0 ? 1 : 0), 0) === 0) distFreq[0]++;
    const litLen = codeLengths(litFreq, 15);
    const distLen = codeLengths(distFreq, 15);
    // Trim trailing zero lengths (HLIT >= 257, HDIST >= 1).
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    // RLE-encode the lit+dist lengths into code-length tokens.
    const all = new Uint8Array(hlit + hdist);
    all.set(litLen.subarray(0, hlit), 0);
    all.set(distLen.subarray(0, hdist), hlit);
    const clTok = []; // [symbol, extraValue, extraBits]
    {
      let k = 0;
      while (k < all.length) {
        const v = all[k];
        let run = 1;
        while (k + run < all.length && all[k + run] === v) run++;
        if (v === 0) {
          let r = run;
          while (r >= 11) {
            const take = Math.min(r, 138);
            clTok.push([18, take - 11, 7]);
            r -= take;
          }
          if (r >= 3) {
            clTok.push([17, r - 3, 3]);
            r = 0;
          }
          while (r-- > 0) clTok.push([0, 0, 0]);
        } else {
          clTok.push([v, 0, 0]);
          let r = run - 1;
          while (r >= 3) {
            const take = Math.min(r, 6);
            clTok.push([16, take - 3, 2]);
            r -= take;
          }
          while (r-- > 0) clTok.push([v, 0, 0]);
        }
        k += run;
      }
    }
    const clFreq = new Uint32Array(19);
    for (const [s] of clTok) clFreq[s]++;
    const clLen = codeLengths(clFreq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    const clCode = canonicalCodes(clLen);
    const litCode = canonicalCodes(litLen);
    const distCode = canonicalCodes(distLen);
    // Block header.
    w.bits(last ? 1 : 0, 1);
    w.bits(2, 2); // dynamic Huffman
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
    for (const [s, ev, eb] of clTok) {
      w.bits(clCode[s], clLen[s]);
      if (eb > 0) w.bits(ev, eb);
    }
    // Block tokens.
    for (let k = start; k < t; k++) {
      if (kind[k] === 0) {
        w.bits(litCode[val[k]], litLen[val[k]]);
      } else {
        const [ls, lev, leb] = lengthSymbol(val[k]);
        w.bits(litCode[ls], litLen[ls]);
        if (leb > 0) w.bits(lev, leb);
        const [ds, dev, deb] = distanceSymbol(dist[k]);
        w.bits(distCode[ds], distLen[ds]);
        if (deb > 0) w.bits(dev, deb);
      }
    }
    w.bits(litCode[256], litLen[256]);
  }
  w.align();
  const adler = adler32(data);
  const out = new Uint8Array(w.at + 4);
  out.set(w.bytes(), 0);
  out[w.at] = (adler >>> 24) & 0xff;
  out[w.at + 1] = (adler >>> 16) & 0xff;
  out[w.at + 2] = (adler >>> 8) & 0xff;
  out[w.at + 3] = adler & 0xff;
  return out;
}
