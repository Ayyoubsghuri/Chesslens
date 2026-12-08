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

/** A short burst of filtered noise (the "click" of wood on wood). */
function click(ctx: BaseAudioContext, out: AudioNode, t: number, freq: number, q: number, gain: number, dur: number) {
  const src = ctx.createBufferSource();
  src.buffer = noise(ctx);
  const f = ctx.createBiquadFilter();
  f.type = 'bandpass'; f.frequency.value = freq; f.Q.value = q;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f).connect(g).connect(out);
  src.start(t, Math.random() * 0.5); src.stop(t + dur + 0.02);
}

/** A tone that falls in pitch (the body "thump" of the piece). */
function thump(ctx: BaseAudioContext, out: AudioNode, t: number, f0: number, f1: number, gain: number, dur: number, type: OscillatorType = 'sine') {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(f0, t);
  o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(out);
  o.start(t); o.stop(t + dur + 0.02);
}

function tone(ctx: BaseAudioContext, out: AudioNode, t: number, freq: number, gain: number, dur: number, type: OscillatorType = 'triangle', attack = 0.01) {
  const o = ctx.createOscillator();
  o.type = type; o.frequency.value = freq;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(out);
  o.start(t); o.stop(t + dur + 0.05);
}

/** Schedules one sound at time `t` (seconds, on ctx's clock) into `out`. `vol` scales it. */
export function scheduleSound(ctx: BaseAudioContext, out: AudioNode, kind: SoundKind, t: number, vol = 1) {
  const g = ctx.createGain();
  g.gain.value = vol;
  g.connect(out);
  switch (kind) {
    case 'move':
      click(ctx, g, t, 1700, 1.4, 0.55, 0.05);
      thump(ctx, g, t, 210, 95, 0.45, 0.07);
      break;
    case 'castle':
      click(ctx, g, t, 1700, 1.4, 0.5, 0.05);
      thump(ctx, g, t, 210, 95, 0.4, 0.07);
      click(ctx, g, t + 0.11, 1900, 1.4, 0.5, 0.05);
      thump(ctx, g, t + 0.11, 230, 100, 0.4, 0.07);
      break;
    case 'capture':
      click(ctx, g, t, 2600, 1.1, 0.8, 0.06);
      click(ctx, g, t + 0.028, 1400, 1.6, 0.45, 0.06);
      thump(ctx, g, t, 260, 70, 0.6, 0.11);
      break;
    case 'check':
      click(ctx, g, t, 1800, 1.4, 0.5, 0.05);
      thump(ctx, g, t, 210, 95, 0.4, 0.07);
      tone(ctx, g, t + 0.05, 988, 0.13, 0.16, 'square');
      tone(ctx, g, t + 0.13, 1319, 0.11, 0.22, 'square');
      break;
    case 'promote':
      click(ctx, g, t, 1700, 1.4, 0.5, 0.05);
      [784, 988, 1175, 1568].forEach((f, i) => tone(ctx, g, t + 0.05 + i * 0.05, f, 0.12, 0.25));
      break;
    case 'mate': {
      click(ctx, g, t, 2600, 1.1, 0.8, 0.07);
      thump(ctx, g, t, 140, 32, 0.95, 1.4);
      // dark minor chord swelling out
      [220, 261.6, 329.6, 110].forEach((f) => tone(ctx, g, t + 0.03, f, 0.09, 1.8, 'sawtooth', 0.02));
      click(ctx, g, t + 0.02, 400, 0.7, 0.4, 0.9);
      break;
    }
    case 'brilliant':
      [1047, 1319, 1568, 2093, 2637].forEach((f, i) => tone(ctx, g, t + i * 0.055, f, 0.1, 0.5, 'sine'));
      break;
    case 'blunder':
      tone(ctx, g, t, 233, 0.14, 0.35, 'sawtooth');
      tone(ctx, g, t + 0.16, 185, 0.14, 0.5, 'sawtooth');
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
  try { scheduleSound(ctx, ctx.destination, kind, ctx.currentTime + 0.005, 0.9); } catch { /* no sound */ }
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
