/**
 * game-video.ts — turns an analyzed game into a short vertical video (720×1280 MP4).
 *
 * Every move slides on the board with its Chess.com-style badge and square colours, the eval bar moves,
 * mistakes show the best move as an arrow, and the video ends on a card with the result and accuracies.
 *
 * Encoding: WebCodecs (H.264, or VP9) into an MP4 with mp4-muxer — faster than real time.
 * Fallback for older WebViews: MediaRecorder on the canvas (real time, MP4 or WebM).
 */
import { Chess, type Square } from 'chess.js';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import cburnett from '@lichess-org/chessground/assets/chessground.cburnett.css?raw';
import type { AnalysisResult, AnalyzedMove, EngineEval, MoveQuality } from './types';
import { CC_META, CC_NOTABLE, hexA } from '@/components/CcBadge';
import { scheduleSound, soundForMove, type SoundKind } from './sounds';

export interface VideoOptions {
  orientation: 'white' | 'black';
  /** Shown on the end card (the numbers the analysis screen shows). */
  accuracy: { white: number; black: number };
  /** Label for each move (defaults to the stored one). */
  qualityOf?: (m: AnalyzedMove) => MoveQuality;
  /** 'normal' ≈ 1 s a move, 'fast' ≈ 0.55 s. */
  speed?: 'normal' | 'fast';
  /** 'edit': TikTok-style edit (tilted board, camera zooms, neon glow, beat). 'review': the classic review layout. */
  style?: 'edit' | 'review';
  /** Edit style: background beat (move sounds are always in). */
  music?: boolean;
  /** The user's own sound (picked on the phone) instead of the built-in beat; moves land on its beat. */
  sound?: CustomSound | null;
  signal?: AbortSignal;
}

export interface CustomSound { buffer: AudioBuffer; bpm: number; offset: number; name: string }

/** Seconds per beat the moves land on: the user's sound's tempo (kept between 100 and 180 BPM), or the built-in beat. */
function beatLength(opt: VideoOptions): number {
  let bpm = opt.sound?.bpm ?? 0;
  if (!(bpm > 0)) return BEAT;
  while (bpm < 100) bpm *= 2;
  while (bpm > 180) bpm /= 2;
  return 60 / bpm;
}

export interface VideoResult { blob: Blob; mime: string; ext: 'mp4' | 'webm'; seconds: number }

const W = 720, H = 1280, FPS = 30;
const BOARD = 720, BOARD_Y = 300, SQ = BOARD / 8;
const LIGHT = '#e9dcc0', DARK = '#2f6b57';
const BG = '#0b1210', INK = '#e8f5ee', MUTED = '#8aa39a', MINT = '#3ee8a8';

/* ───────────────────────────── assets ───────────────────────────── */

const PIECE_NAMES: Record<string, string> = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('image failed to load'));
    img.src = src;
  });
}

let piecesP: Promise<Record<string, HTMLImageElement>> | null = null;
function loadPieces() {
  return (piecesP ??= (async () => {
    const out: Record<string, HTMLImageElement> = {};
    const jobs: Promise<void>[] = [];
    for (const [k, name] of Object.entries(PIECE_NAMES)) {
      for (const color of ['white', 'black'] as const) {
        const m = cburnett.match(new RegExp(`piece\\.${name}\\.${color}\\s*\\{[^}]*url\\('([^']+)'\\)`));
        if (!m) continue;
        const key = (color === 'white' ? 'w' : 'b') + k;
        jobs.push(loadImage(m[1]).then((img) => { out[key] = img; }));
      }
    }
    await Promise.all(jobs);
    return out;
  })());
}

/** The badge icons (star, thumbs up, check, book, X...) drawn by lucide, as white SVG images. */
let iconsP: Promise<Partial<Record<MoveQuality, HTMLImageElement>>> | null = null;
function loadIcons() {
  return (iconsP ??= (async () => {
    const out: Partial<Record<MoveQuality, HTMLImageElement>> = {};
    await Promise.all((Object.keys(CC_META) as MoveQuality[]).map(async (q) => {
      if (CC_META[q].symbol) return;
      try {
        const svg = renderToStaticMarkup(createElement(CC_META[q].icon, { size: 96, color: '#ffffff', strokeWidth: 3 }));
        out[q] = await loadImage('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg));
      } catch { /* drawn without an icon */ }
    }));
    return out;
  })());
}

/* ───────────────────────────── timeline ───────────────────────────── */

type Board = Map<string, string>; // square -> 'wp', 'bk'...

function boardOf(fen: string): Board {
  const b: Board = new Map();
  const rows = fen.split(' ')[0].split('/');
  rows.forEach((row, r) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += Number(ch); continue; }
      const color = ch === ch.toUpperCase() ? 'w' : 'b';
      b.set('abcdefgh'[f] + (8 - r), color + ch.toLowerCase());
      f++;
    }
  });
  return b;
}

interface Slide { piece: string; from: string; to: string }
interface Step {
  move: AnalyzedMove;
  quality: MoveQuality;
  before: Board;
  after: Board;
  slides: Slide[];
  captured: { sq: string; piece: string }[];
  from: string;
  to: string;
  bestArrow: { from: string; to: string } | null;
  bestSan: string | null;
  start: number; slideEnd: number; end: number;
  sound: SoundKind;
  mate: boolean;
}

function diff(before: Board, after: Board) {
  const gone: { sq: string; piece: string }[] = [];
  const came: { sq: string; piece: string }[] = [];
  for (const [sq, p] of before) if (after.get(sq) !== p) gone.push({ sq, piece: p });
  for (const [sq, p] of after) if (before.get(sq) !== p) came.push({ sq, piece: p });
  const slides: Slide[] = [];
  for (const c of came) {
    // same piece first (normal moves, castling), then a pawn of that colour (promotion)
    let i = gone.findIndex((g) => g.piece === c.piece);
    if (i < 0) i = gone.findIndex((g) => g.piece === c.piece[0] + 'p');
    if (i < 0) continue;
    slides.push({ piece: c.piece, from: gone[i].sq, to: c.sq });
    gone.splice(i, 1);
  }
  return { slides, captured: gone };
}

function sanOf(fen: string, uci: string): string | null {
  try { return new Chess(fen).move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: (uci[4] as any) || undefined }).san; } catch { return null; }
}

const SHOW_BEST: ReadonlySet<MoveQuality> = new Set(['inaccuracy', 'mistake', 'miss', 'blunder']);

/** Edit style: moves land on the beat. */
export const BPM = 138;
const BEAT = 60 / BPM;
const BIG: ReadonlySet<MoveQuality> = new Set(['brilliant', 'great', 'blunder', 'miss', 'mistake']);

function buildTimeline(a: AnalysisResult, opt: VideoOptions) {
  const BEAT = beatLength(opt);
  const fast = opt.speed === 'fast';
  const edit = opt.style !== 'review';
  const SLIDE = fast ? 0.22 : 0.3, HOLD = fast ? 0.33 : 0.62, EXTRA = fast ? 0.7 : 1.1;
  const INTRO = edit ? 4 * BEAT : 1.6, OUTRO = edit ? 8 * BEAT : 3.6;
  const ESLIDE = 0.14;
  const steps: Step[] = [];
  let t = INTRO;
  let beat = 4;
  for (const m of a.moves) {
    const q = opt.qualityOf?.(m) ?? m.quality;
    const before = boardOf(m.fenBefore), after = boardOf(m.fenAfter);
    const { slides, captured } = diff(before, after);
    let from = slides[0]?.from ?? '', to = slides[0]?.to ?? '';
    try {
      const mv = new Chess(m.fenBefore).move(m.san);
      if (mv) { from = mv.from; to = mv.to; }
    } catch { /* keep the diff */ }
    const best = m.evalBefore?.bestMove;
    const showBest = SHOW_BEST.has(q) && !!best && best.length >= 4 && best.slice(0, 4) !== from + to;
    const mate = m.san.includes('#');
    const common = {
      move: m, quality: q, before, after, slides, captured, from, to,
      bestArrow: showBest ? { from: best!.slice(0, 2), to: best!.slice(2, 4) } : null,
      bestSan: showBest ? sanOf(m.fenBefore, best!) : null,
      sound: soundForMove(m.fenBefore, m.san), mate,
    };
    if (edit) {
      // the piece lands exactly on the beat; big moments get a whole bar
      const beats = mate || BIG.has(q) ? 4 : fast ? 1 : 2;
      const land = beat * BEAT;
      steps.push({ ...common, start: land - ESLIDE, slideEnd: land, end: (beat + beats) * BEAT - ESLIDE });
      beat += beats;
      t = beat * BEAT;
      continue;
    }
    const hold = HOLD + (CC_NOTABLE.has(q) ? EXTRA : 0);
    steps.push({ ...common, start: t, slideEnd: t + SLIDE, end: t + SLIDE + hold });
    t += SLIDE + hold;
  }
  return { steps, introEnd: INTRO, outroStart: t, total: t + OUTRO, edit, beat: BEAT };
}

/* ───────────────────────────── drawing ───────────────────────────── */

function header(pgn: string, tag: string): string | null {
  const m = (pgn || '').match(new RegExp(`\\[${tag}\\s+"([^"]*)"\\]`));
  return m && m[1] && m[1] !== '?' ? m[1] : null;
}

const ease = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : 1 - Math.pow(1 - x, 3));

function sqXY(sq: string, white: boolean) {
  const f = 'abcdefgh'.indexOf(sq[0]), r = Number(sq[1]) - 1;
  const col = white ? f : 7 - f, row = white ? 7 - r : r;
  return { x: col * SQ, y: BOARD_Y + row * SQ };
}

function winShare(ev: EngineEval | null | undefined): number {
  if (!ev) return 50;
  if (ev.mate !== null && ev.mate !== undefined) return ev.mate > 0 ? 100 : 0;
  const p = Math.max(-15, Math.min(15, ev.evaluation ?? 0));
  return 50 + 50 * (2 / (1 + Math.exp(-0.55 * p)) - 1);
}

function evalLabel(ev: EngineEval | null | undefined): string {
  if (!ev) return '0.0';
  const v = ev.evaluation ?? 0;
  if (ev.mate === 0 || (ev.mate == null && Math.abs(v) >= 99)) return v < 0 || (ev.mate ?? 0) < 0 ? '0-1' : '1-0';
  if (ev.mate !== null && ev.mate !== undefined) return `${ev.mate < 0 ? '-' : ''}M${Math.abs(ev.mate)}`;
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}`;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(s + '…').width > max) s = s.slice(0, -1);
  return s + '…';
}

interface Assets { pieces: Record<string, HTMLImageElement>; icons: Partial<Record<MoveQuality, HTMLImageElement>> }

function drawBadge(ctx: CanvasRenderingContext2D, assets: Assets, q: MoveQuality, cx: number, cy: number, r: number) {
  const m = CC_META[q];
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.45)'; ctx.shadowBlur = r * 0.4; ctx.shadowOffsetY = r * 0.12;
  ctx.fillStyle = m.color;
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  if (m.symbol) {
    ctx.fillStyle = '#fff';
    ctx.font = `900 ${Math.round(r * (m.symbol.length > 1 ? 1.05 : 1.3))}px system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(m.symbol, cx, cy + r * 0.05);
  } else {
    const img = assets.icons[q];
    if (img) ctx.drawImage(img, cx - r * 0.62, cy - r * 0.62, r * 1.24, r * 1.24);
  }
}

function drawArrow(ctx: CanvasRenderingContext2D, from: string, to: string, white: boolean, color: string, alpha: number) {
  const a = sqXY(from, white), b = sqXY(to, white);
  const x1 = a.x + SQ / 2, y1 = a.y + SQ / 2, x2 = b.x + SQ / 2, y2 = b.y + SQ / 2;
  const ang = Math.atan2(y2 - y1, x2 - x1), len = Math.hypot(x2 - x1, y2 - y1);
  const head = SQ * 0.42, w = SQ * 0.2;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(x1, y1); ctx.rotate(ang);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(SQ * 0.12, -w / 2);
  ctx.lineTo(len - head, -w / 2);
  ctx.lineTo(len - head, -head * 0.62);
  ctx.lineTo(len, 0);
  ctx.lineTo(len - head, head * 0.62);
  ctx.lineTo(len - head, w / 2);
  ctx.lineTo(SQ * 0.12, w / 2);
  ctx.closePath(); ctx.fill();
  ctx.restore();
}

function drawPlayer(ctx: CanvasRenderingContext2D, y: number, name: string, color: 'w' | 'b', rating?: string | number | null) {
  ctx.fillStyle = color === 'w' ? '#f4f4f4' : '#1d1d1d';
  roundRect(ctx, 24, y - 22, 44, 44, 8); ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,.25)'; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = INK; ctx.font = '700 30px system-ui, sans-serif';
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  const label = fitText(ctx, name || (color === 'w' ? 'White' : 'Black'), 480);
  ctx.fillText(label, 86, y);
  if (rating) {
    const w = ctx.measureText(label).width;
    ctx.fillStyle = MUTED; ctx.font = '500 26px system-ui, sans-serif';
    ctx.fillText(`(${rating})`, 96 + w, y);
  }
}

function drawFrame(ctx: CanvasRenderingContext2D, t: number, a: AnalysisResult, tl: ReturnType<typeof buildTimeline>, assets: Assets, opt: VideoOptions) {
  const white = opt.orientation === 'white';
  const g = a.game as any;
  ctx.fillStyle = BG; ctx.fillRect(0, 0, W, H);

  // current step: the last one that has started
  let k = -1;
  for (let i = 0; i < tl.steps.length; i++) { if (tl.steps[i].start <= t) k = i; else break; }
  const step = k >= 0 ? tl.steps[k] : null;
  const p = step ? ease((t - step.start) / (step.slideEnd - step.start)) : 1;
  const sliding = !!step && t < step.slideEnd;

  // header
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = MINT; ctx.font = '800 30px system-ui, sans-serif';
  ctx.fillText('ChessLens', W / 2, 70);
  ctx.fillStyle = MUTED; ctx.font = '500 24px system-ui, sans-serif';
  const ev = header(a.game.pgn, 'Event');
  const sub = [ev && ev !== '?' && !/live chess/i.test(ev) ? ev : 'Game review', g.date && !String(g.date).includes('?') ? String(g.date).replace(/\./g, '-') : ''].filter(Boolean).join(' · ');
  ctx.fillText(fitText(ctx, sub, W - 80), W / 2, 106);

  // players
  const topColor = white ? 'b' : 'w', botColor = white ? 'w' : 'b';
  const nameOf = (c: 'w' | 'b') => (c === 'w' ? g.white : g.black) || (c === 'w' ? 'White' : 'Black');
  const ratingOf = (c: 'w' | 'b') => header(a.game.pgn, c === 'w' ? 'WhiteElo' : 'BlackElo');
  drawPlayer(ctx, 160, nameOf(topColor), topColor, ratingOf(topColor));
  drawPlayer(ctx, BOARD_Y + BOARD + 50, nameOf(botColor), botColor, ratingOf(botColor));

  // eval bar (horizontal, just above the board) — glides to the new eval during the slide
  const prevEv = k > 0 ? tl.steps[k - 1].move.evalAfter : k === 0 ? step!.move.evalBefore : null;
  const curEv = step ? step.move.evalAfter : a.moves[0]?.evalBefore ?? null;
  const share = winShare(prevEv) + (winShare(curEv) - winShare(prevEv)) * p;
  const fill = white ? share : 100 - share;
  const barY = 222, barH = 40;
  ctx.fillStyle = white ? '#2a2e39' : '#ebecd0'; ctx.fillRect(0, barY, W, barH);
  ctx.fillStyle = white ? '#ebecd0' : '#2a2e39'; ctx.fillRect(0, barY, (W * fill) / 100, barH);
  ctx.font = '800 24px ui-monospace, monospace'; ctx.textBaseline = 'middle';
  const lab = evalLabel(curEv);
  if (fill > 50) { ctx.fillStyle = white ? '#2a2e39' : '#ebecd0'; ctx.textAlign = 'left'; ctx.fillText(lab, 14, barY + barH / 2); }
  else { ctx.fillStyle = white ? '#ebecd0' : '#2a2e39'; ctx.textAlign = 'right'; ctx.fillText(lab, W - 14, barY + barH / 2); }

  // board squares + coordinates
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    ctx.fillStyle = (r + c) % 2 === 0 ? LIGHT : DARK;
    ctx.fillRect(c * SQ, BOARD_Y + r * SQ, SQ, SQ);
  }
  ctx.font = '700 17px system-ui, sans-serif';
  for (let i = 0; i < 8; i++) {
    const file = 'abcdefgh'[white ? i : 7 - i], rank = String(white ? 8 - i : i + 1);
    ctx.fillStyle = i % 2 === 0 ? DARK : LIGHT;
    ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillText(rank, 5, BOARD_Y + i * SQ + 4);
    ctx.fillStyle = (7 + i) % 2 === 0 ? LIGHT : DARK;
    ctx.textAlign = 'right'; ctx.textBaseline = 'bottom'; ctx.fillText(file, i * SQ + SQ - 5, BOARD_Y + BOARD - 3);
  }

  // move squares tinted in the move's colour (Chess.com)
  if (step) {
    ctx.fillStyle = hexA(CC_META[step.quality].color, 0.55);
    for (const sq of [step.from, step.to]) if (sq) { const s = sqXY(sq, white); ctx.fillRect(s.x, s.y, SQ, SQ); }
  }

  // pieces
  const draw = (piece: string, x: number, y: number, alpha = 1) => {
    const img = assets.pieces[piece];
    if (!img) return;
    ctx.globalAlpha = alpha; ctx.drawImage(img, x, y, SQ, SQ); ctx.globalAlpha = 1;
  };
  if (!step) {
    for (const [sq, pc] of boardOf(a.moves[0]?.fenBefore ?? new Chess().fen())) { const s = sqXY(sq, white); draw(pc, s.x, s.y); }
  } else if (sliding) {
    const moving = new Set(step.slides.map((s) => s.from));
    const capturedSq = new Set(step.captured.map((c) => c.sq));
    for (const [sq, pc] of step.before) {
      if (moving.has(sq)) continue;
      const s = sqXY(sq, white);
      draw(pc, s.x, s.y, capturedSq.has(sq) ? 1 - p * 0.6 : 1);
    }
    for (const sl of step.slides) {
      const a1 = sqXY(sl.from, white), b1 = sqXY(sl.to, white);
      const piece = p < 0.9 ? step.before.get(sl.from) ?? sl.piece : sl.piece;
      draw(piece, a1.x + (b1.x - a1.x) * p, a1.y + (b1.y - a1.y) * p);
    }
  } else {
    for (const [sq, pc] of step.after) { const s = sqXY(sq, white); draw(pc, s.x, s.y); }
  }

  // best move arrow for inaccuracies / mistakes / misses / blunders
  if (step && !sliding && step.bestArrow) {
    const fadeIn = Math.min(1, (t - step.slideEnd) / 0.25);
    drawArrow(ctx, step.bestArrow.from, step.bestArrow.to, white, '#81b64c', 0.8 * fadeIn);
  }

  // badge on the destination square, popping in
  if (step && !sliding && step.to) {
    const pop = Math.min(1, (t - step.slideEnd) / 0.16);
    const scale = pop < 1 ? 0.4 + pop * 0.8 : 1 + Math.max(0, 0.2 - (t - step.slideEnd - 0.16) * 1.2);
    const s = sqXY(step.to, white);
    const cx = Math.min(W - 26, s.x + SQ - 6), cy = Math.max(BOARD_Y + 26, s.y + 6);
    drawBadge(ctx, assets, step.quality, cx, cy, 24 * Math.min(1.2, scale));
  }

  // caption: badge · "12. Nf3" · label  (and "Best was …")
  const capY = BOARD_Y + BOARD + 150;
  if (step) {
    const m = step.move;
    const num = Math.floor(m.index / 2) + 1;
    const moveText = `${num}.${m.color === 'b' ? '..' : ''} ${m.san}`;
    const meta = CC_META[step.quality];
    roundRect(ctx, 24, capY - 56, W - 48, 112, 24);
    ctx.fillStyle = '#14201b'; ctx.fill();
    drawBadge(ctx, assets, step.quality, 82, capY, 30);
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillStyle = INK; ctx.font = '800 40px system-ui, sans-serif';
    ctx.fillText(moveText, 130, capY - (step.bestSan ? 16 : 0));
    const mw = ctx.measureText(moveText).width;
    ctx.fillStyle = meta.color; ctx.font = '800 32px system-ui, sans-serif';
    const label = step.quality === 'best' ? 'Best move' : step.quality === 'book' ? 'Book move' : meta.label;
    ctx.fillText(fitText(ctx, label, W - 200 - mw), 150 + mw, capY - (step.bestSan ? 16 : 0));
    if (step.bestSan) {
      ctx.fillStyle = MUTED; ctx.font = '600 26px system-ui, sans-serif';
      ctx.fillText(`Best was ${step.bestSan}`, 130, capY + 26);
    }
  } else {
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = INK; ctx.font = '800 40px system-ui, sans-serif';
    ctx.fillText(fitText(ctx, `${nameOf('w')} vs ${nameOf('b')}`, W - 60), W / 2, capY);
  }

  // footer
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = 'rgba(138,163,154,.8)'; ctx.font = '600 22px system-ui, sans-serif';
  ctx.fillText('Analyzed with ChessLens', W / 2, H - 40);

  // end card
  if (t >= tl.outroStart) {
    const f = ease((t - tl.outroStart) / 0.5);
    ctx.fillStyle = `rgba(6,10,9,${0.78 * f})`; ctx.fillRect(0, BOARD_Y, W, BOARD);
    ctx.globalAlpha = f;
    const res = String(g.result || '*');
    const verdict = res === '1-0' ? `${nameOf('w')} won` : res === '0-1' ? `${nameOf('b')} won` : res === '1/2-1/2' ? 'Draw' : 'Game over';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = INK; ctx.font = '900 64px system-ui, sans-serif';
    ctx.fillText(res === '*' ? '' : res.replace('1/2-1/2', '½-½'), W / 2, BOARD_Y + 150);
    ctx.font = '800 38px system-ui, sans-serif';
    ctx.fillText(fitText(ctx, verdict, W - 60), W / 2, BOARD_Y + 230);
    ctx.fillStyle = MUTED; ctx.font = '700 26px system-ui, sans-serif';
    ctx.fillText('ACCURACY', W / 2, BOARD_Y + 330);
    const box = (x: number, c: 'w' | 'b', v: number) => {
      roundRect(ctx, x - 140, BOARD_Y + 365, 280, 150, 22);
      ctx.fillStyle = c === 'w' ? '#f2f2f2' : '#1f2623'; ctx.fill();
      ctx.fillStyle = c === 'w' ? '#141414' : '#f2f2f2';
      ctx.font = '900 60px system-ui, sans-serif'; ctx.fillText(v.toFixed(1), x, BOARD_Y + 425);
      ctx.font = '600 24px system-ui, sans-serif'; ctx.fillText(fitText(ctx, nameOf(c), 250), x, BOARD_Y + 480);
    };
    box(W / 2 - 160, 'w', opt.accuracy.white);
    box(W / 2 + 160, 'b', opt.accuracy.black);
    // counts of the classes that matter
    const counts: [MoveQuality, number][] = (['brilliant', 'great', 'mistake', 'blunder'] as MoveQuality[])
      .map((q) => [q, tl.steps.filter((s) => s.quality === q).length] as [MoveQuality, number])
      .filter(([, n]) => n > 0);
    let x = W / 2 - (counts.length * 150) / 2 + 75;
    for (const [q, n] of counts) {
      drawBadge(ctx, assets, q, x - 30, BOARD_Y + 600, 22);
      ctx.fillStyle = INK; ctx.font = '800 32px system-ui, sans-serif'; ctx.textAlign = 'left';
      ctx.fillText(String(n), x, BOARD_Y + 602);
      ctx.textAlign = 'center';
      x += 150;
    }
    ctx.globalAlpha = 1;
  }
}

/* ───────────────────────────── encoding ───────────────────────────── */

/* ───────────────────────────── edit style ───────────────────────────── */
// Black space, a tilted board that the camera swings around and punches into on every beat,
// neon squares, shakes on captures, a flash on mate, big labels for the big moments.

type TL = ReturnType<typeof buildTimeline>;
const E_LIGHT = '#eeeeee', E_DARK = '#5a5a5a';
const NEON_FROM = '#22e6ff', NEON_TO = '#b8ff3c', NEON_BAD = '#ff3b5c';
const STARS = Array.from({ length: 90 }, (_, i) => {
  const r = (n: number) => { const x = Math.sin(i * 127.1 + n * 311.7) * 43758.5453; return x - Math.floor(x); };
  return { x: r(1) * W, y: r(2) * H, s: 0.6 + r(3) * 1.8, p: r(4) * 6.28, v: 4 + r(5) * 14 };
});

const easeOut = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : 1 - Math.pow(1 - x, 4));

interface Cam { fx: number; fy: number; zoom: number; rot: number }

/** Where the camera looks for step k (board space: 0..BOARD). */
function camFor(tl: TL, k: number, white: boolean): Cam {
  if (k < 0) return { fx: BOARD / 2, fy: BOARD / 2, zoom: 0.92, rot: 0 };
  const st = tl.steps[k];
  const sq = st.to ? sqXY(st.to, white) : { x: BOARD / 2 - SQ / 2, y: BOARD_Y + BOARD / 2 - SQ / 2 };
  const tx = sq.x + SQ / 2, ty = sq.y - BOARD_Y + SQ / 2;
  const big = st.mate || BIG.has(st.quality);
  // Normal moves: the board stays straight and still, only a gentle push toward the move.
  // Big moments (brilliant, blunder, mate...): zoom in close with a small tilt.
  const pull = big ? 0.8 : 0.12;
  const sign = k % 2 === 0 ? 1 : -1;
  const rot = big ? sign * 4 * (Math.PI / 180) : 0;
  const zoom = big ? 1.8 : 1.0;
  return { fx: BOARD / 2 + (tx - BOARD / 2) * pull, fy: BOARD / 2 + (ty - BOARD / 2) * pull, zoom, rot };
}

function lerpCam(a: Cam, b: Cam, p: number): Cam {
  return { fx: a.fx + (b.fx - a.fx) * p, fy: a.fy + (b.fy - a.fy) * p, zoom: a.zoom + (b.zoom - a.zoom) * p, rot: a.rot + (b.rot - a.rot) * p };
}

function glowText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, color: string, scale = 1) {
  ctx.save();
  ctx.translate(x, y); ctx.scale(scale, scale);
  ctx.font = `900 ${size}px system-ui, sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.shadowColor = color; ctx.shadowBlur = size * 0.6;
  ctx.fillStyle = color; ctx.fillText(text, 0, 0);
  ctx.shadowBlur = size * 0.2;
  ctx.fillStyle = '#ffffff'; ctx.globalAlpha = 0.85; ctx.fillText(text, 0, 0);
  ctx.restore();
}

const LABEL: Partial<Record<MoveQuality, [string, string]>> = {
  brilliant: ['BRILLIANT!!', '#1fe0d4'],
  great: ['GREAT MOVE!', '#5aa9ff'],
  blunder: ['BLUNDER??', '#ff3b5c'],
  mistake: ['MISTAKE?', '#ff9a3c'],
  miss: ['MISSED WIN', '#ff6b55'],
};

// ---- pre-drawn layers for the edit style (shadow blur is very slow on phones, so it is drawn only once) ----
const BOARD_PAD = 90, GLOW_PAD = 70;
const layerCache = new Map<string, HTMLCanvasElement>();
function layer(key: string, w: number, h: number, draw: (c: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  let cv = layerCache.get(key);
  if (!cv) {
    cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    draw(cv.getContext('2d')!);
    layerCache.set(key, cv);
  }
  return cv;
}
function boardLayer() {
  return layer('board', BOARD + BOARD_PAD * 2, BOARD + BOARD_PAD * 2, (c) => {
    c.save();
    c.shadowColor = 'rgba(120,200,255,.35)'; c.shadowBlur = 60;
    c.fillStyle = E_DARK; c.fillRect(BOARD_PAD, BOARD_PAD, BOARD, BOARD);
    c.restore();
    for (let r = 0; r < 8; r++) for (let col = 0; col < 8; col++) {
      c.fillStyle = (r + col) % 2 === 0 ? E_LIGHT : E_DARK;
      c.fillRect(BOARD_PAD + col * SQ, BOARD_PAD + r * SQ, SQ, SQ);
    }
  });
}
function glowSprite(color: string) {
  return layer('glow' + color, SQ + GLOW_PAD * 2, SQ + GLOW_PAD * 2, (c) => {
    c.shadowColor = color; c.shadowBlur = 45;
    c.fillStyle = color; c.fillRect(GLOW_PAD, GLOW_PAD, SQ, SQ);
  });
}
function vignetteLayer() {
  return layer('vignette', W, H, (c) => {
    const vg = c.createRadialGradient(W / 2, H / 2, H * 0.25, W / 2, H / 2, H * 0.75);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,.75)');
    c.fillStyle = vg; c.fillRect(0, 0, W, H);
  });
}

let restCache: { k: number; tl: TL; cv: HTMLCanvasElement } | null = null;

function drawEditFrame(ctx: CanvasRenderingContext2D, t: number, a: AnalysisResult, tl: TL, assets: Assets, opt: VideoOptions) {
  const white = opt.orientation === 'white';
  const g = a.game as any;
  const nameOf = (c: 'w' | 'b') => (c === 'w' ? g.white : g.black) || (c === 'w' ? 'White' : 'Black');

  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  for (const s of STARS) {
    const y = (s.y + t * s.v) % H;
    ctx.globalAlpha = 0.25 + 0.35 * (0.5 + 0.5 * Math.sin(t * 2 + s.p));
    ctx.fillStyle = '#fff'; ctx.fillRect(s.x, y, s.s, s.s);
  }
  ctx.globalAlpha = 1;

  let k = -1;
  for (let i = 0; i < tl.steps.length; i++) { if (tl.steps[i].start <= t) k = i; else break; }
  const step = k >= 0 ? tl.steps[k] : null;
  const p = step ? ease((t - step.start) / (step.slideEnd - step.start)) : 1;
  const sliding = !!step && t < step.slideEnd;
  const since = step ? t - step.slideEnd : -1; // time since the piece landed

  // camera: swing from the previous shot to this one, punch on the beat, drift on big moments
  let cam: Cam;
  if (!step) {
    const q = easeOut(t / tl.introEnd);
    cam = lerpCam({ fx: BOARD / 2, fy: BOARD / 2, zoom: 1.5, rot: -0.12 }, camFor(tl, -1, white), q);
  } else {
    const swing = easeOut((t - step.start) / 0.32);
    cam = lerpCam(camFor(tl, k - 1, white), camFor(tl, k, white), swing);
    if (since > 0) cam.zoom *= 1 + 0.035 * Math.exp(-since * 9);
    if ((step.mate || BIG.has(step.quality)) && since > 0) cam.zoom *= 1 + Math.min(since, 2) * 0.05;
  }
  if (t >= tl.outroStart) {
    const q = easeOut((t - tl.outroStart) / 1.2);
    cam = lerpCam(cam, { fx: BOARD / 2, fy: BOARD / 2, zoom: 0.75, rot: 0 }, q);
  }
  // shake on captures, checks and mate
  let sx = 0, sy = 0;
  if (step && since > 0 && (step.sound === 'capture' || step.sound === 'check' || step.mate || step.quality === 'blunder')) {
    const amp = (step.mate ? 26 : step.quality === 'blunder' ? 20 : 12) * Math.exp(-since * 8);
    sx = Math.sin(t * 93) * amp; sy = Math.cos(t * 71) * amp;
  }

  ctx.save();
  if (Math.abs(cam.zoom - 1) < 0.004 && Math.abs(cam.rot) < 0.0015) {
    // the camera is at rest: whole pixels, no scaling, so the board is a plain (fast) copy
    ctx.translate(Math.round(W / 2 + sx - cam.fx), Math.round(H / 2 - 20 + sy - cam.fy - BOARD_Y));
  } else {
    ctx.translate(W / 2 + sx, H / 2 - 20 + sy);
    ctx.rotate(cam.rot);
    ctx.scale(cam.zoom, cam.zoom);
    ctx.translate(-cam.fx, -cam.fy - BOARD_Y);
  }

  // board, neon squares and pieces. Once the piece has landed nothing moves on the board until the next move,
  // so that picture is drawn once and reused (drawing it every frame is most of the work).
  const scene = (ctx: CanvasRenderingContext2D, since: number, sliding: boolean) => {
    // board with a soft glow around it (drawn once, then reused: blur is the slowest thing to draw)
    ctx.drawImage(boardLayer(), -BOARD_PAD, BOARD_Y - BOARD_PAD);

    // neon squares
    const glowSq = (sq: string, color: string, alpha: number) => {
      const s = sqXY(sq, white);
      ctx.globalAlpha = alpha;
      ctx.drawImage(glowSprite(color), s.x - GLOW_PAD, s.y - GLOW_PAD);
      ctx.globalAlpha = 1;
    };
    if (step) {
      const bad = step.quality === 'blunder' || step.quality === 'mistake' || step.quality === 'miss';
      if (step.from) glowSq(step.from, NEON_FROM, 0.55);
      if (step.to) glowSq(step.to, bad ? NEON_BAD : step.quality === 'brilliant' ? '#1fe0d4' : NEON_TO, sliding ? 0.45 : 0.75);
      // king in check / mated
      if (!sliding && (step.sound === 'check' || step.mate)) {
        const kingColor = step.move.color === 'w' ? 'bk' : 'wk';
        for (const [sq, pc] of step.after) if (pc === kingColor) glowSq(sq, NEON_BAD, step.mate ? 0.6 + 0.3 * Math.sin(t * 10) : 0.55);
      }
    }

    // pieces
    const draw = (piece: string, x: number, y: number, alpha = 1, scale = 1) => {
      const img = assets.pieces[piece];
      if (!img) return;
      ctx.globalAlpha = alpha;
      const d = SQ * scale, o = (SQ - d) / 2;
      ctx.drawImage(img, x + o, y + o, d, d);
      ctx.globalAlpha = 1;
    };
    if (!step) {
      for (const [sq, pc] of boardOf(a.moves[0]?.fenBefore ?? new Chess().fen())) { const s = sqXY(sq, white); draw(pc, s.x, s.y); }
    } else if (sliding) {
      const moving = new Set(step.slides.map((s) => s.from));
      const capturedSq = new Set(step.captured.map((c) => c.sq));
      for (const [sq, pc] of step.before) {
        if (moving.has(sq)) continue;
        const s = sqXY(sq, white);
        draw(pc, s.x, s.y, capturedSq.has(sq) ? 1 - p * 0.5 : 1);
      }
      for (const sl of step.slides) {
        const a1 = sqXY(sl.from, white), b1 = sqXY(sl.to, white);
        const piece = p < 0.9 ? step.before.get(sl.from) ?? sl.piece : sl.piece;
        // the piece lifts a little in the middle of its jump
        draw(piece, a1.x + (b1.x - a1.x) * p, a1.y + (b1.y - a1.y) * p, 1, 1 + Math.sin(p * Math.PI) * 0.22);
      }
    } else {
      for (const [sq, pc] of step.after) {
        const s = sqXY(sq, white);
        const landed = sq === step.to ? 1 + 0.18 * Math.exp(-since * 14) : 1;
        draw(pc, s.x, s.y, 1, landed);
      }
    }
  };
  const resting = !!step && !sliding && since > 0.4 && !step.mate;
  if (resting) {
    if (!restCache || restCache.k !== k || restCache.tl !== tl) {
      const cv = restCache?.cv ?? document.createElement('canvas');
      cv.width = BOARD + BOARD_PAD * 2; cv.height = BOARD + BOARD_PAD * 2;
      const c = cv.getContext('2d')!;
      c.translate(BOARD_PAD, BOARD_PAD - BOARD_Y);
      scene(c, 10, false);
      restCache = { k, tl, cv };
    }
    ctx.drawImage(restCache.cv, -BOARD_PAD, BOARD_Y - BOARD_PAD);
  } else scene(ctx, since, sliding);
  if (step && !sliding) {
    // capture burst: a ring that flies out of the square
    if (step.sound === 'capture' || step.mate) {
      const s = sqXY(step.to, white);
      const q = Math.min(1, since / 0.35);
      if (q < 1) {
        ctx.save();
        ctx.globalAlpha = 1 - q;
        ctx.strokeStyle = step.mate ? NEON_BAD : '#ffffff'; ctx.lineWidth = 6 * (1 - q) + 1;
        ctx.shadowColor = ctx.strokeStyle; ctx.shadowBlur = 20;
        ctx.beginPath(); ctx.arc(s.x + SQ / 2, s.y + SQ / 2, SQ * (0.4 + q * 1.1), 0, Math.PI * 2); ctx.stroke();
        ctx.restore();
      }
    }
    if (step.bestArrow && BIG.has(step.quality) && since > 0.5) drawArrow(ctx, step.bestArrow.from, step.bestArrow.to, white, '#b8ff3c', 0.75 * Math.min(1, (since - 0.5) / 0.2));
    // badge on the piece
    if (step.to && step.quality !== 'book') {
      const s = sqXY(step.to, white);
      const pop = Math.min(1, since / 0.12);
      drawBadge(ctx, assets, step.quality, Math.min(BOARD - 20, s.x + SQ - 8), Math.max(BOARD_Y + 20, s.y + 8), 20 * (0.5 + 0.5 * pop));
    }
  }
  ctx.restore();

  // flashes
  if (step && since >= 0 && since < 0.25 && (step.mate || step.quality === 'brilliant')) {
    ctx.fillStyle = step.mate ? `rgba(255,255,255,${0.75 * (1 - since / 0.25)})` : `rgba(31,224,212,${0.35 * (1 - since / 0.25)})`;
    ctx.fillRect(0, 0, W, H);
  }
  // vignette
  ctx.drawImage(vignetteLayer(), 0, 0);

  // intro: names, then 3 · 2 · 1 on the beats
  if (!step && t < tl.introEnd) {
    const b = Math.floor(t / tl.beat), f = t / tl.beat - b;
    glowText(ctx, fitTextAt(ctx, `${nameOf('w')}  vs  ${nameOf('b')}`, 52, W - 60), W / 2, 210, 52, '#3ee8a8');
    if (b >= 1) glowText(ctx, String(4 - b), W / 2, H - 230, 130, '#ffffff', 1 + 0.4 * Math.exp(-f * 8));
  }

  // big label for the big moments
  if (step && since >= 0 && t < tl.outroStart) {
    const lab = step.mate ? ['CHECKMATE', '#ff3b5c'] as [string, string] : LABEL[step.quality];
    if (lab && (step.mate || BIG.has(step.quality))) {
      const pop = 1 + 0.6 * Math.exp(-since * 10);
      glowText(ctx, lab[0], W / 2, 200, step.mate ? 84 : 74, lab[1], pop);
      if (step.bestSan) glowText(ctx, `best was ${step.bestSan}`, W / 2, 285, 34, '#b8ff3c');
    }
  }

  // the move, small, at the bottom
  if (step && t < tl.outroStart) {
    const m = step.move;
    const txt = `${Math.floor(m.index / 2) + 1}.${m.color === 'b' ? '..' : ''} ${m.san}`;
    ctx.save();
    ctx.font = '800 40px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,.8)'; ctx.shadowBlur = 12;
    ctx.fillStyle = '#ffffff'; ctx.fillText(txt, W / 2, H - 150);
    ctx.restore();
  }

  // outro: result card
  if (t >= tl.outroStart) {
    const f = easeOut((t - tl.outroStart) / 0.6);
    ctx.fillStyle = `rgba(0,0,0,${0.82 * f})`; ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = f;
    const res = String(g.result || '*');
    const verdict = res === '1-0' ? `${nameOf('w')} wins` : res === '0-1' ? `${nameOf('b')} wins` : res === '1/2-1/2' ? 'Draw' : 'Game over';
    if (res !== '*') glowText(ctx, res.replace('1/2-1/2', '½-½'), W / 2, 380, 120, '#ffffff', 1 + 0.3 * Math.exp(-(t - tl.outroStart) * 6));
    glowText(ctx, fitTextAt(ctx, verdict, 54, W - 60), W / 2, 500, 54, '#3ee8a8');
    ctx.font = '700 26px system-ui, sans-serif'; ctx.fillStyle = '#9fb3ab'; ctx.textAlign = 'center';
    ctx.fillText('ACCURACY', W / 2, 640);
    glowText(ctx, opt.accuracy.white.toFixed(1), W / 2 - 160, 720, 66, '#ffffff');
    glowText(ctx, opt.accuracy.black.toFixed(1), W / 2 + 160, 720, 66, '#9a9a9a');
    ctx.font = '600 26px system-ui, sans-serif'; ctx.fillStyle = '#cfd8d4';
    ctx.fillText(fitText(ctx, nameOf('w'), 260), W / 2 - 160, 780);
    ctx.fillText(fitText(ctx, nameOf('b'), 260), W / 2 + 160, 780);
    glowText(ctx, 'ChessLens', W / 2, H - 170, 56, '#3ee8a8');
    ctx.globalAlpha = 1;
  }
}

function fitTextAt(ctx: CanvasRenderingContext2D, text: string, size: number, max: number): string {
  ctx.font = `900 ${size}px system-ui, sans-serif`;
  return fitText(ctx, text, max);
}

/* ───────────────────────────── soundtrack ───────────────────────────── */

const SR = 48000;

/** Phonk-style beat at BPM (kick, clap, hats, 808, cowbell) + the move sounds. Returns the mixed audio. */
/** A sound placed on the timeline: `play` builds its (short-lived) audio nodes at local time `tt`. */
type SoundEvent = { t: number; play: (ctx: BaseAudioContext, dest: AudioNode, tt: number) => void };

/**
 * The soundtrack. Thousands of short sounds (beat + move sounds): rendering them in ONE offline graph is very slow,
 * because every node then lives for the whole video. So the timeline is cut into short chunks, each rendered on its
 * own (in parallel), mixed together, and passed once through the master compressor.
 */
async function renderSoundtrack(tl: TL, music: boolean, sound?: CustomSound | null): Promise<AudioBuffer | null> {
  const OAC = (globalThis as any).OfflineAudioContext || (globalThis as any).webkitOfflineAudioContext;
  if (!OAC) return null;
  const len = Math.ceil(tl.total * SR);
  const events: SoundEvent[] = [];
  const BEAT = tl.beat;

  const mateStep = tl.steps.find((s) => s.mate);
  const musicEnd = mateStep ? mateStep.slideEnd - BEAT : tl.total - BEAT * 2;
  if (sound) {
    // the user's sound: its first beat at 0:00 (so moves land on its beats), looped by whole bars if the game is
    // longer, faded out at the end
    events.push({ t: 0, play: (ctx, out, t) => {
      const src = ctx.createBufferSource(); src.buffer = sound.buffer;
      const bar = (60 / sound.bpm) * 4;
      const usable = sound.buffer.duration - sound.offset;
      if (usable < tl.total && usable >= bar) {
        src.loop = true;
        src.loopStart = sound.offset;
        src.loopEnd = sound.offset + Math.floor(usable / bar) * bar;
      }
      const g = ctx.createGain();
      const fade = Math.min(1.5, tl.total / 4);
      g.gain.setValueAtTime(0.8, t);
      g.gain.setValueAtTime(0.8, tl.total - fade);
      g.gain.linearRampToValueAtTime(0.0001, tl.total);
      src.connect(g).connect(out);
      src.start(t, sound.offset);
      src.stop(tl.total);
    } });
  } else if (music && tl.edit) {
    const BUS = 0.55;
    const drop = tl.steps[0]?.slideEnd ?? tl.introEnd;
    const hit = (t0: number, f0: number, f1: number, dur: number, gain: number, type: OscillatorType = 'sine', dist = false) =>
      events.push({ t: t0, play: (ctx, bus, t) => {
        const o = ctx.createOscillator(); o.type = type;
        o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur * 0.6);
        const g = ctx.createGain();
        g.gain.setValueAtTime(gain * BUS, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        if (dist) { const ws = ctx.createWaveShaper(); ws.curve = distCurve(); o.connect(ws).connect(g); } else o.connect(g);
        g.connect(bus); o.start(t); o.stop(t + dur + 0.02);
      } });
    const nz = (t0: number, type: BiquadFilterType, freq: number, dur: number, gain: number) =>
      events.push({ t: t0, play: (ctx, bus, t) => {
        const src = ctx.createBufferSource(); src.buffer = noiseBuf(ctx);
        const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq;
        const g = ctx.createGain(); g.gain.setValueAtTime(gain * BUS, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        src.connect(f).connect(g).connect(bus); src.start(t, (t0 * 7.3) % 1); src.stop(t + dur + 0.02);
      } });
    const bell = (t0: number, freq: number) =>
      events.push({ t: t0, play: (ctx, bus, t) => {
        for (const [mul, gn] of [[1, 0.32], [1.48, 0.22]] as const) {
          const o = ctx.createOscillator(); o.type = 'square'; o.frequency.value = freq * mul;
          const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = freq * 1.2; f.Q.value = 3;
          const g = ctx.createGain(); g.gain.setValueAtTime(gn * BUS, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
          o.connect(f).connect(g).connect(bus); o.start(t); o.stop(t + 0.25);
        }
      } });
    const S16 = BEAT / 4;
    // Dark phonk in A minor (phrygian): a deep 808 that slides, hard kick, clap, hats, and a cowbell riff.
    const KICK = [1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1];
    // 808: [16th step, note Hz, length in 16ths] per bar, over 4 bars (F F E A, with a few pickups)
    const B808: [number, number, number][][] = [
      [[0, 43.65, 6], [6, 43.65, 4], [10, 43.65, 6]],
      [[0, 43.65, 6], [6, 43.65, 4], [10, 49, 6]],
      [[0, 41.2, 6], [6, 41.2, 4], [10, 41.2, 4], [14, 43.65, 2]],
      [[0, 55, 6], [6, 55, 4], [10, 51.91, 3], [13, 49, 3]],
    ];
    const NOTE = (m: number) => 440 * Math.pow(2, m / 12);
    // cowbell riff (semitones from A4): A Bb A . F E . E F . D . E . . .
    const MEL = [12, null, 13, null, 12, null, 8, 7, null, 7, 8, null, 5, null, 7, null] as (number | null)[];
    const MEL2 = [12, null, 13, null, 15, null, 13, 12, null, 8, 7, null, 8, null, 13, null] as (number | null)[];
    const sub = (t0: number, freq: number, dur: number) =>
      events.push({ t: t0, play: (ctx, bus, t) => {
        // a long, heavy 808: punchy start (pitch drops in from above), held, then let go; a little drive for grit
        const o = ctx.createOscillator(); o.type = 'sine';
        o.frequency.setValueAtTime(freq * 2.2, t); o.frequency.exponentialRampToValueAtTime(freq, t + 0.045);
        const ws = ctx.createWaveShaper(); ws.curve = distCurve();
        const pre = ctx.createGain(); pre.gain.value = 0.55;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.4 * BUS, t + 0.006);
        g.gain.setValueAtTime(0.4 * BUS, t + dur * 0.7); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        o.connect(pre).connect(ws).connect(g).connect(bus); o.start(t); o.stop(t + dur + 0.02);
      } });
    // dark pad: a held chord per bar over the 808 (F, F, E, A minor), detuned saws through a low-pass
    const CHORDS = [[-16, -12, -9], [-16, -12, -9], [-17, -14, -10], [-12, -9, -5]]; // semitones from A4
    const pad = (t0: number, notes: number[], dur: number) =>
      events.push({ t: t0, play: (ctx, bus, t) => {
        const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 1400; f.Q.value = 0.7;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.11 * BUS, t + 0.08);
        g.gain.setValueAtTime(0.11 * BUS, t + dur - 0.12); g.gain.linearRampToValueAtTime(0.0001, t + dur);
        f.connect(g).connect(bus);
        for (const m of notes) for (const det of [-7, 7]) {
          const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = NOTE(m); o.detune.value = det;
          o.connect(f); o.start(t); o.stop(t + dur + 0.02);
        }
      } });
    const total16 = Math.floor(musicEnd / S16);
    for (let i = 0; i < total16; i++) {
      const t = i * S16, pos = i % 16, bar = Math.floor(i / 16);
      if (t < drop - 0.001) {
        // intro: ticking hats and a riser
        if (pos % 2 === 0) nz(t, 'highpass', 8000, 0.04, 0.12 + 0.3 * (t / drop));
        continue;
      }
      if (pos === 0) pad(t, CHORDS[bar % 4], Math.min(16 * S16, musicEnd - t));
      if (KICK[pos]) hit(t, 180, 45, 0.32, 0.7);
      if (pos === 4 || pos === 12) { nz(t, 'bandpass', 1500, 0.18, 1.1); nz(t + 0.012, 'highpass', 3000, 0.12, 0.5); }
      // hats, with a quick roll at the end of every 2nd bar
      if (bar % 2 === 1 && pos >= 14) { nz(t, 'highpass', 7500, 0.03, 0.16); nz(t + S16 / 2, 'highpass', 7500, 0.03, 0.12); }
      else nz(t, 'highpass', 7500, pos % 4 === 2 ? 0.12 : 0.035, pos % 2 ? 0.12 : 0.2);
      for (const [step, hz, n16] of B808[bar % 4]) if (step === pos) sub(t, hz, n16 * S16);
      const mel = (bar % 4 === 3 ? MEL2 : MEL)[pos];
      if (mel != null) bell(t, NOTE(mel));
    }
    // crash on the drop
    nz(drop, 'highpass', 4000, 1.6, 0.35);
  }

  // move sounds, right when each piece lands
  for (const s of tl.steps) {
    events.push({ t: s.slideEnd, play: (ctx, out, t) => scheduleSound(ctx, out, s.sound, t, 1) });
    if (s.quality === 'brilliant') events.push({ t: s.slideEnd + 0.08, play: (ctx, out, t) => scheduleSound(ctx, out, 'brilliant', t, 0.8) });
    if (s.quality === 'blunder') events.push({ t: s.slideEnd + 0.12, play: (ctx, out, t) => scheduleSound(ctx, out, 'blunder', t, 0.7) });
  }

  // ONE offline render (like before), but the sounds are added a few seconds ahead of time while it runs
  // (suspend/resume). Only a few nodes are alive at any moment, so it is fast, and it uses a single audio
  // renderer and a single buffer, which phones handle well.
  const ctx: OfflineAudioContext = new OAC(2, len, SR);
  const master = ctx.createDynamicsCompressor();
  master.threshold.value = -12; master.ratio.value = 4;
  const out = ctx.createGain(); out.gain.value = 0.85;
  master.connect(out).connect(ctx.destination);
  events.sort((x, y) => x.t - y.t);
  const CHUNK = 2, AHEAD = 0.5;
  let ei = 0;
  const addUntil = (tEnd: number) => {
    while (ei < events.length && events[ei].t < tEnd) {
      const e = events[ei++];
      try { e.play(ctx, master, Math.max(e.t, 0)); } catch { /* skip a sound rather than fail */ }
    }
  };
  addUntil(CHUNK);
  const quantum = 128 / SR;
  for (let c0 = CHUNK; c0 < tl.total; c0 += CHUNK) {
    const at = Math.floor((c0 - AHEAD) / quantum) * quantum;
    if (at <= 0 || at >= len / SR) continue;
    const cEnd = c0 + CHUNK;
    ctx.suspend(at).then(() => { addUntil(cEnd); return ctx.resume(); }).catch(() => { /* keep going */ });
  }
  const done: AudioBuffer = await ctx.startRendering();
  addUntil(Infinity); // (nothing left normally)
  // never clip: bring loud peaks just under full scale (in place, no copy)
  let peak = 0;
  for (let ch = 0; ch < done.numberOfChannels; ch++) { const d = done.getChannelData(ch); for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > peak) peak = v; } }
  if (peak > 0.89) {
    const k = 0.89 / peak;
    for (let ch = 0; ch < done.numberOfChannels; ch++) { const d = done.getChannelData(ch); for (let i = 0; i < d.length; i++) d[i] *= k; }
  }
  return done;
}

let noiseB: AudioBuffer | null = null;
function noiseBuf(ctx: BaseAudioContext): AudioBuffer {
  if (noiseB && noiseB.sampleRate === ctx.sampleRate) return noiseB;
  const b = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return (noiseB = b);
}

let distC: Float32Array | null = null;
function distCurve(): Float32Array {
  if (distC) return distC;
  const c = new Float32Array(1024);
  for (let i = 0; i < c.length; i++) { const x = (i / 512) - 1; c[i] = Math.tanh(x * 3.5); }
  return (distC = c);
}

async function pickAudioCodec(): Promise<{ codec: string; muxer: 'aac' | 'opus' } | null> {
  const AE = (globalThis as any).AudioEncoder;
  if (!AE || !(globalThis as any).AudioData) return null;
  for (const c of [{ codec: 'mp4a.40.2', muxer: 'aac' as const }, { codec: 'opus', muxer: 'opus' as const }]) {
    try {
      const r = await AE.isConfigSupported({ codec: c.codec, sampleRate: SR, numberOfChannels: 2, bitrate: 160_000 });
      if (r?.supported) return c;
    } catch { /* next */ }
  }
  return null;
}

const abortErr = () => new DOMException('Cancelled', 'AbortError');

async function pickCodec(): Promise<{ codec: string; muxer: 'avc' | 'vp9' } | null> {
  const VE = (globalThis as any).VideoEncoder;
  if (!VE || !(globalThis as any).VideoFrame) return null;
  const tries: { codec: string; muxer: 'avc' | 'vp9' }[] = [
    { codec: 'avc1.640028', muxer: 'avc' },
    { codec: 'avc1.4d0028', muxer: 'avc' },
    { codec: 'avc1.42e028', muxer: 'avc' },
    { codec: 'vp09.00.31.08', muxer: 'vp9' },
  ];
  for (const c of tries) {
    try {
      const r = await VE.isConfigSupported({ codec: c.codec, width: W, height: H, bitrate: 3_500_000, framerate: FPS });
      if (r?.supported) return c;
    } catch { /* next */ }
  }
  return null;
}

/** Renders the whole game. `onProgress(0..1)`. */
export const STAGE_KEY = 'chesslens:video-stage';
/** Remembers the step a video is at (cleared when it ends), so a crash can be reported on the next try. */
export function videoStage(stage: string | null) {
  try { if (stage) localStorage.setItem(STAGE_KEY, stage); else localStorage.removeItem(STAGE_KEY); } catch { /* ignore */ }
}

export async function renderGameVideo(a: AnalysisResult, opt: VideoOptions, onProgress?: (f: number) => void): Promise<VideoResult> {
  if (!a.moves.length) throw new Error('This game has no moves.');
  const [pieces, icons] = await Promise.all([loadPieces(), loadIcons()]);
  const assets = { pieces, icons };
  const tl = buildTimeline(a, opt);
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const frames = Math.ceil(tl.total * FPS);

  // edit style: the last frame is blended over the new one while the camera swings (motion blur)
  const prev = document.createElement('canvas');
  prev.width = W; prev.height = H;
  const pctx = prev.getContext('2d')!;
  const paint = (t: number, first: boolean) => {
    if (!tl.edit) { drawFrame(ctx, t, a, tl, assets, opt); return; }
    drawEditFrame(ctx, t, a, tl, assets, opt);
    // blur only while the camera swings into or out of a big moment
    const si = tl.steps.findIndex((s) => s.start <= t && t < s.start + 0.3);
    const st = si >= 0 ? tl.steps[si] : null;
    const bigAt = (i: number) => i >= 0 && !!tl.steps[i] && (tl.steps[i].mate || BIG.has(tl.steps[i].quality));
    const blur = first || !st || !(bigAt(si) || bigAt(si - 1)) ? 0 : 0.45 * (1 - (t - st.start) / 0.3);
    if (blur > 0.02) { ctx.globalAlpha = blur; ctx.drawImage(prev, 0, 0); ctx.globalAlpha = 1; }
    pctx.drawImage(canvas, 0, 0);
  };

  onProgress?.(0.01);
  let audio: AudioBuffer | null = null;
  videoStage(`making the sound (${Math.round(tl.total)} s)`);
  try { audio = await renderSoundtrack(tl, opt.music !== false, opt.sound); } catch { audio = null; }

  const codec = await pickCodec();
  if (codec) {
    const acodec = audio ? await pickAudioCodec() : null;
    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: { codec: codec.muxer, width: W, height: H, frameRate: FPS },
      ...(acodec && audio ? { audio: { codec: acodec.muxer, numberOfChannels: 2, sampleRate: SR } } : {}),
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });
    let failure: any = null;

    // sound first (fast), then the pictures
    if (acodec && audio) {
      const AE = (globalThis as any).AudioEncoder, AD = (globalThis as any).AudioData;
      const aenc = new AE({ output: (chunk: any, meta: any) => muxer.addAudioChunk(chunk, meta), error: (e: any) => { failure = e; } });
      videoStage('encoding the sound');
      aenc.configure({ codec: acodec.codec, sampleRate: SR, numberOfChannels: 2, bitrate: 160_000 });
      const L = audio.getChannelData(0), R = audio.numberOfChannels > 1 ? audio.getChannelData(1) : L;
      const N = 4800;
      for (let i = 0; i < L.length; i += N) {
        const n = Math.min(N, L.length - i);
        const data = new Float32Array(n * 2);
        data.set(L.subarray(i, i + n), 0); data.set(R.subarray(i, i + n), n);
        const ad = new AD({ format: 'f32-planar', sampleRate: SR, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((i / SR) * 1e6), data });
        aenc.encode(ad); ad.close();
        if (aenc.encodeQueueSize > 20) await new Promise((r) => setTimeout(r, 2));
      }
      await aenc.flush(); aenc.close();
      if (failure) failure = null; // no sound is better than no video
    }

    const VE = (globalThis as any).VideoEncoder;
    const enc = new VE({
      output: (chunk: any, meta: any) => muxer.addVideoChunk(chunk, meta),
      error: (e: any) => { failure = e; },
    });
    enc.configure({ codec: codec.codec, width: W, height: H, bitrate: 2_500_000, framerate: FPS, ...(codec.muxer === 'avc' ? { avc: { format: 'avc' } } : {}) });
    for (let i = 0; i < frames; i++) {
      if (opt.signal?.aborted) { try { enc.close(); } catch { /* */ } throw abortErr(); }
      if (failure) throw failure;
      paint(i / FPS, i === 0);
      const vf = new (globalThis as any).VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
      enc.encode(vf, { keyFrame: i % (FPS * 2) === 0 });
      vf.close();
      while (enc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 4));
      if (i % 150 === 0) videoStage(`drawing frame ${i} of ${frames}`);
      if (i % 10 === 0) { onProgress?.(0.02 + 0.98 * (i / frames)); await new Promise((r) => setTimeout(r, 0)); }
    }
    videoStage('finishing the file');
    await enc.flush();
    if (failure) throw failure;
    enc.close();
    muxer.finalize();
    onProgress?.(1);
    return { blob: new Blob([target.buffer], { type: 'video/mp4' }), mime: 'video/mp4', ext: 'mp4', seconds: tl.total };
  }

  // Fallback: record the canvas (and the soundtrack) in real time.
  const MR = (globalThis as any).MediaRecorder;
  if (!MR || !(canvas as any).captureStream) throw new Error('This phone cannot make videos (no video encoder).');
  const mime = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MR.isTypeSupported?.(m)) || 'video/webm';
  const stream: MediaStream = (canvas as any).captureStream(FPS);
  let actx: AudioContext | null = null;
  let src: AudioBufferSourceNode | null = null;
  if (audio) {
    try {
      actx = new AudioContext({ sampleRate: SR });
      const dest = actx.createMediaStreamDestination();
      src = actx.createBufferSource(); src.buffer = audio; src.connect(dest);
      dest.stream.getAudioTracks().forEach((tr) => stream.addTrack(tr));
    } catch { actx = null; src = null; }
  }
  const rec = new MR(stream, { mimeType: mime, videoBitsPerSecond: 4_000_000 });
  const parts: Blob[] = [];
  rec.ondataavailable = (e: any) => { if (e.data?.size) parts.push(e.data); };
  const stopped = new Promise<void>((r) => { rec.onstop = () => r(); });
  paint(0, true);
  rec.start(500);
  src?.start();
  const t0 = performance.now();
  await new Promise<void>((resolve, reject) => {
    const tick = () => {
      if (opt.signal?.aborted) { try { rec.stop(); } catch { /* */ } reject(abortErr()); return; }
      const t = (performance.now() - t0) / 1000;
      paint(Math.min(t, tl.total), false);
      onProgress?.(Math.min(1, t / tl.total));
      if (t >= tl.total) { resolve(); return; }
      setTimeout(tick, 1000 / FPS);
    };
    tick();
  }).finally(() => { try { src?.stop(); } catch { /* */ } void actx?.close(); });
  rec.stop();
  await stopped;
  stream.getTracks().forEach((tr: MediaStreamTrack) => tr.stop());
  const type = mime.split(';')[0];
  return { blob: new Blob(parts, { type }), mime: type, ext: type === 'video/mp4' ? 'mp4' : 'webm', seconds: tl.total };
}

/** A safe file name: "ChessLens_Alice_vs_Bob_2026-12-08.mp4". */
export function videoFileName(a: AnalysisResult, ext: string): string {
  const g = a.game as any;
  const clean = (s: string) => String(s || '').replace(/[^\w-]+/g, '_').replace(/_+/g, '_').slice(0, 24) || 'Player';
  const d = new Date().toISOString().slice(0, 10);
  return `ChessLens_${clean(g.white)}_vs_${clean(g.black)}_${d}.${ext}`;
}
