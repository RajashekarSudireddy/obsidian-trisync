import { isJsonPath } from './ignore';

/** Myers O(ND) 3-way line merge with CRLF preservation, 2 MB cap, and JSON validation. */
export const MAX_AUTO_MERGE_BYTES = 2 * 1024 * 1024;
const MAX_MYERS_D = 4000;
const utf8Encoder = new TextEncoder();

export type MergeConflictReason = 'overlap' | 'missing-base' | 'size-limit' | 'invalid-json' | 'diff-limit';
export interface Merge3Result { status: 'clean' | 'conflict'; merged?: string; reason?: MergeConflictReason; }
export interface Merge3Options { path?: string; validateJson?: boolean; maxBytes?: number; }
export interface DiffHunk { baseStart: number; baseEnd: number; replacement: string[]; }

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) { lines.push(text.slice(start, i + 1)); start = i + 1; }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

const normCrlf = (s: string) => s.replace(/\r\n/g, '\n');
const hasCrlf = (s: string) => s.includes('\r\n');
const toCrlf = (s: string) => s.replace(/\n/g, '\r\n');
const exceedsBytes = (s: string, max: number) => s.length * 3 > max && utf8Encoder.encode(s).byteLength > max;

export function myersDiffHunks(a: readonly string[], b: readonly string[]): DiffHunk[] | null {
  const nTotal = a.length, mTotal = b.length, minLen = Math.min(nTotal, mTotal);
  let prefix = 0;
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[nTotal - 1 - suffix] === b[mTotal - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, nTotal - suffix);
  const bMid = b.slice(prefix, mTotal - suffix);
  const n = aMid.length, m = bMid.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ baseStart: prefix, baseEnd: prefix, replacement: [...bMid] }];
  if (m === 0) return [{ baseStart: prefix, baseEnd: prefix + n, replacement: [] }];

  const maxD = Math.min(n + m, MAX_MYERS_D);
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD && foundD === -1; d++) {
    const snap = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k++) snap[k + d] = v[k + maxD];
    trace.push(snap);
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[k - 1 + maxD] < v[k + 1 + maxD]) ? v[k + 1 + maxD] : v[k - 1 + maxD] + 1;
      let y = x - k;
      while (x < n && y < m && aMid[x] === bMid[y]) { x++; y++; }
      v[k + maxD] = x;
      if (x >= n && y >= m) { foundD = d; break; }
    }
  }
  if (foundD === -1) return null;

  const ops: Array<{ kind: 0 | 1 | 2; ax: number; by: number }> = [];
  let x = n, y = m;
  for (let d = foundD; d > 0; d--) {
    const snap = trace[d];
    const k = x - y;
    const prev = (diag: number) => (diag < -(d - 1) || diag > d - 1 ? -1 : snap[diag + d]);
    const prevK = k === -d || (k !== d && prev(k - 1) < prev(k + 1)) ? k + 1 : k - 1;
    const prevX = prev(prevK), prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; ops.push({ kind: 0, ax: x, by: y }); }
    if (x === prevX) { y--; ops.push({ kind: 2, ax: x, by: y }); }
    else { x--; ops.push({ kind: 1, ax: x, by: y }); }
  }
  while (x > 0 && y > 0) { x--; y--; ops.push({ kind: 0, ax: x, by: y }); }
  ops.reverse();

  const hunks: DiffHunk[] = [];
  for (let i = 0; i < ops.length; ) {
    if (ops[i].kind === 0) { i++; continue; }
    const baseStart = prefix + ops[i].ax;
    let baseEnd = baseStart;
    const replacement: string[] = [];
    while (i < ops.length && ops[i].kind !== 0) {
      if (ops[i].kind === 1) baseEnd = prefix + ops[i].ax + 1;
      else replacement.push(bMid[ops[i].by]);
      i++;
    }
    hunks.push({ baseStart, baseEnd, replacement });
  }
  return hunks;
}

function applyHunks(base: readonly string[], start: number, end: number, hunks: readonly DiffHunk[]): string[] {
  const out: string[] = [];
  let cur = start;
  for (const h of hunks) {
    for (let i = cur; i < h.baseStart; i++) out.push(base[i]);
    out.push(...h.replacement);
    cur = h.baseEnd;
  }
  for (let i = cur; i < end; i++) out.push(base[i]);
  return out;
}

export function merge3(
  base: string | null | undefined,
  local: string,
  remote: string,
  options: Merge3Options = {}
): Merge3Result {
  const maxBytes = options.maxBytes ?? MAX_AUTO_MERGE_BYTES;
  const localNorm = normCrlf(local);
  const remoteNorm = normCrlf(remote);
  if (localNorm === remoteNorm) return finalize(hasCrlf(local) ? toCrlf(localNorm) : localNorm, options);
  if (base === null || base === undefined) return { status: 'conflict', reason: 'missing-base' };
  if (exceedsBytes(base, maxBytes) || exceedsBytes(local, maxBytes) || exceedsBytes(remote, maxBytes)) {
    return { status: 'conflict', reason: 'size-limit' };
  }

  const baseNorm = normCrlf(base);
  const keepCrlf = hasCrlf(local) || (hasCrlf(base) && hasCrlf(remote));
  if (localNorm === baseNorm) return finalize(keepCrlf ? toCrlf(remoteNorm) : remoteNorm, options);
  if (remoteNorm === baseNorm) return finalize(keepCrlf ? toCrlf(localNorm) : localNorm, options);

  const baseLines = splitLines(baseNorm);
  const lHunks = myersDiffHunks(baseLines, splitLines(localNorm));
  const rHunks = myersDiffHunks(baseLines, splitLines(remoteNorm));
  if (!lHunks || !rHunks) return { status: 'conflict', reason: 'diff-limit' };

  const out: string[] = [];
  let cur = 0, li = 0, ri = 0;
  const emit = (h: DiffHunk) => {
    for (let i = cur; i < h.baseStart; i++) out.push(baseLines[i]);
    out.push(...h.replacement);
    cur = h.baseEnd;
  };

  while (li < lHunks.length || ri < rHunks.length) {
    const nL = lHunks[li] ?? null;
    const nR = rHunks[ri] ?? null;
    if (nL && (!nR || nL.baseEnd < nR.baseStart)) { emit(nL); li++; continue; }
    if (nR && (!nL || nR.baseEnd < nL.baseStart)) { emit(nR); ri++; continue; }

    let spanStart = Math.min(nL!.baseStart, nR!.baseStart);
    let spanEnd = Math.max(nL!.baseEnd, nR!.baseEnd);
    const cL = [lHunks[li++]], cR = [rHunks[ri++]];
    let grew = true;
    while (grew) {
      grew = false;
      while (li < lHunks.length && lHunks[li].baseStart <= spanEnd) {
        const h = lHunks[li++]; cL.push(h); if (h.baseEnd > spanEnd) spanEnd = h.baseEnd; grew = true;
      }
      while (ri < rHunks.length && rHunks[ri].baseStart <= spanEnd) {
        const h = rHunks[ri++]; cR.push(h); if (h.baseEnd > spanEnd) spanEnd = h.baseEnd; grew = true;
      }
    }
    const lSlice = applyHunks(baseLines, spanStart, spanEnd, cL);
    const rSlice = applyHunks(baseLines, spanStart, spanEnd, cR);
    if (lSlice.length !== rSlice.length || lSlice.some((line, i) => line !== rSlice[i])) {
      return { status: 'conflict', reason: 'overlap' };
    }
    for (let i = cur; i < spanStart; i++) out.push(baseLines[i]);
    out.push(...lSlice);
    cur = spanEnd;
  }

  for (let i = cur; i < baseLines.length; i++) out.push(baseLines[i]);
  const text = out.join('');
  return finalize(keepCrlf ? toCrlf(text) : text, options);
}

function finalize(merged: string, options: Merge3Options): Merge3Result {
  if (options.validateJson ?? (options.path ? isJsonPath(options.path) : false)) {
    try { JSON.parse(merged); } catch { return { status: 'conflict', reason: 'invalid-json' }; }
  }
  return { status: 'clean', merged };
}
