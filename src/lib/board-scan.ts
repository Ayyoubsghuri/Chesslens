/**
 * Scan: a picture of a chess board (screenshot, book diagram, phone photo) -> the position.
 *
 * Uses the chessimg2pos v2 models (MIT, github.com/mdicio/chessimg2pos) with ONNX Runtime Web, on the phone:
 * a locator finds the board's four corners, then the board model reads all 64 squares and which side is
 * at the bottom. This is a port of chessimg2pos's own browser demo (web/index.html) and its legality step.
 *
 * The model files (~57 MB) are downloaded once, the first time you scan:
 * - in the app: from the APK's GitHub release into the app's own storage;
 * - on the website: from the site itself (the build puts them in /scan/) into the browser's Cache Storage.
 */
import { Capacitor } from '@capacitor/core';
import { Directory, Filesystem } from '@capacitor/filesystem';
import type * as OrtTypes from 'onnxruntime-web';
import { isNative } from '@/native';

type Ort = typeof OrtTypes;
type Session = OrtTypes.InferenceSession;

const NATIVE = isNative();
const BASE: string = (import.meta.env.VITE_SCAN_BASE as string | undefined) || (NATIVE ? '' : `${import.meta.env.BASE_URL || '/'}scan/`);
const DIR = 'scan-v1';
const CACHE = 'chesslens-scan-v1';
/** File name -> rough size (for the progress bar). */
const FILES: [string, number][] = [
  ['scan-board.onnx', 31_905_440],
  ['scan-locator.onnx', 14_540_246],
  ['scan-ort.wasm', 11_246_032],
  ['scan-ort.mjs', 24_618],
];
/** The runtime's small glue module is loaded by URL (not stored). */
const STORED = NATIVE ? FILES : FILES.filter(([n]) => n !== 'scan-ort.mjs');
export const SCAN_DOWNLOAD_MB = Math.round(STORED.reduce((s, f) => s + f[1], 0) / 1e6);

/** Scan works where its files can be fetched: the app (from its release) or the website (from /scan/). */
export const scanAvailable = () => !!BASE;

const webUrl = (name: string) => new URL(BASE + name, location.href).href;
const openCache = async () => { try { return 'caches' in window ? await caches.open(CACHE) : null; } catch { return null; } };

async function localUri(name: string): Promise<string | null> {
  try {
    const st = await Filesystem.stat({ path: `${DIR}/${name}`, directory: Directory.Data });
    return st.size > 0 ? st.uri : null;
  } catch { return null; }
}

async function have(name: string): Promise<boolean> {
  if (NATIVE) return !!(await localUri(name));
  const c = await openCache();
  if (!c) return true; // no Cache Storage: files are fetched each time
  return !!(await c.match(webUrl(name)));
}

/** True when every model file is already on this device. */
export async function scanDownloaded(): Promise<boolean> {
  for (const [n] of STORED) if (!(await have(n))) return false;
  return true;
}

/** Website: fetch one file with progress into Cache Storage. */
async function webDownload(name: string, onBytes: (b: number) => void) {
  const r = await fetch(webUrl(name), { cache: 'no-store' });
  if (!r.ok || !r.body) throw new Error(`${name}: HTTP ${r.status}`);
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onBytes(got);
  }
  const blob = new Blob(parts as BlobPart[]);
  if (blob.size < 10_000) throw new Error('The download was incomplete.');
  const c = await openCache();
  if (c) await c.put(webUrl(name), new Response(blob, { headers: { 'content-type': 'application/octet-stream' } }));
}

/** Download the model files once. `onProgress` gets 0..1. */
export async function downloadScanFiles(onProgress: (f: number) => void): Promise<void> {
  const total = STORED.reduce((s, f) => s + f[1], 0);
  let done = 0;
  if (NATIVE) { try { await Filesystem.mkdir({ path: DIR, directory: Directory.Data, recursive: true }); } catch { /* already there */ } }
  for (const [name, size] of STORED) {
    if (await have(name)) { done += size; onProgress(done / total); continue; }
    if (!NATIVE) {
      await webDownload(name, (b) => onProgress((done + Math.min(size, b)) / total));
      done += size;
      onProgress(done / total);
      continue;
    }
    const part = `${DIR}/${name}.part`;
    const h = await Filesystem.addListener('progress', (p) => {
      if (p.url.endsWith(name)) onProgress((done + Math.min(size, p.bytes)) / total);
    });
    try {
      await Filesystem.downloadFile({ url: BASE + name, path: part, directory: Directory.Data, recursive: true, progress: true });
      const st = await Filesystem.stat({ path: part, directory: Directory.Data });
      // a GitHub error page instead of the file
      if (st.size < Math.min(size / 2, 10_000)) throw new Error('The download was incomplete. Check your internet and try again.');
      await Filesystem.rename({ from: part, to: `${DIR}/${name}`, directory: Directory.Data, toDirectory: Directory.Data });
    } catch (e) {
      try { await Filesystem.deleteFile({ path: part, directory: Directory.Data }); } catch { /* ignore */ }
      throw e;
    } finally {
      void h.remove();
    }
    done += size;
    onProgress(done / total);
  }
}

/** Where the page can load a file from: the downloaded copy in the app, or the site. */
async function fileUrl(name: string): Promise<string> {
  if (!NATIVE) return webUrl(name);
  const uri = await localUri(name);
  if (!uri) throw new Error('Scan files are missing.');
  return new URL(Capacitor.convertFileSrc(uri), location.href).href;
}

async function fileBytes(name: string): Promise<ArrayBuffer> {
  if (!NATIVE) {
    const c = await openCache();
    const hit = c ? await c.match(webUrl(name)) : undefined;
    if (hit) return hit.arrayBuffer();
  }
  const r = await fetch(await fileUrl(name));
  if (!r.ok) throw new Error(`Could not load ${name} (${r.status})`);
  return r.arrayBuffer();
}

let runtimeP: Promise<Ort> | null = null;
function runtime() {
  if (!runtimeP) {
    runtimeP = (async () => {
      const ort = await import('onnxruntime-web/wasm');
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.wasmBinary = await fileBytes('scan-ort.wasm');
      // the runtime's glue module; it needs a real URL (it resolves paths against its own address)
      ort.env.wasm.wasmPaths = { mjs: await fileUrl('scan-ort.mjs') } as any;
      return ort as unknown as Ort;
    })();
    runtimeP.catch(() => { runtimeP = null; });
  }
  return runtimeP;
}

/**
 * The app keeps both models loaded between scans. The website (iPhone home-screen apps have little memory)
 * loads one model at a time and frees it right after: slower, but needs about a third less memory.
 */
const KEEP = NATIVE;
const kept: Partial<Record<'board' | 'loc', Promise<Session>>> = {};

async function useModel<T>(kind: 'board' | 'loc', fn: (ort: Ort, s: Session) => Promise<T>): Promise<T> {
  const ort = await runtime();
  const file = kind === 'board' ? 'scan-board.onnx' : 'scan-locator.onnx';
  if (KEEP) {
    if (!kept[kind]) {
      kept[kind] = (async () => ort.InferenceSession.create(await fileBytes(file)))();
      kept[kind]!.catch(() => { delete kept[kind]; });
    }
    return fn(ort, await kept[kind]!);
  }
  const s = await ort.InferenceSession.create(await fileBytes(file));
  try { return await fn(ort, s); } finally { await s.release().catch(() => {}); }
}

/** Free the models' memory (they load again on the next scan). */
export async function releaseScanner() {
  for (const k of ['board', 'loc'] as const) {
    const p = kept[k];
    delete kept[k];
    if (p) { try { await (await p).release(); } catch { /* ignore */ } }
  }
}

// ---- image helpers (mirror of chessimg2pos/v2/preprocess.py) ----

const BOARD = 256, LOC = 320;
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
export const CLASSES = '1KQRBNPkqrbnp';
type Img = HTMLCanvasElement | ImageBitmap;
type Quad = [number, number][];

function canvasOf(size: number) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.imageSmoothingQuality = 'high';
  g.fillStyle = '#000';
  g.fillRect(0, 0, size, size);
  return c;
}

function toTensor(ort: Ort, canvas: HTMLCanvasElement, size: number) {
  const d = canvas.getContext('2d')!.getImageData(0, 0, size, size).data;
  const n = size * size, out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[c * n + i] = (d[4 * i + c] / 255 - MEAN[c]) / STD[c];
  return new ort.Tensor('float32', out, [1, 3, size, size]);
}

/** Draw source rect [x0,y0,x1,y1] into a size x size canvas; parts outside the image stay black. */
function cropTo(img: Img, box: number[], size: number) {
  const c = canvasOf(size), g = c.getContext('2d')!;
  const [x0, y0, x1, y1] = box, sx = size / (x1 - x0), sy = size / (y1 - y0);
  const cx0 = Math.max(0, x0), cy0 = Math.max(0, y0), cx1 = Math.min(img.width, x1), cy1 = Math.min(img.height, y1);
  if (cx1 > cx0 && cy1 > cy0) g.drawImage(img, cx0, cy0, cx1 - cx0, cy1 - cy0, (cx0 - x0) * sx, (cy0 - y0) * sy, (cx1 - cx0) * sx, (cy1 - cy0) * sy);
  return c;
}

const bbox = (q: Quad) => [Math.min(...q.map((p) => p[0])), Math.min(...q.map((p) => p[1])), Math.max(...q.map((p) => p[0])), Math.max(...q.map((p) => p[1]))];

async function locOnce(ort: Ort, loc: Session, img: Img, region: number[]): Promise<Quad> {
  const [rx0, ry0, rx1, ry1] = region, w = rx1 - rx0, h = ry1 - ry0, side = Math.max(w, h);
  const c = cropTo(img, [rx0, ry0, rx0 + side, ry0 + side], LOC);
  const g = c.getContext('2d')!;
  g.fillStyle = '#000'; // black padding right/bottom, like the Python letterbox
  g.fillRect((w / side) * LOC, 0, LOC, LOC);
  g.fillRect(0, (h / side) * LOC, LOC, LOC);
  const r = await loc.run({ image: toTensor(ort, c, LOC) });
  const v = Array.from(r.box.data as Float32Array).map((x) => x * side);
  const q: Quad = v.length === 4 ? [[v[0], v[1]], [v[2], v[1]], [v[2], v[3]], [v[0], v[3]]] : [[v[0], v[1]], [v[2], v[3]], [v[4], v[5]], [v[6], v[7]]];
  return q.map(([x, y]) => [x + rx0, y + ry0]);
}

async function locate(ort: Ort, loc: Session, img: Img): Promise<Quad> {
  const W = img.width, H = img.height;
  const b = bbox(await locOnce(ort, loc, img, [0, 0, W, H]));
  const bw = b[2] - b[0], bh = b[3] - b[1];
  let r = [Math.max(0, Math.floor(b[0] - 0.1 * bw)), Math.max(0, Math.floor(b[1] - 0.1 * bh)), Math.min(W, Math.floor(b[2] + 0.1 * bw)), Math.min(H, Math.floor(b[3] + 0.1 * bh))];
  if (r[2] - r[0] < 32 || r[3] - r[1] < 32) r = [0, 0, W, H];
  return locOnce(ort, loc, img, r);
}

function axisAligned(q: Quad, tol = 0.006) {
  const [x0, y0, x1, y1] = bbox(q), side = Math.max(x1 - x0, y1 - y0, 1e-6);
  const rect = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  return q.every((p, i) => Math.abs(p[0] - rect[i][0]) / side <= tol && Math.abs(p[1] - rect[i][1]) / side <= tol);
}

function solve(A: number[][], b: number[]) {
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let m = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[m][i])) m = r;
    [A[i], A[m]] = [A[m], A[i]];
    [b[i], b[m]] = [b[m], b[i]];
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / A[i][i];
      for (let c = i; c < n; c++) A[r][c] -= f * A[i][c];
      b[r] -= f * b[i];
    }
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c];
    x[i] = s / A[i][i];
  }
  return x as number[];
}

/** Perspective-warp the quad (TL, TR, BR, BL) into a size x size square (photos). */
function warpTo(img: Img, q: Quad, size: number) {
  const sides = q.map((p, i) => Math.hypot(p[0] - q[(i + 1) % 4][0], p[1] - q[(i + 1) % 4][1]));
  const f = Math.max(1, Math.min(...sides) / (1.5 * size));
  const sw = Math.max(1, Math.round(img.width / f)), sh = Math.max(1, Math.round(img.height / f));
  const src = document.createElement('canvas');
  src.width = sw; src.height = sh;
  const sg = src.getContext('2d', { willReadFrequently: true })!;
  sg.imageSmoothingQuality = 'high';
  sg.drawImage(img, 0, 0, sw, sh);
  const sd = sg.getImageData(0, 0, sw, sh).data;
  const qs = q.map(([x, y]) => [x / f, y / f]), dst = [[0, 0], [size, 0], [size, size], [0, size]];
  const A: number[][] = [], b: number[] = [];
  dst.forEach(([u, v], i) => {
    const [x, y] = qs[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  });
  const [a0, a1, a2, a3, a4, a5, a6, a7] = solve(A, b);
  const out = canvasOf(size), og = out.getContext('2d')!, od = og.createImageData(size, size);
  for (let v = 0; v < size; v++) for (let u = 0; u < size; u++) {
    const uu = u + 0.5, vv = v + 0.5, w = a6 * uu + a7 * vv + 1;
    const x = (a0 * uu + a1 * vv + a2) / w - 0.5, y = (a3 * uu + a4 * vv + a5) / w - 0.5;
    const o = 4 * (v * size + u);
    od.data[o + 3] = 255;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    if (x0 < 0 || y0 < 0 || x0 + 1 >= sw || y0 + 1 >= sh) continue;
    for (let c = 0; c < 3; c++) {
      const i00 = 4 * (y0 * sw + x0) + c, i10 = i00 + 4, i01 = i00 + 4 * sw, i11 = i01 + 4;
      od.data[o + c] = (sd[i00] * (1 - fx) + sd[i10] * fx) * (1 - fy) + (sd[i01] * (1 - fx) + sd[i11] * fx) * fy;
    }
  }
  og.putImageData(od, 0, 0);
  return out;
}

function softmax(a: ArrayLike<number>, off: number, n: number) {
  let m = -1e9;
  for (let i = 0; i < n; i++) m = Math.max(m, a[off + i]);
  let s = 0;
  const o: number[] = new Array(n);
  for (let i = 0; i < n; i++) { o[i] = Math.exp(a[off + i] - m); s += o[i]; }
  return o.map((v) => v / s);
}

/** Legality step (mirror of chessimg2pos/v2/legality.py): fixes impossible boards, only on unsure squares. */
function fix(P: number[][], lock = 0.97) {
  const idx = P.map((p) => p.indexOf(Math.max(...p)));
  const K = 1, k = 7, PW = 6, PB = 12;
  const demote = (sq: number, banned: number[]) => {
    if (P[sq][idx[sq]] >= lock) return;
    const order = [...P[sq].keys()].sort((a, b) => P[sq][b] - P[sq][a]);
    for (const c of order) if (!banned.includes(c)) { idx[sq] = c; return; }
  };
  for (const sq of [...Array(8).keys(), ...Array.from({ length: 8 }, (_, i) => 56 + i)]) if (idx[sq] === PW || idx[sq] === PB) demote(sq, [PW, PB]);
  for (const king of [K, k]) {
    const sqs = idx.map((c, s) => (c === king ? s : -1)).filter((s) => s >= 0);
    if (sqs.length > 1) { sqs.sort((a, b) => P[b][king] - P[a][king]); sqs.slice(1).forEach((s) => demote(s, [king])); }
  }
  [[1, 2, 3, 4, 5, 6], [7, 8, 9, 10, 11, 12]].forEach((side, i) => {
    const pawn = i ? PB : PW;
    const pawns = idx.map((c, s) => (c === pawn ? s : -1)).filter((s) => s >= 0).sort((a, b) => P[a][pawn] - P[b][pawn]);
    pawns.slice(0, Math.max(0, pawns.length - 8)).forEach((s) => demote(s, [pawn]));
    const pcs = idx.map((c, s) => (side.includes(c) ? s : -1)).filter((s) => s >= 0).sort((a, b) => P[a][idx[a]] - P[b][idx[b]]);
    pcs.slice(0, Math.max(0, pcs.length - 16)).forEach((s) => demote(s, side));
  });
  return idx;
}

export interface ScanResult {
  /** 64 chars from a8 to h1 (White's view), '1' = empty. */
  squares: string[];
  /** Black was at the bottom of the picture. */
  blackBottom: boolean;
  /** How sure the model is about its least certain square (0..1). */
  confidence: number;
  /** Squares (a8..h1 index) the model was unsure about. */
  unsure: number[];
  ms: number;
}

/** Turn a File (photo or screenshot) into an image the scanner can read, upright from its EXIF orientation. */
export async function loadImage(file: Blob): Promise<ImageBitmap> {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions); } catch { return createImageBitmap(file); }
}

export async function scanBoard(img: Img): Promise<ScanResult> {
  const t0 = performance.now();
  const q = await useModel('loc', (ort, loc) => locate(ort, loc, img));
  const input = axisAligned(q) ? cropTo(img, bbox(q), BOARD) : warpTo(img, q, BOARD);
  const [sq, orient] = await useModel('board', async (ort, board) => {
    const r = await board.run({ board: toTensor(ort, input, BOARD) });
    return [Float32Array.from(r.squares.data as Float32Array), Float32Array.from(r.orientation.data as Float32Array)] as const;
  });
  const or = softmax(orient, 0, 2);
  const P: number[][] = [];
  for (let i = 0; i < 64; i++) P.push(softmax(sq, i * 13, 13));
  const idx = fix(P);
  const blackBottom = or[1] > 0.5;
  let drawn = idx.map((i) => CLASSES[i]);
  let probs = idx.map((c, i) => P[i][c]);
  if (blackBottom) { drawn = drawn.slice().reverse(); probs = probs.slice().reverse(); }
  const unsure = probs.map((p, i) => (p < 0.8 ? i : -1)).filter((i) => i >= 0);
  return { squares: drawn, blackBottom, confidence: Math.min(...probs), unsure, ms: performance.now() - t0 };
}

/** FEN piece placement from 64 squares (a8..h1). */
export function placementOf(squares: string[]) {
  const rows: string[] = [];
  for (let r = 0; r < 8; r++) rows.push(squares.slice(r * 8, r * 8 + 8).join('').replace(/1{1,8}/g, (m) => String(m.length)));
  return rows.join('/');
}

/** Castling rights the picture allows: king and rook still on their starting squares. */
export function castlingOf(squares: string[]) {
  const at = (sq: string) => squares[(8 - Number(sq[1])) * 8 + (sq.charCodeAt(0) - 97)];
  let c = '';
  if (at('e1') === 'K') { if (at('h1') === 'R') c += 'K'; if (at('a1') === 'R') c += 'Q'; }
  if (at('e8') === 'k') { if (at('h8') === 'r') c += 'k'; if (at('a8') === 'r') c += 'q'; }
  return c || '-';
}
