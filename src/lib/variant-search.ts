/**
 * The computer opponent for the classic variants: alpha-beta search with iterative deepening and a capture
 * search, over ffish's move generation, with a hand-written evaluation for each variant (what wins there:
 * the hill, checks, the 8th rank, losing pieces...). Runs in a Web Worker (variant-bot.worker.ts).
 */
import type { Board } from 'ffish-es6';
import type { VariantId } from './classic-variants';

export type BotLevel = 'easy' | 'medium' | 'hard';

const VAL: Record<string, number> = { p: 100, n: 300, b: 320, r: 500, q: 900, k: 0 };
const WIN = 100_000;

class Timeout extends Error {}

function expandRows(place: string): string[] {
  return place.split('/').map((r) => r.replace(/\d/g, (d) => '.'.repeat(Number(d))).replace(/\*/g, '.'));
}

/** Evaluation in centipawns from White's point of view. */
export function evaluate(variant: VariantId, fen: string): number {
  const parts = fen.split(' ');
  const raw = parts[0];
  const pocket = (raw.match(/\[(.*)\]$/) ?? [, ''])[1] ?? '';
  const rows = expandRows(raw.replace(/\[.*\]$/, '').replace(/~/g, ''));
  let s = 0;
  const count: Record<string, number> = {};
  let kw: [number, number] | null = null, kb: [number, number] | null = null;
  let nw = 0, nb = 0;
  for (let r = 0; r < 8; r++) {
    const row = rows[r] ?? '';
    for (let f = 0; f < 8; f++) {
      const ch = row[f];
      if (!ch || ch === '.') continue;
      const white = ch === ch.toUpperCase();
      const t = ch.toLowerCase();
      const sign = white ? 1 : -1;
      count[ch] = (count[ch] ?? 0) + 1;
      if (white) nw++; else nb++;
      if (t === 'k') { if (white) kw = [r, f]; else kb = [r, f]; }
      let v = VAL[t] ?? 0;
      const centre = 3.5 - Math.max(Math.abs(3.5 - r), Math.abs(3.5 - f)); // 0 (edge) .. 3 (centre)
      if (t === 'n' || t === 'b') v += centre * 8;
      if (t === 'p') {
        const adv = white ? 6 - r : r - 1; // squares advanced
        v += adv * (variant === 'torpedo' ? 9 : 5) + (f > 1 && f < 6 ? centre * 3 : 0);
      }
      if (variant === 'extinction' && t === 'k') v = 400;
      s += sign * v;
    }
  }
  if (variant === 'antichess') {
    // fewer pieces is better; cheap pieces are easier to give away
    return (nb - nw) * 120;
  }
  if (variant === 'crazyhouse') {
    for (const ch of pocket) s += (ch === ch.toUpperCase() ? 1 : -1) * (VAL[ch.toLowerCase()] ?? 0) * 0.9;
  }
  if (variant === 'kingofthehill') {
    const hill = (k: [number, number] | null) => (k ? 6 - (Math.max(0, Math.abs(3.5 - k[0]) - 0.5) + Math.max(0, Math.abs(3.5 - k[1]) - 0.5)) : 0);
    s += hill(kw) * 22 - hill(kb) * 22;
  }
  if (variant === '3check') {
    const m = fen.match(/ (\d)\+(\d) /);
    if (m) {
      const bonus = [0, 160, 480, 0];
      s += bonus[3 - Number(m[1])] - bonus[3 - Number(m[2])];
    }
  }
  if (variant === 'racingkings') {
    const prog = (k: [number, number] | null) => (k ? 7 - k[0] : 0);
    s = s * 0.3 + (prog(kw) - prog(kb)) * 140;
  }
  if (variant === 'extinction') {
    for (const t of 'kqrbnp') {
      if ((count[t.toUpperCase()] ?? 0) === 1) s -= t === 'p' ? 60 : 180;
      if ((count[t] ?? 0) === 1) s += t === 'p' ? 60 : 180;
    }
  }
  if (variant === 'trapdoor' && !raw.includes('*')) {
    // Before the ring drops (after Black's 12th move): pieces on the edge will be lost, a king there loses.
    const ply = (Number(parts[5] ?? 1) - 1) * 2 + (parts[1] === 'b' ? 1 : 0);
    const past = ply >= 24; // the search looked beyond the drop on the board without walls
    const w = past ? 1 : Math.max(0, (ply - 6) / 18);
    const kw8 = Math.min(1, ply / 22);
    let wFalls = false, bFalls = false;
    for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      if (r !== 0 && r !== 7 && f !== 0 && f !== 7) continue;
      const ch = rows[r]?.[f];
      if (!ch || ch === '.') continue;
      const white = ch === ch.toUpperCase();
      const t = ch.toLowerCase();
      if (t === 'k') {
        if (white) wFalls = true; else bFalls = true;
        // no empty inner square next to it: it needs moves to make room first
        let exit = false;
        for (let dr = -1; dr <= 1; dr++) for (let df = -1; df <= 1; df++) {
          const rr = r + dr, ff = f + df;
          if (rr >= 1 && rr <= 6 && ff >= 1 && ff <= 6 && rows[rr]?.[ff] === '.') exit = true;
        }
        if (!exit && !past) s += (white ? -1 : 1) * 350 * kw8;
      }
      s += (white ? -1 : 1) * (t === 'k' ? 120 + 1400 * kw8 * kw8 : (VAL[t] ?? 0) * (past ? 1 : 0.6 * w));
    }
    if (past && (wFalls || bFalls)) return wFalls && bFalls ? 0 : wFalls ? -50_000 : 50_000;
  }
  if (variant === 'horde' && nw > 0) s += 40; // the horde's pawn mass is worth a bit more than its count
  return s;
}

interface SearchOpts { variant: VariantId; level: BotLevel }

/** The bot's move for the position on `b` (b is left as it was). */
export function chooseMove(b: Board, { variant, level }: SearchOpts): string | null {
  const root = b.legalMoves().split(' ').filter(Boolean);
  if (root.length === 0) return null;
  if (root.length === 1) return root[0];
  const limitMs = level === 'easy' ? 150 : level === 'medium' ? 700 : 2200;
  const maxDepth = level === 'easy' ? 2 : level === 'medium' ? 5 : 10;
  const deadline = Date.now() + limitMs;
  const noise = level === 'easy' ? 120 : level === 'medium' ? 12 : 0;
  let nodes = 0;
  const qLimit = variant === 'antichess' ? 0 : 4;

  const terminal = (ply: number): number => {
    const r = b.result();
    if (r === '1/2-1/2' || r === '*') return 0;
    const whiteWon = r === '1-0';
    const stmWhite = b.turn();
    return (whiteWon === stmWhite ? 1 : -1) * (WIN - ply);
  };
  const stat = () => (b.turn() ? 1 : -1) * evaluate(variant, b.fen());
  const tick = () => { if ((++nodes & 1023) === 0 && Date.now() > deadline) throw new Timeout(); };
  // Trap Door: the drop (after Black's 12th move) ends the line - score it there, before anyone can step off the edge
  const atDrop = variant === 'trapdoor'
    ? () => { const f = b.fen(); if (f.includes('*')) return false; const p = f.split(' '); return (Number(p[5]) - 1) * 2 + (p[1] === 'b' ? 1 : 0) >= 24; }
    : () => false;

  function order(moves: string[], first?: string): string[] {
    const cap: string[] = [], quiet: string[] = [];
    for (const m of moves) {
      if (m === first) continue;
      if (m.length > 4 && !m.includes('@')) cap.push(m); // promotions
      else if (b.isCapture(m)) cap.push(m);
      else quiet.push(m);
    }
    return first && moves.includes(first) ? [first, ...cap, ...quiet] : [...cap, ...quiet];
  }

  function qsearch(alpha: number, beta: number, ply: number, qd: number): number {
    tick();
    const moves = b.legalMoves().split(' ').filter(Boolean);
    if (moves.length === 0) return terminal(ply);
    if (atDrop()) return stat();
    const stand = stat();
    if (qd <= 0) return stand;
    if (stand >= beta) return stand;
    if (stand > alpha) alpha = stand;
    for (const m of moves) {
      if (!b.isCapture(m)) continue;
      b.push(m);
      const sc = -qsearch(-beta, -alpha, ply + 1, qd - 1);
      b.pop();
      if (sc >= beta) return sc;
      if (sc > alpha) alpha = sc;
    }
    return alpha;
  }

  function search(depth: number, alpha: number, beta: number, ply: number): number {
    tick();
    const moves = b.legalMoves().split(' ').filter(Boolean);
    if (moves.length === 0) return terminal(ply);
    if (atDrop()) return stat();
    if (depth <= 0) return qsearch(alpha, beta, ply, qLimit);
    let best = -Infinity;
    for (const m of order(moves)) {
      b.push(m);
      const sc = -search(depth - 1, -beta, -alpha, ply + 1);
      b.pop();
      if (sc > best) best = sc;
      if (sc > alpha) alpha = sc;
      if (alpha >= beta) break;
    }
    return best;
  }

  let bestMove = root[Math.floor(Math.random() * root.length)];
  let scores: Map<string, number> = new Map();
  for (let depth = 1; depth <= maxDepth; depth++) {
    const now: Map<string, number> = new Map();
    let alpha = -Infinity;
    const plyBefore = b.gamePly();
    try {
      for (const m of order(root, bestMove)) {
        b.push(m);
        const sc = -search(depth - 1, -Infinity, -alpha + noise, 1);
        b.pop();
        now.set(m, sc);
        if (sc > alpha) alpha = sc;
      }
    } catch (e) {
      if (!(e instanceof Timeout)) throw e;
      while (b.gamePly() > plyBefore) b.pop();
      break;
    }
    scores = now;
    bestMove = [...now.entries()].sort((a, c) => c[1] - a[1])[0][0];
    if (Math.abs(now.get(bestMove) ?? 0) > WIN - 1000) break; // a forced win or loss was found
    if (Date.now() > deadline) break;
  }
  if (noise > 0 && scores.size > 1) {
    // easier levels: pick at random among moves close to the best one
    const top = Math.max(...scores.values());
    if (top < WIN - 1000) {
      const ok = [...scores.entries()].filter(([, s]) => s >= top - noise).map(([m]) => m);
      bestMove = ok[Math.floor(Math.random() * ok.length)];
    }
  }
  return bestMove;
}
