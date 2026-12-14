/**
 * native.ts — Android (Capacitor) polish. Does nothing in a normal browser.
 * Plugins are reached through registerPlugin(name), which talks to the native side by name.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

type Plugin = Record<string, (...a: any[]) => any>;

export const isNative = () => { try { return Capacitor.isNativePlatform(); } catch { return false; } };
const cache: Record<string, Plugin> = {};
const plugin = (name: string): Plugin | undefined => {
  if (!isNative()) return undefined;
  try { return (cache[name] ??= registerPlugin<Plugin>(name)); } catch { return undefined; }
};

/** Let the page draw under the status bar / gesture bar (safe-area insets then keep content clear). */
function allowEdgeToEdge() {
  const meta = document.querySelector('meta[name="viewport"]');
  const base = 'width=device-width, initial-scale=1.0, viewport-fit=cover';
  if (meta) meta.setAttribute('content', base); else {
    const m = document.createElement('meta'); m.name = 'viewport'; m.content = base; document.head.appendChild(m);
  }
}

function rgbToHex(c: string): string | null {
  const m = c.match(/\d+/g);
  if (!m || m.length < 3) return null;
  return '#' + m.slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('');
}

export function initNative() {
  allowEdgeToEdge();
  if (!isNative()) return;
  document.documentElement.classList.add('native');
  const bar = plugin('StatusBar');
  // Paint the status bar the same colour as the page, whatever the theme is.
  const bg = rgbToHex(getComputedStyle(document.body).backgroundColor);
  try { bar?.setStyle({ style: 'DARK' }); bar?.setOverlaysWebView?.({ overlay: false }); if (bg) bar?.setBackgroundColor({ color: bg }); } catch { /* optional */ }
  try { plugin('SplashScreen')?.hide({ fadeOutDuration: 250 }); } catch { /* optional */ }
}

/** Android back button: close things first, go up a level next, exit only from the top. */
export function onBackButton(handler: () => boolean): () => void {
  const app = plugin('App');
  if (!app) return () => {};
  let handle: { remove?: () => void } | undefined;
  Promise.resolve(app.addListener('backButton', () => {
    if (!handler()) { try { app.exitApp(); } catch { /* ignore */ } }
  })).then((h: any) => { handle = h; });
  return () => { try { handle?.remove?.(); } catch { /* ignore */ } };
}

export function haptic() {
  try { plugin('Haptics')?.impact({ style: 'LIGHT' }); } catch { /* optional */ }
}

/** Checkmate (or the king taken in a variant): a strong buzz, then two heavy taps. Android app only. */
export function hapticCheckmate() {
  // also announced as an event (handy for tests, or a future sound effect)
  try { window.dispatchEvent(new CustomEvent('chesslens:checkmate')); } catch { /* ignore */ }
  const h = plugin('Haptics');
  if (!h) return;
  try {
    h.vibrate({ duration: 380 });
    window.setTimeout(() => { try { h.impact({ style: 'HEAVY' }); } catch { /* optional */ } }, 520);
    window.setTimeout(() => { try { h.impact({ style: 'HEAVY' }); } catch { /* optional */ } }, 700);
  } catch { /* optional */ }
}

/** Calls `cb` every time the app comes back to the foreground (and `cb` is also safe to call at launch). */
export function onAppForeground(cb: () => void): () => void {
  const app = plugin('App');
  if (!app) return () => {};
  let handle: { remove?: () => void } | undefined;
  Promise.resolve(app.addListener('appStateChange', (s: { isActive: boolean }) => { if (s?.isActive) cb(); }))
    .then((h: any) => { handle = h; });
  return () => { try { handle?.remove?.(); } catch { /* ignore */ } };
}

/** Text currently on the clipboard ('' when empty or not allowed). Uses the Capacitor Clipboard plugin, then the web API. */
export async function readClipboardText(): Promise<string> {
  try {
    const r = await plugin('Clipboard')?.read();
    if (r?.value) return String(r.value);
  } catch { /* plugin missing or empty */ }
  try { return (await navigator.clipboard.readText()) || ''; } catch { return ''; }
}

/**
 * Text (or a .pgn file's text) sent to the app from Android's Share sheet, e.g. Chess.com -> Share -> ChessLens.
 * `cb` also receives text that arrived before the page was ready (cold start).
 */
export function onSharedText(cb: (text: string) => void): () => void {
  const p = plugin('SharedText');
  if (!p) return () => {};
  let handle: { remove?: () => void } | undefined;
  Promise.resolve(p.addListener('sharedText', (e: { text?: string }) => { if (e?.text) cb(String(e.text)); }))
    .then((h: any) => { handle = h; }).catch(() => {});
  Promise.resolve(p.getPending?.()).then((r: { text?: string } | undefined) => { if (r?.text) cb(String(r.text)); }).catch(() => {});
  return () => { try { handle?.remove?.(); } catch { /* ignore */ } };
}

/**
 * Boards report every position they show. The app buzzes when a checkmate position appears that was not the one on
 * screen just before (stepping onto the mating move, or playing it), not again while it stays on screen. Kept here,
 * outside the board components, because boards are rebuilt when the end-of-game animation starts.
 */
let lastMate: string | null = null;
export function noteMatePosition(placement: string, isMate: boolean) {
  if (!isMate) { lastMate = null; return; }
  if (placement === lastMate) return;
  lastMate = placement;
  hapticCheckmate();
}

/* ───────────── saving / sharing a file (game videos) ───────────── */

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] ?? '');
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

export interface SavedFile { where: string; uri: string | null }

/**
 * App: writes the file to the phone — Movies/ChessLens (shows in the gallery), else Documents/ChessLens,
 * else the app's cache — and returns where it went. Browser: downloads it.
 */
export async function saveFile(blob: Blob, name: string): Promise<SavedFile> {
  const fs = plugin('Filesystem');
  if (!fs) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    return { where: 'Downloads', uri: null };
  }
  // Written in small pieces: one huge base64 string for a long video can run the app out of memory and crash it.
  const PIECE = 3 * 256 * 1024; // a multiple of 3 bytes, so each piece is valid base64 on its own
  const spots: [string, string, string][] = [
    ['EXTERNAL_STORAGE', `Movies/ChessLens/${name}`, 'Gallery · Movies/ChessLens'],
    ['DOCUMENTS', `ChessLens/${name}`, 'Documents/ChessLens'],
    ['CACHE', name, 'the app (use Share to keep it)'],
  ];
  let lastErr: unknown = null;
  for (const [directory, path, where] of spots) {
    try {
      const r = await fs.writeFile({ path, data: await blobToBase64(blob.slice(0, PIECE)), directory, recursive: true });
      for (let off = PIECE; off < blob.size; off += PIECE) {
        await fs.appendFile({ path, data: await blobToBase64(blob.slice(off, off + PIECE)), directory });
      }
      return { where, uri: r?.uri ?? null };
    } catch (e) { lastErr = e; }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Could not save the file.');
}

/** App: opens Android's share sheet for a saved file (WhatsApp, Instagram, Drive...). */
export async function shareFile(uri: string, title: string): Promise<boolean> {
  const share = plugin('Share');
  if (!share) return false;
  try { await share.share({ title, dialogTitle: title, files: [uri] }); return true; } catch {
    try { await share.share({ title, dialogTitle: title, url: uri }); return true; } catch { return false; }
  }
}
