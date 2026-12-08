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

export interface VideoOptions {
  orientation: 'white' | 'black';
  /** Shown on the end card (the numbers the analysis screen shows). */
  accuracy: { white: number; black: number };
  /** Label for each move (defaults to the stored one). */
  qualityOf?: (m: AnalyzedMove) => MoveQuality;
  /** 'normal' ≈ 1 s a move, 'fast' ≈ 0.55 s. */
  speed?: 'normal' | 'fast';
  signal?: AbortSignal;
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

function buildTimeline(a: AnalysisResult, opt: VideoOptions) {
  const fast = opt.speed === 'fast';
  const SLIDE = fast ? 0.22 : 0.3, HOLD = fast ? 0.33 : 0.62, EXTRA = fast ? 0.7 : 1.1;
  const INTRO = 1.6, OUTRO = 3.6;
  const steps: Step[] = [];
  let t = INTRO;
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
    const hold = HOLD + (CC_NOTABLE.has(q) ? EXTRA : 0);
    steps.push({
      move: m, quality: q, before, after, slides, captured, from, to,
      bestArrow: showBest ? { from: best!.slice(0, 2), to: best!.slice(2, 4) } : null,
      bestSan: showBest ? sanOf(m.fenBefore, best!) : null,
      start: t, slideEnd: t + SLIDE, end: t + SLIDE + hold,
    });
    t += SLIDE + hold;
  }
  return { steps, introEnd: INTRO, outroStart: t, total: t + OUTRO };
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
export async function renderGameVideo(a: AnalysisResult, opt: VideoOptions, onProgress?: (f: number) => void): Promise<VideoResult> {
  if (!a.moves.length) throw new Error('This game has no moves.');
  const [pieces, icons] = await Promise.all([loadPieces(), loadIcons()]);
  const assets = { pieces, icons };
  const tl = buildTimeline(a, opt);
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  const frames = Math.ceil(tl.total * FPS);

  const codec = await pickCodec();
  if (codec) {
    const target = new ArrayBufferTarget();
    const muxer = new Muxer({ target, video: { codec: codec.muxer, width: W, height: H, frameRate: FPS }, fastStart: 'in-memory' });
    let failure: any = null;
    const VE = (globalThis as any).VideoEncoder;
    const enc = new VE({
      output: (chunk: any, meta: any) => muxer.addVideoChunk(chunk, meta),
      error: (e: any) => { failure = e; },
    });
    enc.configure({ codec: codec.codec, width: W, height: H, bitrate: 3_500_000, framerate: FPS, ...(codec.muxer === 'avc' ? { avc: { format: 'avc' } } : {}) });
    for (let i = 0; i < frames; i++) {
      if (opt.signal?.aborted) { try { enc.close(); } catch { /* */ } throw abortErr(); }
      if (failure) throw failure;
      drawFrame(ctx, i / FPS, a, tl, assets, opt);
      const vf = new (globalThis as any).VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
      enc.encode(vf, { keyFrame: i % (FPS * 2) === 0 });
      vf.close();
      while (enc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 4));
      if (i % 10 === 0) { onProgress?.(i / frames); await new Promise((r) => setTimeout(r, 0)); }
    }
    await enc.flush();
    if (failure) throw failure;
    enc.close();
    muxer.finalize();
    onProgress?.(1);
    return { blob: new Blob([target.buffer], { type: 'video/mp4' }), mime: 'video/mp4', ext: 'mp4', seconds: tl.total };
  }

  // Fallback: record the canvas in real time.
  const MR = (globalThis as any).MediaRecorder;
  if (!MR || !(canvas as any).captureStream) throw new Error('This phone cannot make videos (no video encoder).');
  const mime = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MR.isTypeSupported?.(m)) || 'video/webm';
  const stream = (canvas as any).captureStream(FPS);
  const rec = new MR(stream, { mimeType: mime, videoBitsPerSecond: 3_500_000 });
  const parts: Blob[] = [];
  rec.ondataavailable = (e: any) => { if (e.data?.size) parts.push(e.data); };
  const stopped = new Promise<void>((r) => { rec.onstop = () => r(); });
  drawFrame(ctx, 0, a, tl, assets, opt);
  rec.start(500);
  const t0 = performance.now();
  await new Promise<void>((resolve, reject) => {
    const tick = () => {
      if (opt.signal?.aborted) { try { rec.stop(); } catch { /* */ } reject(abortErr()); return; }
      const t = (performance.now() - t0) / 1000;
      drawFrame(ctx, Math.min(t, tl.total), a, tl, assets, opt);
      onProgress?.(Math.min(1, t / tl.total));
      if (t >= tl.total) { resolve(); return; }
      setTimeout(tick, 1000 / FPS);
    };
    tick();
  });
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
