// Diff Speed — makefun-diff 1.0.0, reimplemented in AssemblyScript/WASM.
// Same answer as the reference on every input; fast because the whole
// pipeline (split, intern, LIS anchors, Myers segments, render) runs in
// linear memory with no GC and no per-step allocation.
//
// Interface (JS side):
//   alloc(nBytes) -> ptr            bump-allocate n bytes (grows memory)
//   solve(oldPtr, oldLen, newPtr, newLen) -> outLen (code units)
//     old/new are UTF-16 text already copied into WASM memory.
//     The patch (UTF-16) is written to outPtr(), length outLen code units.
//   outPtr() -> ptr

const KEEP: i32 = 0;
const DEL: i32 = 1;
const INS: i32 = 2;
const CONTEXT: i32 = 3;
const UNDEF: i32 = -2;

// ---- fixed memory layout ----
// JS writes old text at OLD_BASE, new text at NEW_BASE (UTF-16). Working
// memory (bump allocator) always starts at WORK_BASE, so solve() can reset
// it per case and memory is reused across cases.
export const OLD_BASE: i32 = 1 << 20;   // 1 MiB
export const NEW_BASE: i32 = 1 << 23;   // 8 MiB
export const WORK_BASE: i32 = 1 << 24;  // 16 MiB

// ---- bump allocator ----
let bump: i32 = WORK_BASE;
export function alloc(n: i32): i32 {
  const p = bump;
  bump += n;
  const pages = memory.size();
  if (bump > pages * 65536) {
    const growBy = ((bump - pages * 65536 + 65535) / 65536) | 0;
    if (memory.grow(growBy) < 0) return -1;
  }
  return p;
}
function mark(): i32 { return bump; }
function resetTo(m: i32): void { bump = m; }

// ---- output ----
let outPtrG: i32 = 0;
let outLenG: i32 = 0;
export function outPtr(): i32 { return outPtrG; }
export function outLen(): i32 { return outLenG; }

// ---- small helpers ----
function writeU16(ptr: i32, v: i32): i32 { store<u16>(ptr, v); return ptr + 2; }
function writeInt(ptr: i32, v: i32): i32 {
  if (v === 0) { store<u16>(ptr, 48); return ptr + 2; }
  let tmp: i32 = ptr + 24;
  let x = v;
  let digits: i32 = 0;
  while (x > 0) { tmp -= 2; store<u16>(tmp, 48 + (x % 10)); x = (x / 10) | 0; digits++; }
  memory.copy(ptr, tmp, digits * 2);
  return ptr + digits * 2;
}
function writeAscii(dst: i32, s: string): i32 {
  for (let i = 0; i < s.length; i++) { store<u16>(dst, s.charCodeAt(i)); dst += 2; }
  return dst;
}
function copyText(dst: i32, src: i32, len: i32): i32 {
  if (len > 0) memory.copy(dst, src, len * 2);
  return dst + len * 2;
}
function memcmpU16(a: i32, b: i32, len: i32): i32 {
  for (let i = 0; i < len; i++) {
    const x = load<u16>(a + (i << 1));
    const y = load<u16>(b + (i << 1));
    if (x !== y) return x - y;
  }
  return 0;
}
function abs(x: i32): i32 { return x < 0 ? -x : x; }

// ---- per-case state (module globals, so no closures) ----
let g_oldPtr: i32 = 0, g_oldLen: i32 = 0, g_newPtr: i32 = 0, g_newLen: i32 = 0;
let g_n: i32 = 0, g_m: i32 = 0;
let g_oldStart: i32 = 0, g_oldCLen: i32 = 0, g_oldHas: i32 = 0;
let g_newStart: i32 = 0, g_newCLen: i32 = 0, g_newHas: i32 = 0;
let g_ai: i32 = 0, g_bi: i32 = 0;
let g_htStart: i32 = 0, g_htLen: i32 = 0, g_htHas: i32 = 0, g_htId: i32 = 0;
let g_htMask: i32 = 0, g_nextId: i32 = 0;
// final runs
let g_fKind: i32 = 0, g_fCount: i32 = 0, g_fLen: i32 = 0;
function fpush(kind: i32, count: i32): void {
  if (count <= 0) return;
  if (g_fLen > 0 && load<i32>(g_fKind + ((g_fLen - 1) << 2)) === kind) {
    store<i32>(g_fCount + ((g_fLen - 1) << 2), load<i32>(g_fCount + ((g_fLen - 1) << 2)) + count);
  } else {
    store<i32>(g_fKind + (g_fLen << 2), kind);
    store<i32>(g_fCount + (g_fLen << 2), count);
    g_fLen++;
  }
}

// ---- Myers (exact, same rule as core.mjs / makefun-diff) ----
// Writes runs into runKind/runCount (parallel arrays), returns run count.
// a, b are id arrays; search a[a0..a1) into b[b0..b1). V rows come from the
// bump allocator and are freed before returning.
function myersRuns(
  a: i32, a0: i32, a1: i32, b: i32, b0: i32, b1: i32,
  runKind: i32, runCount: i32
): i32 {
  const N = a1 - a0;
  const M = b1 - b0;
  if (N === 0 && M === 0) return 0;
  const m0 = mark();
  const maxD = N + M;
  const vsPtr = alloc((maxD + 1) * 4);
  let x: i32 = -1;
  let y: i32 = -1;
  while (x + 1 < N && y + 1 < M && load<i32>(a + ((a0 + x + 1) << 2)) === load<i32>(b + ((b0 + y + 1) << 2))) { x++; y++; }
  const v0 = alloc(4);
  store<i32>(v0, x);
  store<i32>(vsPtr, v0);
  if (x + 1 >= N && y + 1 >= M) {
    resetTo(m0);
    if (x >= 0) { store<i32>(runKind, KEEP); store<i32>(runCount, x + 1); return 1; }
    return 0;
  }
  let D: i32 = 0;
  let K: i32 = 0;
  let found: bool = false;
  for (let d = 1; d <= N + M; d++) {
    const prev = load<i32>(vsPtr + ((d - 1) << 2));
    const cur = alloc((d + 1) * 4);
    for (let j = 0; j <= d; j++) store<i32>(cur + (j << 2), UNDEF);
    store<i32>(vsPtr + (d << 2), cur);
    for (let j = 0; j <= d; j++) {
      const k = 2 * j - d;
      const down = j - 1 >= 0 ? load<i32>(prev + ((j - 1) << 2)) : UNDEF;
      const right = j <= d - 1 ? load<i32>(prev + (j << 2)) : UNDEF;
      const canDown = down !== UNDEF && down + 1 < N;
      const canRight = right !== UNDEF && right - k < M;
      if (!canDown && !canRight) continue;
      const byDel = canDown ? down + 1 : -2;
      const byIns = canRight ? right : -2;
      let xx = byDel >= byIns ? byDel : byIns;
      let yy = xx - k;
      while (xx + 1 < N && yy + 1 < M && load<i32>(a + ((a0 + xx + 1) << 2)) === load<i32>(b + ((b0 + yy + 1) << 2))) { xx++; yy++; }
      store<i32>(cur + (j << 2), xx);
      if (xx + 1 >= N && yy + 1 >= M) { D = d; K = k; found = true; break; }
    }
    if (found) break;
  }
  const revKind = alloc((D * 2 + 2) * 4);
  const revCount = alloc((D * 2 + 2) * 4);
  let revLen: i32 = 0;
  let k = K;
  for (let d = D; d >= 1; d--) {
    const row = load<i32>(vsPtr + (d << 2));
    const j = ((k + d) / 2) | 0;
    const xx = load<i32>(row + (j << 2));
    const prev = load<i32>(vsPtr + ((d - 1) << 2));
    const down = j - 1 >= 0 ? load<i32>(prev + ((j - 1) << 2)) : UNDEF;
    const right = j <= d - 1 ? load<i32>(prev + (j << 2)) : UNDEF;
    const canDown = down !== UNDEF && down + 1 < N;
    const canRight = right !== UNDEF && right - k < M;
    const byDel = canDown ? down + 1 : -2;
    const byIns = canRight ? right : -2;
    let xMove: i32, prevK: i32, moveKind: i32;
    if (byDel >= byIns) { xMove = byDel; prevK = k - 1; moveKind = DEL; }
    else { xMove = byIns; prevK = k + 1; moveKind = INS; }
    const snake = xx - xMove;
    if (snake > 0) { store<i32>(revKind + (revLen << 2), KEEP); store<i32>(revCount + (revLen << 2), snake); revLen++; }
    store<i32>(revKind + (revLen << 2), moveKind); store<i32>(revCount + (revLen << 2), 1); revLen++;
    k = prevK;
  }
  const x0 = load<i32>(v0);
  if (x0 >= 0) { store<i32>(revKind + (revLen << 2), KEEP); store<i32>(revCount + (revLen << 2), x0 + 1); revLen++; }
  let outLen: i32 = 0;
  for (let i = revLen - 1; i >= 0; i--) {
    const kind = load<i32>(revKind + (i << 2));
    const count = load<i32>(revCount + (i << 2));
    if (outLen > 0 && load<i32>(runKind + ((outLen - 1) << 2)) === kind) {
      store<i32>(runCount + ((outLen - 1) << 2), load<i32>(runCount + ((outLen - 1) << 2)) + count);
    } else {
      store<i32>(runKind + (outLen << 2), kind);
      store<i32>(runCount + (outLen << 2), count);
      outLen++;
    }
  }
  resetTo(m0);
  return outLen;
}

// ---- line splitting (SIMD: 8 UTF-16 units per step) ----
const NL_SPLAT: v128 = i16x8.splat(10);
function countLines(textPtr: i32, textLen: i32): i32 {
  if (textLen === 0) return 0;
  let nl: i32 = 0;
  let i: i32 = 0;
  while (i + 8 <= textLen) {
    const mask = i16x8.bitmask(i16x8.eq(v128.load(textPtr + (i << 1)), NL_SPLAT));
    nl += popcnt(mask);
    i += 8;
  }
  while (i < textLen) {
    if (load<u16>(textPtr + (i << 1)) === 10) nl++;
    i++;
  }
  // lines = newlines + (1 if the text does not end with '\n')
  return nl + (load<u16>(textPtr + ((textLen - 1) << 1)) === 10 ? 0 : 1);
}
function fillLines(textPtr: i32, textLen: i32, starts: i32, lens: i32, hasArr: i32, ids: i32): void {
  let idx: i32 = 0;
  let s: i32 = 0;
  while (s < textLen) {
    // find the next '\n' at or after s (SIMD, 8 units/step)
    let e: i32 = s;
    let found: bool = false;
    while (e + 8 <= textLen) {
      const mask = i16x8.bitmask(i16x8.eq(v128.load(textPtr + (e << 1)), NL_SPLAT));
      if (mask !== 0) { e += ctz(mask); found = true; break; }
      e += 8;
    }
    let hasNL: i32;
    if (!found) {
      while (e < textLen && load<u16>(textPtr + (e << 1)) !== 10) e++;
      if (e >= textLen) {
        store<i32>(starts + (idx << 2), s);
        store<i32>(lens + (idx << 2), e - s);
        store<i32>(hasArr + (idx << 2), 0);
        store<i32>(ids + (idx << 2), intern(textPtr, s, e - s, 0));
        return;
      }
      hasNL = 1;
    } else {
      hasNL = 1;
    }
    store<i32>(starts + (idx << 2), s);
    store<i32>(lens + (idx << 2), e - s);
    store<i32>(hasArr + (idx << 2), hasNL);
    store<i32>(ids + (idx << 2), intern(textPtr, s, e - s, hasNL));
    idx++;
    s = e + 1;
  }
}

// ---- interning ----
function intern(textPtr: i32, start: i32, len: i32, hasNL: i32): i32 {
  // Sampled hash: full FNV over every char is the bottleneck (V8 hashes
  // strings natively). Hash the length, the first/last/middle words and the
  // flag instead; memcmp below is the authority for equality, so a weaker
  // hash only costs extra probes, not correctness.
  let h: u32 = 2166136261;
  const base = textPtr + (start << 1);
  if (len >= 2) { h ^= load<u16>(base); h *= 16777619; h ^= load<u16>(base + 2); h *= 16777619; }
  if (len >= 4) { h ^= load<u16>(base + ((len - 2) << 1)); h *= 16777619; h ^= load<u16>(base + ((len - 1) << 1)); h *= 16777619; }
  if (len >= 9) { h ^= load<u16>(base + ((len >> 1) << 1)); h *= 16777619; h ^= load<u16>(base + (((len >> 1) + 1) << 1)); h *= 16777619; }
  if (len === 1) { h ^= load<u16>(base); h *= 16777619; }
  h ^= (len as u32); h *= 16777619;
  h ^= (hasNL as u32); h *= 16777619;
  let idx = (h as i32) & g_htMask;
  const contentPtr = textPtr + (start << 1);
  while (true) {
    const id = load<i32>(g_htId + (idx << 2));
    if (id === -1) {
      store<i32>(g_htStart + (idx << 2), contentPtr);
      store<i32>(g_htLen + (idx << 2), len);
      store<i32>(g_htHas + (idx << 2), hasNL);
      store<i32>(g_htId + (idx << 2), g_nextId);
      g_nextId++;
      return g_nextId - 1;
    }
    if (load<i32>(g_htLen + (idx << 2)) === len && load<i32>(g_htHas + (idx << 2)) === hasNL &&
        memcmpU16(load<i32>(g_htStart + (idx << 2)), contentPtr, len) === 0) {
      return id;
    }
    idx = (idx + 1) & g_htMask;
  }
  return -1;
}

// ---- main solve ----
export function solve(oldPtr: i32, oldLen: i32, newPtr: i32, newLen: i32): i32 {
  bump = WORK_BASE;
  g_oldPtr = oldPtr; g_oldLen = oldLen; g_newPtr = newPtr; g_newLen = newLen;
  g_n = countLines(oldPtr, oldLen);
  g_m = countLines(newPtr, newLen);
  const n = g_n, m = g_m;
  g_oldStart = alloc((n > 0 ? n : 1) * 4);
  g_oldCLen = alloc((n > 0 ? n : 1) * 4);
  g_oldHas = alloc((n > 0 ? n : 1) * 4);
  g_newStart = alloc((m > 0 ? m : 1) * 4);
  g_newCLen = alloc((m > 0 ? m : 1) * 4);
  g_newHas = alloc((m > 0 ? m : 1) * 4);
  const HT_BITS: i32 = 17;
  const HT_SIZE: i32 = 1 << HT_BITS;
  g_htMask = HT_SIZE - 1;
  g_htStart = alloc(HT_SIZE * 4);
  g_htLen = alloc(HT_SIZE * 4);
  g_htHas = alloc(HT_SIZE * 4);
  g_htId = alloc(HT_SIZE * 4);
  memory.fill(g_htId, 0xFF, HT_SIZE * 4);
  g_nextId = 0;
  g_ai = alloc((n > 0 ? n : 1) * 4);
  g_bi = alloc((m > 0 ? m : 1) * 4);
  fillLines(oldPtr, oldLen, g_oldStart, g_oldCLen, g_oldHas, g_ai);
  fillLines(newPtr, newLen, g_newStart, g_newCLen, g_newHas, g_bi);
  const ai = g_ai, bi = g_bi;

  let prefix: i32 = 0;
  while (prefix < n && prefix < m && load<i32>(ai + (prefix << 2)) === load<i32>(bi + (prefix << 2))) prefix++;
  let suffix: i32 = 0;
  while (suffix < n - prefix && suffix < m - prefix &&
    load<i32>(ai + ((n - 1 - suffix) << 2)) === load<i32>(bi + ((m - 1 - suffix) << 2))) suffix++;
  const a0 = prefix, a1 = n - suffix;
  const b0 = prefix, b1 = m - suffix;
  const N = a1 - a0, M = b1 - b0;

  const RUN_CAP: i32 = 1 << 18;
  const midKind = alloc(RUN_CAP * 4);
  const midCount = alloc(RUN_CAP * 4);
  let midLen: i32 = 0;

  if (N === 0 && M === 0) {
    // nothing in the middle
  } else if (N === 0) {
    // pushMid(INS, M) — inlined
    if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === INS) {
      store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + M);
    } else {
      store<i32>(midKind + (midLen << 2), INS);
      store<i32>(midCount + (midLen << 2), M);
      midLen++;
    }
  } else if (M === 0) {
    if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === DEL) {
      store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + N);
    } else {
      store<i32>(midKind + (midLen << 2), DEL);
      store<i32>(midCount + (midLen << 2), N);
      midLen++;
    }
  } else {
    // --- LIS anchors ---
    const idCap = g_nextId > 0 ? g_nextId : 1;
    const countOld = alloc(idCap * 4);
    const countNew = alloc(idCap * 4);
    memory.fill(countOld, 0, idCap * 4);
    memory.fill(countNew, 0, idCap * 4);
    for (let i = a0; i < a1; i++) { const id = load<i32>(ai + (i << 2)); store<i32>(countOld + (id << 2), load<i32>(countOld + (id << 2)) + 1); }
    for (let j = b0; j < b1; j++) { const id = load<i32>(bi + (j << 2)); store<i32>(countNew + (id << 2), load<i32>(countNew + (id << 2)) + 1); }
    const posOld = alloc(idCap * 4);
    const posNew = alloc(idCap * 4);
    memory.fill(posOld, 0xFF, idCap * 4);
    memory.fill(posNew, 0xFF, idCap * 4);
    for (let i = a0; i < a1; i++) { const id = load<i32>(ai + (i << 2)); if (load<i32>(countOld + (id << 2)) === 1 && load<i32>(countNew + (id << 2)) === 1) store<i32>(posOld + (id << 2), i); }
    for (let j = b0; j < b1; j++) { const id = load<i32>(bi + (j << 2)); if (load<i32>(countOld + (id << 2)) === 1 && load<i32>(countNew + (id << 2)) === 1) store<i32>(posNew + (id << 2), j); }
    const pairOld = alloc((N > 0 ? N : 1) * 4);
    const pairNew = alloc((N > 0 ? N : 1) * 4);
    let pairLen: i32 = 0;
    for (let i = a0; i < a1; i++) {
      const id = load<i32>(ai + (i << 2));
      if (load<i32>(posOld + (id << 2)) === i) {
        const j = load<i32>(posNew + (id << 2));
        if (j !== -1) { store<i32>(pairOld + (pairLen << 2), i); store<i32>(pairNew + (pairLen << 2), j); pairLen++; }
      }
    }
    const tails = alloc((pairLen > 0 ? pairLen : 1) * 4);
    const tailIdx = alloc((pairLen > 0 ? pairLen : 1) * 4);
    const prevArr = alloc((pairLen > 0 ? pairLen : 1) * 4);
    let tailsLen: i32 = 0;
    for (let i = 0; i < pairLen; i++) {
      const v = load<i32>(pairNew + (i << 2));
      let lo: i32 = 0, hi: i32 = tailsLen;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (load<i32>(tails + (mid << 2)) < v) lo = mid + 1; else hi = mid; }
      const p = lo;
      store<i32>(tails + (p << 2), v);
      store<i32>(tailIdx + (p << 2), i);
      if (p === tailsLen) tailsLen++;
      store<i32>(prevArr + (i << 2), p > 0 ? load<i32>(tailIdx + ((p - 1) << 2)) : -1);
    }
    const anchOld = alloc((tailsLen > 0 ? tailsLen : 1) * 4);
    const anchNew = alloc((tailsLen > 0 ? tailsLen : 1) * 4);
    let anchLen: i32 = 0;
    if (tailsLen > 0) {
      let cur = load<i32>(tailIdx + ((tailsLen - 1) << 2));
      while (cur !== -1) {
        store<i32>(anchOld + (anchLen << 2), load<i32>(pairOld + (cur << 2)));
        store<i32>(anchNew + (anchLen << 2), load<i32>(pairNew + (cur << 2)));
        anchLen++;
        cur = load<i32>(prevArr + (cur << 2));
      }
    }
    const runOld = alloc((anchLen > 0 ? anchLen : 1) * 4);
    const runNew = alloc((anchLen > 0 ? anchLen : 1) * 4);
    const runRLen = alloc((anchLen > 0 ? anchLen : 1) * 4);
    let nruns: i32 = 0;
    for (let t = anchLen - 1; t >= 0; t--) {
      const i = load<i32>(anchOld + (t << 2));
      const j = load<i32>(anchNew + (t << 2));
      if (nruns > 0) {
        const li = load<i32>(runOld + ((nruns - 1) << 2));
        const lj = load<i32>(runNew + ((nruns - 1) << 2));
        const ll = load<i32>(runRLen + ((nruns - 1) << 2));
        if (li + ll === i && lj + ll === j) { store<i32>(runRLen + ((nruns - 1) << 2), ll + 1); continue; }
      }
      store<i32>(runOld + (nruns << 2), i);
      store<i32>(runNew + (nruns << 2), j);
      store<i32>(runRLen + (nruns << 2), 1);
      nruns++;
    }
    const keptOld = alloc((nruns > 0 ? nruns : 1) * 4);
    const keptNew = alloc((nruns > 0 ? nruns : 1) * 4);
    const keptLen = alloc((nruns > 0 ? nruns : 1) * 4);
    let nkept: i32 = 0;
    for (let t = 0; t < nruns; t++) {
      if (load<i32>(runRLen + (t << 2)) >= 4) {
        store<i32>(keptOld + (nkept << 2), load<i32>(runOld + (t << 2)));
        store<i32>(keptNew + (nkept << 2), load<i32>(runNew + (t << 2)));
        store<i32>(keptLen + (nkept << 2), load<i32>(runRLen + (t << 2)));
        nkept++;
      }
    }
    if (nkept > 0) {
      const gStart = alloc((nkept + 1) * 4);
      const gOff = alloc((nkept + 1) * 4);
      let ng: i32 = 0;
      for (let t = 0; t < nkept; t++) {
        const off = load<i32>(keptNew + (t << 2)) - load<i32>(keptOld + (t << 2));
        if (ng > 0 && abs(off - load<i32>(gOff + ((ng - 1) << 2))) <= 3) {
          store<i32>(gOff + ((ng - 1) << 2), off);
        } else {
          store<i32>(gStart + (ng << 2), t);
          store<i32>(gOff + (ng << 2), off);
          ng++;
        }
      }
      store<i32>(gStart + (ng << 2), nkept);
      const drop = alloc((nkept > 0 ? nkept : 1) * 4);
      memory.fill(drop, 0, nkept * 4);
      for (let g = 1; g < ng - 1; g++) {
        const goff = load<i32>(gOff + (g << 2));
        const prevOff = load<i32>(gOff + ((g - 1) << 2));
        const nextOff = load<i32>(gOff + ((g + 1) << 2));
        const s0 = load<i32>(gStart + (g << 2));
        const s1 = load<i32>(gStart + ((g + 1) << 2));
        const firstOld = load<i32>(keptOld + (s0 << 2));
        const lastOld = load<i32>(keptOld + ((s1 - 1) << 2));
        const lastLen = load<i32>(keptLen + ((s1 - 1) << 2));
        const span = (lastOld + lastLen) - firstOld;
        if (span <= 100 && abs(goff - prevOff) > 20 && abs(goff - nextOff) > 20) {
          for (let t = s0; t < s1; t++) store<i32>(drop + (t << 2), 1);
        }
      }
      let w: i32 = 0;
      for (let t = 0; t < nkept; t++) {
        if (load<i32>(drop + (t << 2)) === 0) {
          store<i32>(keptOld + (w << 2), load<i32>(keptOld + (t << 2)));
          store<i32>(keptNew + (w << 2), load<i32>(keptNew + (t << 2)));
          store<i32>(keptLen + (w << 2), load<i32>(keptLen + (t << 2)));
          w++;
        }
      }
      nkept = w;
    }
    // Walk kept runs, solving segments with the exact Myers.
    // doSeg is inlined here via a macro-like pattern: we use a scratch
    // run buffer (segKind/segCount) and a small inline helper through
    // direct code (see the two call sites below).
    const segKind = alloc(8192 * 4);
    const segCount = alloc(8192 * 4);
    let ci = a0, cj = b0;
    // Helper: append the Myers runs for a segment into midRuns.
    // (Implemented as a loop over the two segment sites using a flag.)
    for (let t = -1; t < nkept; t++) {
      let si: i32, sj: i32, len: i32;
      let isLast: bool = false;
      if (t === -1) {
        if (nkept === 0) { si = a1; sj = b1; len = 0; isLast = true; }
        else { si = load<i32>(keptOld); sj = load<i32>(keptNew); len = 0; }
      } else if (t === nkept - 1) {
        si = load<i32>(keptOld + (t << 2)); sj = load<i32>(keptNew + (t << 2)); len = load<i32>(keptLen + (t << 2));
      } else {
        si = load<i32>(keptOld + (t << 2)); sj = load<i32>(keptNew + (t << 2)); len = load<i32>(keptLen + (t << 2));
      }
      if (t >= 0) {
        // segment (ci,cj)->(si,sj), then KEEP len
        if (si > ci || sj > cj) {
          if (si === ci) {
            const c = sj - cj;
            if (c > 0) {
              if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === INS) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c);
              else { store<i32>(midKind + (midLen << 2), INS); store<i32>(midCount + (midLen << 2), c); midLen++; }
            }
          } else if (sj === cj) {
            const c = si - ci;
            if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === DEL) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c);
            else { store<i32>(midKind + (midLen << 2), DEL); store<i32>(midCount + (midLen << 2), c); midLen++; }
          } else if (si - ci === sj - cj) {
            let same: bool = true;
            for (let k = 0; k < si - ci; k++) {
              if (load<i32>(ai + ((ci + k) << 2)) !== load<i32>(bi + ((cj + k) << 2))) { same = false; break; }
            }
            if (same) {
              const c = si - ci;
              if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === KEEP) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c);
              else { store<i32>(midKind + (midLen << 2), KEEP); store<i32>(midCount + (midLen << 2), c); midLen++; }
            } else {
              const cnt = myersRuns(ai, ci, si, bi, cj, sj, segKind, segCount);
              for (let q = 0; q < cnt; q++) {
                const k2 = load<i32>(segKind + (q << 2)); const c2 = load<i32>(segCount + (q << 2));
                if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === k2) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c2);
                else { store<i32>(midKind + (midLen << 2), k2); store<i32>(midCount + (midLen << 2), c2); midLen++; }
              }
            }
          } else {
            const cnt = myersRuns(ai, ci, si, bi, cj, sj, segKind, segCount);
            for (let q = 0; q < cnt; q++) {
              const k2 = load<i32>(segKind + (q << 2)); const c2 = load<i32>(segCount + (q << 2));
              if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === k2) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c2);
              else { store<i32>(midKind + (midLen << 2), k2); store<i32>(midCount + (midLen << 2), c2); midLen++; }
            }
          }
        }
        // KEEP len
        if (len > 0) {
          if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === KEEP) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + len);
          else { store<i32>(midKind + (midLen << 2), KEEP); store<i32>(midCount + (midLen << 2), len); midLen++; }
        }
        ci = si + len;
        cj = sj + len;
      }
      if (t === nkept - 1 || (t === -1 && nkept === 0)) {
        // final segment (ci,cj)->(a1,b1)
        if (ci < a1 || cj < b1) {
          if (a1 === ci) {
            const c = b1 - cj;
            if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === INS) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c);
            else { store<i32>(midKind + (midLen << 2), INS); store<i32>(midCount + (midLen << 2), c); midLen++; }
          } else if (b1 === cj) {
            const c = a1 - ci;
            if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === DEL) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c);
            else { store<i32>(midKind + (midLen << 2), DEL); store<i32>(midCount + (midLen << 2), c); midLen++; }
          } else if (a1 - ci === b1 - cj) {
            let same: bool = true;
            for (let k = 0; k < a1 - ci; k++) {
              if (load<i32>(ai + ((ci + k) << 2)) !== load<i32>(bi + ((cj + k) << 2))) { same = false; break; }
            }
            if (same) {
              const c = a1 - ci;
              if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === KEEP) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c);
              else { store<i32>(midKind + (midLen << 2), KEEP); store<i32>(midCount + (midLen << 2), c); midLen++; }
            } else {
              const cnt = myersRuns(ai, ci, a1, bi, cj, b1, segKind, segCount);
              for (let q = 0; q < cnt; q++) {
                const k2 = load<i32>(segKind + (q << 2)); const c2 = load<i32>(segCount + (q << 2));
                if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === k2) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c2);
                else { store<i32>(midKind + (midLen << 2), k2); store<i32>(midCount + (midLen << 2), c2); midLen++; }
              }
            }
          } else {
            const cnt = myersRuns(ai, ci, a1, bi, cj, b1, segKind, segCount);
            for (let q = 0; q < cnt; q++) {
              const k2 = load<i32>(segKind + (q << 2)); const c2 = load<i32>(segCount + (q << 2));
              if (midLen > 0 && load<i32>(midKind + ((midLen - 1) << 2)) === k2) store<i32>(midCount + ((midLen - 1) << 2), load<i32>(midCount + ((midLen - 1) << 2)) + c2);
              else { store<i32>(midKind + (midLen << 2), k2); store<i32>(midCount + (midLen << 2), c2); midLen++; }
            }
          }
        }
      }
    }
  }
  // Merge prefix + middle + suffix into the final run list.
  g_fKind = alloc(RUN_CAP * 4);
  g_fCount = alloc(RUN_CAP * 4);
  g_fLen = 0;
  fpush(KEEP, prefix);
  for (let t = 0; t < midLen; t++) fpush(load<i32>(midKind + (t << 2)), load<i32>(midCount + (t << 2)));
  fpush(KEEP, suffix);

  // --- changes from the final runs ---
  const CH_CAP: i32 = 65536;
  const chO = alloc(CH_CAP * 4);
  const chP = alloc(CH_CAP * 4);
  const chD = alloc(CH_CAP * 4);
  const chI = alloc(CH_CAP * 4);
  let chLen: i32 = 0;
  let o: i32 = 0, p: i32 = 0, deleted: i32 = 0, inserted: i32 = 0;
  for (let t = 0; t < g_fLen; t++) {
    const kind = load<i32>(g_fKind + (t << 2));
    const count = load<i32>(g_fCount + (t << 2));
    if (kind === KEEP) { o += count; p += count; continue; }
    if (chLen === 0 || load<i32>(chO + ((chLen - 1) << 2)) + load<i32>(chD + ((chLen - 1) << 2)) !== o ||
        load<i32>(chP + ((chLen - 1) << 2)) + load<i32>(chI + ((chLen - 1) << 2)) !== p) {
      store<i32>(chO + (chLen << 2), o);
      store<i32>(chP + (chLen << 2), p);
      store<i32>(chD + (chLen << 2), 0);
      store<i32>(chI + (chLen << 2), 0);
      chLen++;
    }
    if (kind === DEL) {
      store<i32>(chD + ((chLen - 1) << 2), load<i32>(chD + ((chLen - 1) << 2)) + count);
      o += count; deleted += count;
    } else {
      store<i32>(chI + ((chLen - 1) << 2), load<i32>(chI + ((chLen - 1) << 2)) + count);
      p += count; inserted += count;
    }
  }
  // Group changes into hunks (gap <= 2*CONTEXT joins the current hunk).
  const hStart = alloc((chLen > 0 ? chLen : 1) * 4);
  const hEnd = alloc((chLen > 0 ? chLen : 1) * 4);
  let hLen: i32 = 0;
  for (let t = 0; t < chLen; t++) {
    if (hLen === 0) { store<i32>(hStart + (hLen << 2), t); store<i32>(hEnd + (hLen << 2), t); hLen++; continue; }
    const lastT = load<i32>(hEnd + ((hLen - 1) << 2));
    const gap = load<i32>(chO + (t << 2)) - (load<i32>(chO + (lastT << 2)) + load<i32>(chD + (lastT << 2)));
    if (gap <= 2 * CONTEXT) { store<i32>(hEnd + ((hLen - 1) << 2), t); }
    else { store<i32>(hStart + (hLen << 2), t); store<i32>(hEnd + (hLen << 2), t); hLen++; }
  }
  const hunks = hLen;

  // --- render ---
  const OUT_CAP: i32 = 8 << 20;
  const out = alloc(OUT_CAP);
  let wp: i32 = out;
  wp = writeAscii(wp, "makefun-diff/1 old=");
  wp = writeInt(wp, n);
  wp = writeAscii(wp, " new=");
  wp = writeInt(wp, m);
  wp = writeAscii(wp, " hunks=");
  wp = writeInt(wp, hunks);
  wp = writeAscii(wp, " deleted=");
  wp = writeInt(wp, deleted);
  wp = writeAscii(wp, " inserted=");
  wp = writeInt(wp, inserted);
  wp = writeU16(wp, 10);
  const nLast = n - 1, mLast = m - 1;
  for (let hi = 0; hi < hunks; hi++) {
    const first = load<i32>(hStart + (hi << 2));
    const last = load<i32>(hEnd + (hi << 2));
    const firstO = load<i32>(chO + (first << 2));
    const firstP = load<i32>(chP + (first << 2));
    const lastO = load<i32>(chO + (last << 2));
    const lastD = load<i32>(chD + (last << 2));
    const lastP = load<i32>(chP + (last << 2));
    const lastI = load<i32>(chI + (last << 2));
    const oldStartH = firstO - CONTEXT > 0 ? firstO - CONTEXT : 0;
    const newStartH = firstP - (firstO - oldStartH);
    const after = n - (lastO + lastD) < CONTEXT ? n - (lastO + lastD) : CONTEXT;
    const oldEndH = lastO + lastD + after;
    const newEndH = lastP + lastI + after;
    wp = writeAscii(wp, "@ ");
    wp = writeInt(wp, oldStartH + 1);
    wp = writeAscii(wp, " ");
    wp = writeInt(wp, oldEndH - oldStartH);
    wp = writeAscii(wp, " ");
    wp = writeInt(wp, newStartH + 1);
    wp = writeAscii(wp, " ");
    wp = writeInt(wp, newEndH - newStartH);
    wp = writeU16(wp, 10);
    let at: i32 = oldStartH;
    for (let ci2 = first; ci2 <= last; ci2++) {
      const cO = load<i32>(chO + (ci2 << 2));
      const cP = load<i32>(chP + (ci2 << 2));
      const cD = load<i32>(chD + (ci2 << 2));
      const cI = load<i32>(chI + (ci2 << 2));
      while (at < cO) {
        wp = writeU16(wp, 61);
        wp = copyText(wp, oldPtr + (load<i32>(g_oldStart + (at << 2)) << 1), load<i32>(g_oldCLen + (at << 2)));
        if (at === nLast && load<i32>(g_oldHas + (at << 2)) === 0) { wp = writeU16(wp, 10); wp = writeU16(wp, 37); wp = writeU16(wp, 10); }
        else wp = writeU16(wp, 10);
        at++;
      }
      for (let i = 0; i < cD; i++) {
        const k = cO + i;
        wp = writeU16(wp, 45);
        wp = copyText(wp, oldPtr + (load<i32>(g_oldStart + (k << 2)) << 1), load<i32>(g_oldCLen + (k << 2)));
        if (k === nLast && load<i32>(g_oldHas + (k << 2)) === 0) { wp = writeU16(wp, 10); wp = writeU16(wp, 37); wp = writeU16(wp, 10); }
        else wp = writeU16(wp, 10);
      }
      for (let i = 0; i < cI; i++) {
        const k = cP + i;
        wp = writeU16(wp, 43);
        wp = copyText(wp, newPtr + (load<i32>(g_newStart + (k << 2)) << 1), load<i32>(g_newCLen + (k << 2)));
        if (k === mLast && load<i32>(g_newHas + (k << 2)) === 0) { wp = writeU16(wp, 10); wp = writeU16(wp, 37); wp = writeU16(wp, 10); }
        else wp = writeU16(wp, 10);
      }
      at = cO + cD;
    }
    while (at < oldEndH) {
      wp = writeU16(wp, 61);
      wp = copyText(wp, oldPtr + (load<i32>(g_oldStart + (at << 2)) << 1), load<i32>(g_oldCLen + (at << 2)));
      if (at === nLast && load<i32>(g_oldHas + (at << 2)) === 0) { wp = writeU16(wp, 10); wp = writeU16(wp, 37); wp = writeU16(wp, 10); }
      else wp = writeU16(wp, 10);
      at++;
    }
  }
  outPtrG = out;
  outLenG = ((wp - out) / 2) | 0;
  return outLenG;
}
