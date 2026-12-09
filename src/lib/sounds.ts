/**
 * sounds.ts — chess sounds made with Web Audio (no sound files): move, capture, castle, check, checkmate,
 * promotion and a "brilliant" shimmer. The same recipes play live in the app and are mixed into game videos
 * (they work on any BaseAudioContext, including an OfflineAudioContext).
 */
import { Chess } from 'chess.js';
import { loadSettings } from './storage';

export type SoundKind = 'move' | 'capture' | 'castle' | 'check' | 'mate' | 'promote' | 'brilliant' | 'blunder';

const noiseCache = new WeakMap<BaseAudioContext, AudioBuffer>();
function noise(ctx: BaseAudioContext): AudioBuffer {
  let b = noiseCache.get(ctx);
  if (!b) {
    b = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 1.5), ctx.sampleRate);
    const d = b.getChannelData(0);
    let seed = 12345;
    for (let i = 0; i < d.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; d[i] = (seed / 0x3fffffff) - 1; }
    noiseCache.set(ctx, b);
  }
  return b;
}




/**
 * A wooden tap: a few tuned partials that ring for a few milliseconds, plus a tiny click.
 * `parts` = [frequency Hz, level, decay time-constant s]. This is what makes a piece sound like wood on a board.
 */
function tap(ctx: BaseAudioContext, out: AudioNode, t: number, parts: [number, number, number][], clickLvl: number, clickFreq: number, pitch = 1, level = 1) {
  // a gentle low-pass takes the edge off (no hard top end)
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass'; lp.frequency.value = 4500; lp.Q.value = 0.5;
  lp.connect(out);
  for (const [f, lvl, tau] of parts) {
    const o = ctx.createOscillator();
    o.type = 'sine';
    o.frequency.value = f * pitch;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(lvl * level, t + 0.0012);
    g.gain.setTargetAtTime(0, t + 0.0012, tau);
    o.connect(g).connect(lp);
    o.start(t); o.stop(t + 0.0012 + tau * 9);
    // the board's quiet ring after the hit
    if (tau < 0.012) {
      const r = ctx.createOscillator();
      r.type = 'sine'; r.frequency.value = f * pitch * 0.997;
      const rg = ctx.createGain();
      rg.gain.setValueAtTime(0, t);
      rg.gain.linearRampToValueAtTime(lvl * level * 0.035, t + 0.003);
      rg.gain.setTargetAtTime(0, t + 0.003, 0.028);
      r.connect(rg).connect(lp);
      r.start(t); r.stop(t + 0.25);
    }
  }
  if (clickLvl > 0) {
    const src = ctx.createBufferSource();
    src.buffer = noise(ctx);
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass'; f.frequency.value = clickFreq; f.Q.value = 0.9;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(clickLvl, t + 0.0004);
    g.gain.setTargetAtTime(0, t + 0.0004, 0.0012);
    src.connect(f).connect(g).connect(lp);
    src.start(t, Math.random() * 0.5); src.stop(t + 0.015);
  }
}

// Partial sets: [frequency Hz, level dB, decay time-constant s]. Many close partials plus a low body (~150 Hz)
// make a smooth, soft "thock"; a few pure tones alone sound thin and harsh.
type P = [number, number, number];
const db = (parts: P[], scale: number): [number, number, number][] => parts.map(([f, d, tau]) => [f, scale * Math.pow(10, d / 20), tau]);
const MOVE = db([[152, -19, 0.006], [445, 0, 0.0045], [515, -4, 0.004], [632, -6, 0.0035], [703, -5, 0.0035], [808, -7, 0.003], [925, 0, 0.0035], [996, -6, 0.003], [1300, -7, 0.0025]], 0.34);
const CAPTURE = db([[152, -20, 0.006], [457, -9, 0.005], [597, -7, 0.005], [808, -5, 0.0045], [878, -5, 0.0045], [996, -4, 0.0045], [1136, -4, 0.004], [1289, 0, 0.0045], [1359, -2, 0.004], [1441, 0, 0.0045], [2100, -10, 0.0025]], 0.26);
const CHECK = db([[160, -24, 0.005], [480, -4, 0.0035], [560, -8, 0.003], [875, 0, 0.0035], [938, -2, 0.0035], [1038, -3, 0.003], [1300, -4, 0.003], [1750, -6, 0.0025], [2700, -14, 0.0015]], 0.34);
const NOTIFY: [number, number, number][] = [[392, 0.3, 0.035], [784, 0.06, 0.018], [196, 0.08, 0.04]];

/** Schedules one sound at time `t` (seconds, on ctx's clock) into `out`. `vol` scales it. */
export function scheduleSound(ctx: BaseAudioContext, out: AudioNode, kind: SoundKind, t: number, vol = 1) {
  const g = ctx.createGain();
  g.gain.value = vol;
  g.connect(out);
  const vary = 0.97 + Math.random() * 0.06; // no two taps exactly alike
  switch (kind) {
    case 'move':
      tap(ctx, g, t, MOVE, 0.05, 1400, vary);
      tap(ctx, g, t + 0.005, MOVE, 0, 0, vary * 1.01, 0.4); // the piece settling
      break;
    case 'castle':
      tap(ctx, g, t, MOVE, 0.05, 1400, vary);
      tap(ctx, g, t + 0.005, MOVE, 0, 0, vary * 1.01, 0.4);
      tap(ctx, g, t + 0.072, MOVE, 0.05, 1500, vary * 1.04);
      tap(ctx, g, t + 0.077, MOVE, 0, 0, vary * 1.05, 0.4);
      break;
    case 'capture':
      // a light first knock, the main one 7 ms later (one piece knocking the other off)
      tap(ctx, g, t, CAPTURE, 0.04, 2000, vary * 0.98, 0.35);
      tap(ctx, g, t + 0.007, CAPTURE, 0.08, 2200, vary);
      break;
    case 'check':
      tap(ctx, g, t, CHECK, 0.08, 2600, vary);
      tap(ctx, g, t + 0.005, CHECK, 0, 0, vary * 1.01, 0.35);
      break;
    case 'promote':
      tap(ctx, g, t, MOVE, 0.05, 1400, vary);
      tap(ctx, g, t + 0.09, [[1175, 0.18, 0.04], [1568, 0.12, 0.04]], 0, 0);
      break;
    case 'mate':
      // the final tap, then a soft two-note "game over"
      tap(ctx, g, t, CAPTURE, 0.04, 2000, vary * 0.98, 0.35);
      tap(ctx, g, t + 0.007, CAPTURE, 0.08, 2200, vary);
      tap(ctx, g, t + 0.05, CHECK, 0.05, 2600, vary);
      tap(ctx, g, t + 0.17, NOTIFY, 0, 0);
      tap(ctx, g, t + 0.31, NOTIFY, 0, 0, 1.335);
      break;
    case 'brilliant':
      [1047, 1319, 1568, 2093].forEach((f, i) => tap(ctx, g, t + i * 0.06, [[f, 0.14, 0.09]], 0, 0));
      break;
    case 'blunder':
      tap(ctx, g, t, [[311, 0.35, 0.05], [233, 0.25, 0.06]], 0, 0);
      tap(ctx, g, t + 0.15, [[233, 0.35, 0.08], [185, 0.25, 0.09]], 0, 0);
      break;
  }
}

/** Which sound a move makes: from its position before and its SAN. */
export function soundForMove(fenBefore: string, san: string): SoundKind {
  if (san.includes('#')) return 'mate';
  if (san.includes('+')) return 'check';
  if (san.includes('=')) return 'promote';
  if (san.startsWith('O-O')) return 'castle';
  if (san.includes('x')) return 'capture';
  void fenBefore;
  return 'move';
}

/* ───────────────────────── live playback (app) ───────────────────────── */

let live: AudioContext | null = null;
function liveCtx(): AudioContext | null {
  try {
    const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AC) return null;
    live ??= new AC();
    if (live!.state === 'suspended') void live!.resume();
    return live;
  } catch { return null; }
}

/** Settings → "Move sounds" (on unless turned off). */
export function soundsOn(): boolean {
  try { return (loadSettings() as any).moveSounds !== false; } catch { return true; }
}

export function playSound(kind: SoundKind) {
  if (!soundsOn()) return;
  const ctx = liveCtx();
  if (!ctx) return;
  try { scheduleSound(ctx, ctx.destination, kind, ctx.currentTime + 0.005, 0.75); } catch { /* no sound */ }
}

/**
 * Plays the sound for going from one position to the next on a board (one move apart).
 * Works it out from the two placements: a piece fewer = capture, mate/check from the new position.
 */
let lastPlace: string | null = null;
export function soundForPositions(prevFen: string | null, fen: string) {
  const place = fen.split(' ')[0];
  if (!prevFen || place === lastPlace) { lastPlace = place; return; }
  const prevPlace = prevFen.split(' ')[0];
  lastPlace = place;
  if (prevPlace === place) return;
  const count = (p: string) => (p.match(/[a-z]/gi) || []).length;
  let kind: SoundKind = count(place) < count(prevPlace) ? 'capture' : 'move';
  try {
    const c = new Chess(fen);
    if (c.isCheckmate()) kind = 'mate';
    else if (c.inCheck()) kind = 'check';
  } catch { /* variant positions: keep move/capture */ }
  if ((place.match(/k/gi) ?? []).length < 2) kind = 'mate'; // a king was taken (Secret Drawbacks)
  // castling: king moved two files
  if (kind === 'move') {
    const kings = (p: string) => p.split('/').map((r) => r.replace(/\d/g, (n) => '.'.repeat(Number(n))));
    const a = kings(prevPlace), b = kings(place);
    for (const row of [0, 7]) {
      const ka = a[row]?.search(/[Kk]/), kb = b[row]?.search(/[Kk]/);
      if (ka != null && kb != null && ka >= 0 && kb >= 0 && Math.abs(ka - kb) === 2) kind = 'castle';
    }
  }
  playSound(kind);
}
