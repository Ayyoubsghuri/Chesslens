/**
 * Website as an offline app: the service worker (vite-plugin-pwa) saves the app itself on the first visit.
 * These are the big optional files, saved the first time they are used, or all at once with saveAllOffline():
 * the puzzle database and the board-scan reader (the Maia rating model is left out: it isn't needed offline).
 * They go into the same caches the service worker reads from, so they work offline afterwards.
 */
import { downloadScanFiles, scanDownloaded, SCAN_DOWNLOAD_MB } from '@/lib/board-scan';
import { isNative } from '@/native';

const BIG = 'chesslens-big-files';

interface Item { url: string; cache: string; mb: number; cors: boolean }
const ITEMS: Item[] = [
  { url: '/puzzles.csv', cache: BIG, mb: 74, cors: true },
];
export const OFFLINE_TOTAL_MB = Math.round(ITEMS.reduce((s, i) => s + i.mb, 0) + SCAN_DOWNLOAD_MB);

export const offlineSupported = () => !isNative() && typeof window !== 'undefined' && 'caches' in window && 'serviceWorker' in navigator;

const abs = (u: string) => new URL(u, location.href).href;

/** Earlier versions also saved the Maia model and its runtime: free that space. */
async function dropMaia() {
  try {
    const big = await caches.open(BIG);
    for (const k of await big.keys()) if (new URL(k.url).pathname.startsWith('/models/')) await big.delete(k);
    const cdn = await caches.open('chesslens-cdn');
    for (const k of await cdn.keys()) if (k.url.includes('onnxruntime-web')) await cdn.delete(k);
  } catch { /* ignore */ }
}

/** True when every big file is saved on this device. */
export async function allSavedOffline(): Promise<boolean> {
  if (!offlineSupported()) return false;
  await dropMaia();
  for (const it of ITEMS) {
    const c = await caches.open(it.cache);
    if (!(await c.match(abs(it.url)))) return false;
  }
  return scanDownloaded();
}

/** Download and save every big file. `onProgress` gets 0..1. */
export async function saveAllOffline(onProgress: (f: number) => void): Promise<void> {
  const total = OFFLINE_TOTAL_MB;
  let doneMb = 0;
  for (const it of ITEMS) {
    const c = await caches.open(it.cache);
    if (await c.match(abs(it.url))) { doneMb += it.mb; onProgress(doneMb / total); continue; }
    const r = await fetch(abs(it.url), { mode: it.cors ? 'cors' : 'no-cors', cache: 'no-store' });
    if (!r.ok || !r.body) throw new Error(`${it.url}: HTTP ${r.status}`);
    const reader = r.body.getReader();
    const parts: Uint8Array[] = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      onProgress((doneMb + Math.min(it.mb, got / 1e6)) / total);
    }
    const type = r.headers.get('content-type') || 'application/octet-stream';
    await c.put(abs(it.url), new Response(new Blob(parts as BlobPart[], { type }), { headers: { 'content-type': type } }));
    doneMb += it.mb;
    onProgress(doneMb / total);
  }
  await downloadScanFiles((f) => onProgress((doneMb + f * SCAN_DOWNLOAD_MB) / total));
  onProgress(1);
  // ask the browser to keep these files (not clear them when space runs low)
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
}
