/** Pure TypeScript RFC 1321 MD5 (browser-clean, matches Drive `md5Checksum`). */
const S = new Int32Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);
const K = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) | 0);
const M = new Int32Array(16);
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const utf8Encoder = new TextEncoder();

function wordHex(w: number): string {
  return HEX[w & 0xff] + HEX[(w >>> 8) & 0xff] + HEX[(w >>> 16) & 0xff] + HEX[(w >>> 24) & 0xff];
}

export function md5Bytes(input: Uint8Array): string {
  const len = input.byteLength;
  const fullEnd = len & ~63;
  let a0 = 0x67452301 | 0;
  let b0 = 0xefcdab89 | 0;
  let c0 = 0x98badcfe | 0;
  let d0 = 0x10325476 | 0;

  const step = (buf: Uint8Array, off: number): void => {
    for (let j = 0; j < 16; j++) {
      const idx = off + (j << 2);
      M[j] = (buf[idx] | (buf[idx + 1] << 8) | (buf[idx + 2] << 16) | (buf[idx + 3] << 24)) | 0;
    }
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      const sum = (A + F + K[i] + M[g]) | 0;
      const s = S[i];
      A = D; D = C; C = B;
      B = (B + ((sum << s) | (sum >>> (32 - s)))) | 0;
    }
    a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
  };

  for (let off = 0; off < fullEnd; off += 64) step(input, off);

  const rem = len - fullEnd;
  const tailLen = rem < 56 ? 64 : 128;
  const tail = new Uint8Array(tailLen);
  if (rem > 0) tail.set(input.subarray(fullEnd, len), 0);
  tail[rem] = 0x80;
  const lo = (len << 3) >>> 0;
  const hi = Math.floor(len / 0x20000000) >>> 0;
  const p = tailLen - 8;
  tail[p] = lo & 0xff; tail[p + 1] = (lo >>> 8) & 0xff;
  tail[p + 2] = (lo >>> 16) & 0xff; tail[p + 3] = (lo >>> 24) & 0xff;
  tail[p + 4] = hi & 0xff; tail[p + 5] = (hi >>> 8) & 0xff;
  tail[p + 6] = (hi >>> 16) & 0xff; tail[p + 7] = (hi >>> 24) & 0xff;

  step(tail, 0);
  if (tailLen === 128) step(tail, 64);
  return wordHex(a0) + wordHex(b0) + wordHex(c0) + wordHex(d0);
}

export function md5String(text: string): string {
  return md5Bytes(utf8Encoder.encode(text));
}
