import { useMemo, useRef, useState, useEffect, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Chess, type Square } from 'chess.js';
import { ChessBoard } from './ChessBoard';
import { EvalBar } from './Evalbar';
import { EvalGraph } from './EvalGraph';
import { MoveList } from './MoveList';
import { CoachBubble } from './CoachBubble';
import { BrilliantLineButton } from './BrilliantLineButton';
import { GameEndBoard, detectGameEnd } from './GameEndBoard';
import { CapturedPieces } from './CapturedPieces';
import { CoachSquares } from './CoachSquares';
import { detectKnightFork } from '@/lib/knight-fork';
import { formatEval, evalToPawns, analyzePosition } from '@/lib/engine';
import { classifyMove } from '@/lib/analysis';
import { fetchChesscomAccuracy } from '@/lib/chesscom';
import { addSample, loadModel } from '@/lib/accuracy-model';
import { accuracyOf, phaseAccuracies, loadMethod, saveMethod, type AccuracyMethod } from '@/lib/game-phases';
import { estimateGameRatings, browserRunner, type MaiaEstimate } from '@/lib/maia-elo';
import { useElementSize } from '@/lib/useElementSize';
import { getUsername, setUsername, youSide as sideOfUser } from '@/lib/player';
import { offerCoachMove } from '@/lib/coach-bus';
import { GameCoach, CoachModeTabs, type CoachMode } from '@/components/GameCoach';
import { getGameOutcome } from '@/lib/outcome';
import { sceneSquares, sceneLines, type SceneLine, type ExplainInput, type Scene, type SceneArrow, type SceneEval } from '@/lib/coach-explain';
import type { AnalysisResult, AnalyzedMove, MoveQuality, PieceColor } from '@/lib/types';
import { isNeon, appRules } from '@/skin';
import { CcBadge, CC_SHOWN } from '@/components/CcBadge';
import { EngineLines } from '@/components/EngineLines';
import { GameVideoSheet } from '@/components/GameVideo';
import { Film } from 'lucide-react';
import {
  ChevronLeft, ChevronRight, AlertTriangle, Target, TrendingUp, Award,
  CheckCircle2, ThumbsUp, Minus, BookOpen, AlertCircle, XCircle, RotateCcw,
  Info, X, Star, HelpCircle, Sparkles, Zap, Maximize2, ChevronsLeft, ChevronsRight, Play, Pause, Loader2, SlidersHorizontal, Layers, GraduationCap, RefreshCw,
} from 'lucide-react';

const QUALITY_META: Record<MoveQuality, { color: string; bg: string; icon: any; label: string }> = {
  brilliant: { color: '#26c2a3', bg: '#26c2a320', icon: Star, label: 'Brilliant' },
  best:      { color: '#81b64c', bg: '#81b64c20', icon: Star, label: 'Best' },
  great:     { color: '#749bbf', bg: '#749bbf20', icon: ThumbsUp, label: 'Great' },
  excellent: { color: '#96bc4b', bg: '#96bc4b20', icon: CheckCircle2, label: 'Excellent' },
  good:      { color: '#95b3b8', bg: '#95b3b820', icon: Minus, label: 'Good' },
  interesting:{ color: '#c070d8', bg: '#c070d820', icon: Sparkles, label: 'Interesting' },
  forced:    { color: '#8b9aa5', bg: '#8b9aa520', icon: Minus, label: 'Forced' },
  novelty:   { color: '#3d8fd6', bg: '#3d8fd620', icon: BookOpen, label: 'Novelty' },
  forcedLoss:{ color: '#a0706c', bg: '#a0706c20', icon: Minus, label: 'Forced (lost)' },
  book:      { color: '#a88865', bg: '#a8886520', icon: BookOpen, label: 'Book' },
  inaccuracy:{ color: '#f7c631', bg: '#f7c63120', icon: AlertCircle, label: 'Inaccuracy' },
  mistake:   { color: '#ffa459', bg: '#ffa45920', icon: AlertTriangle, label: 'Mistake' },
  blunder:   { color: '#fa412d', bg: '#fa412d20', icon: XCircle, label: 'Blunder' },
  miss:      { color: '#e040fb', bg: '#e040fb20', icon: HelpCircle, label: 'Miss' },
};


interface ExploreReview {
  status: 'loading' | 'done' | 'error';
  san: string;
  color: PieceColor;
  quality?: MoveQuality;
  evalLoss?: number | null;
  winPercentLoss?: number | null;
  isBest?: boolean;
  bestMoveUci?: string | null;
  /** the engine's evaluation after the move (drives the eval bar while exploring) */
  evalAfter?: EngineEval | null;
}

/** One free move made while exploring, plus its (possibly still-loading) engine review. Forms an undo/redo stack. */
interface ExploreStep {
  id: number;
  fenBefore: string;
  fenAfter: string;
  from: Square;
  to: Square;
  promotion?: string;
  san: string;
  color: PieceColor;
  review: ExploreReview;
}

/** Short human blurb for a move quality — used for both the game-line coach card and free-move review. */
function qualityBlurb(quality: MoveQuality, isBest: boolean): string {
  switch (quality) {
    case 'blunder': return 'This is a serious mistake that changes the evaluation significantly.';
    case 'mistake': return 'This move gives away some of the advantage.';
    case 'inaccuracy': return 'A better move was available, but this is playable.';
    case 'best': return 'The best move in this position!';
    case 'brilliant': return 'A stunning move that finds a difficult tactical solution.';
    case 'great': return 'A critical move: the only move (or one of very few) that solves the problem or keeps the advantage here.';
    case 'excellent': return isBest ? "This was the engine's top choice — excellent play." : 'A very strong move, close to the best.';
    case 'good': return 'A solid move that maintains the position.';
    case 'book': return 'A known opening move.';
    case 'miss': return 'A tactical opportunity was missed.';
    default: return '';
  }
}

/**
 * Fix engine mislabels: delivering checkmate is never a blunder/mistake.
 */

/** Position key: board + side + castling + ep (ignore move clocks). */
function fenKey(fen: string): string {
  return fen.split(/\s+/).slice(0, 4).join(' ');
}

type OpeningHit = { eco: string; name: string };

/** In-memory ECO book: fenKey → opening. Loaded once from lichess-org/chess-openings. */
let openingBookPromise: Promise<Map<string, OpeningHit>> | null = null;
const OPENING_TSV_URLS = [
  'https://raw.githubusercontent.com/lichess-org/chess-openings/master/a.tsv',
  'https://raw.githubusercontent.com/lichess-org/chess-openings/master/b.tsv',
  'https://raw.githubusercontent.com/lichess-org/chess-openings/master/c.tsv',
  'https://raw.githubusercontent.com/lichess-org/chess-openings/master/d.tsv',
  'https://raw.githubusercontent.com/lichess-org/chess-openings/master/e.tsv',
];

async function loadOpeningBook(): Promise<Map<string, OpeningHit>> {
  const map = new Map<string, OpeningHit>();
  const results = await Promise.all(
    OPENING_TSV_URLS.map(async (url) => {
      try {
        const res = await fetch(url);
        if (!res.ok) return '';
        return await res.text();
      } catch {
        return '';
      }
    })
  );

  for (const text of results) {
    if (!text) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('eco')) continue;
      // TSV: eco \t name \t pgn
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const eco = parts[0].trim();
      const name = parts[1].trim();
      const pgn = parts[2].trim();
      if (!eco || !name || !pgn) continue;
      try {
        const chess = new Chess();
        // PGN moves like "1. e4 e5 2. Nf3" — strip move numbers
        const tokens = pgn
          .replace(/\d+\./g, ' ')
          .replace(/\.\.\./g, ' ')
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        for (const san of tokens) {
          const moved = chess.move(san);
          if (!moved) break;
        }
        const key = fenKey(chess.fen());
        // Prefer longer / more specific names: always overwrite so last (often more specific) wins,
        // but keep first if same length name is shorter — actually keep the one already there if
        // the new name is a prefix; otherwise take the new entry (variation names are longer).
        const prev = map.get(key);
        if (!prev || name.length >= prev.name.length) {
          map.set(key, { eco, name });
        }
      } catch {
        /* skip broken line */
      }
    }
  }
  return map;
}

function getOpeningBook(): Promise<Map<string, OpeningHit>> {
  if (!openingBookPromise) openingBookPromise = loadOpeningBook();
  return openingBookPromise;
}

/** Deepest opening match along the move list up to `upToIndex` (inclusive). */
function findOpeningForMoves(
  book: Map<string, OpeningHit>,
  moves: AnalyzedMove[],
  upToIndex: number
): OpeningHit | null {
  if (!book.size || moves.length === 0) return null;
  let best: OpeningHit | null = null;
  try {
    const chess = new Chess();
    const end = Math.min(upToIndex, moves.length - 1);
    for (let i = 0; i <= end; i++) {
      const m = moves[i];
      if (!chess.move(m.san)) break;
      const hit = book.get(fenKey(chess.fen()));
      if (hit) best = hit;
    }
  } catch {
    return best;
  }
  return best;
}

/** True when this move delivered checkmate (SAN "#" or the resulting position is mate). */
function deliversMate(move: { san?: string; fenAfter?: string }): boolean {
  if (move.san && move.san.includes('#')) return true;
  try {
    return !!move.fenAfter && new Chess(move.fenAfter).isCheckmate();
  } catch {
    return false;
  }
}

/** Eval in pawns from the mover's point of view (mate = ±100). Evals are stored from White's view. */
function moverPawns(ev: any, color: 'w' | 'b'): number | null {
  if (!ev) return null;
  let white: number;
  if (typeof ev.mate === 'number' && ev.mate !== 0) {
    white = ev.mate > 0 ? 100 : -100;
  } else {
    try {
      white = evalToPawns(ev);
    } catch {
      return null;
    }
    if (typeof white !== 'number' || !Number.isFinite(white)) return null;
  }
  return color === 'w' ? white : -white;
}

/**
 * A "Miss" is letting a winning/clearly better position slip WITHOUT falling into a bad one
 * (e.g. skipping a winning tactic or a mate, but still fine afterwards).
 * A "Blunder" is a move that leaves you worse/losing. So blunder/mistake labels on a move where the
 * mover was winning before and is still OK after are really misses.
 */
function looksLikeMiss(move: AnalyzedMove): boolean {
  const before = moverPawns(move.evalBefore, move.color as 'w' | 'b');
  const after = moverPawns(move.evalAfter, move.color as 'w' | 'b');
  if (before == null || after == null) return false;
  return before >= 1.2 && after >= -0.6 && after < before - 0.3;
}

/**
 * Soften over-harsh engine labels and fix obvious misclassifications.
 *
 * Chess.com-style eval-loss bands (pawns, player perspective):
 *   ≤ 0.25  → not a real error (good / book / excellent stay)
 *   ≤ 0.80  → inaccuracy at worst
 *   ≤ 1.80  → mistake at worst
 *   > 1.80  → blunder is fair
 */
function correctedQuality(move: AnalyzedMove): MoveQuality {
  // 0) Book moves stay book, even if they also happen to be engine's top choice
  if (move.quality === 'book') return 'book';
  // app labels (forced / novelty / interesting) are final
  if (['forced', 'forcedLoss', 'novelty', 'interesting'].includes(move.quality)) return move.quality;

  // 1) Engine's top choice → Best (keep brilliant/great)
  const engineBest = move.evalBefore?.bestMove;
  if (engineBest && engineBest.length >= 4) {
    try {
      const chess = new Chess(move.fenBefore);
      const played = chess.move(move.san);
      if (played) {
        const playedUci = played.from + played.to + (played.promotion || '');
        const same =
          playedUci.slice(0, 4) === engineBest.slice(0, 4) &&
          (playedUci.length <= 4 ||
            engineBest.length <= 4 ||
            playedUci[4] === engineBest[4]);
        if (same) {
          if (move.quality === 'brilliant' || move.quality === 'great') return move.quality;
          return 'best';
        }
      }
    } catch { /* ignore */ }
  }

  // 2) Delivering mate is never a blunder
  if (deliversMate(move)) {
    if (['blunder', 'mistake', 'inaccuracy', 'miss', 'good', 'excellent'].includes(move.quality)) {
      return 'best';
    }
  }
  try {
    const after = new Chess(move.fenAfter);
    if (after.isStalemate() || after.isDraw()) {
      if (move.quality === 'blunder' || move.quality === 'mistake') return 'good';
    }
  } catch { /* ignore */ }

  // 3) Mate score for the mover
  const ev = move.evalAfter as any;
  if (ev && typeof ev.mate === 'number') {
    const mate = ev.mate as number;
    const moverWins =
      (move.color === 'w' && mate > 0) || (move.color === 'b' && mate < 0);
    if (moverWins && ['blunder', 'mistake', 'inaccuracy', 'miss'].includes(move.quality)) {
      return Math.abs(mate) <= 1 ? 'best' : 'excellent';
    }
  }

  // 3b) Winning before and still fine after → it's a Miss, not a Blunder/Mistake
  if ((move.quality === 'blunder' || move.quality === 'mistake') && looksLikeMiss(move)) {
    return 'miss';
  }

  // 4) Soften blunder/mistake/miss when eval loss is small
  const loss =
    typeof move.evalLoss === 'number' && Number.isFinite(move.evalLoss)
      ? Math.abs(move.evalLoss)
      : null;

  if (loss != null) {
    // Tiny loss → never blunder/mistake/miss
    if (loss <= 0.25) {
      if (move.quality === 'blunder' || move.quality === 'mistake' || move.quality === 'miss') {
        return loss <= 0.1 ? 'good' : 'inaccuracy';
      }
    }
    // Small loss → inaccuracy at worst (not blunder/mistake)
    if (loss <= 0.8) {
      if (move.quality === 'blunder' || move.quality === 'mistake') {
        return 'inaccuracy';
      }
      if (move.quality === 'miss' && loss <= 0.5) {
        return 'inaccuracy';
      }
    }
    // Medium loss → mistake at worst (not blunder)
    if (loss <= 1.8) {
      if (move.quality === 'blunder') {
        return 'mistake';
      }
    }
    // Only keep blunder when loss is clearly large (> ~1.8 pawns)
  }

  return move.quality;
}


/**
 * Quality used for accuracy % and game-rating penalties.
 * Keeps engine severity (blunder stays blunder) — only fixes clear bugs
 * (mate delivered, played move == engine best). Does NOT soften blunders
 * into inaccuracies; those soft labels are display-only via correctedQuality.
 */
function scoringQuality(move: AnalyzedMove): MoveQuality {
  // 0) Book moves stay book, even if they also happen to be engine's top choice
  if (move.quality === 'book') return 'book';

  const engineBest = move.evalBefore?.bestMove;
  if (engineBest && engineBest.length >= 4) {
    try {
      const chess = new Chess(move.fenBefore);
      const played = chess.move(move.san);
      if (played) {
        const playedUci = played.from + played.to + (played.promotion || '');
        const same =
          playedUci.slice(0, 4) === engineBest.slice(0, 4) &&
          (playedUci.length <= 4 ||
            engineBest.length <= 4 ||
            playedUci[4] === engineBest[4]);
        if (same) {
          if (move.quality === 'brilliant' || move.quality === 'great') return move.quality;
          return 'best';
        }
      }
    } catch { /* ignore */ }
  }

  if (deliversMate(move)) {
    if (['blunder', 'mistake', 'inaccuracy', 'miss', 'good', 'excellent'].includes(move.quality)) {
      return 'best';
    }
  }

  if ((move.quality === 'blunder' || move.quality === 'mistake') && looksLikeMiss(move)) {
    return 'miss';
  }

  // Only escalate for scoring when the eval swing is clearly severe
  const loss =
    typeof move.evalLoss === 'number' && Number.isFinite(move.evalLoss)
      ? Math.abs(move.evalLoss)
      : null;
  if (loss != null) {
    if (loss > 2.2 && (move.quality === 'inaccuracy' || move.quality === 'mistake')) {
      return 'blunder';
    }
    if (loss > 1.3 && move.quality === 'inaccuracy') {
      return 'mistake';
    }
  }

  return move.quality;
}

/**
 * Game rating from accuracy + player rating + errors.
 * 560/81% ~1100 | 294/65% ~450 | 560/50%+errors ~100
 */
function estimateGameRating(
  accuracy: number,
  playerRating: number | null,
  errors: {
    blunders: number;
    mistakes: number;
    misses: number;
    inaccuracies?: number;
  } = { blunders: 0, mistakes: 0, misses: 0, inaccuracies: 0 }
): number {
  const acc = Math.max(0, Math.min(100, accuracy));
  let baseFromAcc: number;
  if (acc >= 90) baseFromAcc = 1500 + (acc - 90) * 80;
  else if (acc >= 80) baseFromAcc = 1000 + (acc - 80) * 50;
  else if (acc >= 65) baseFromAcc = 450 + (acc - 65) * (550 / 15);
  else if (acc >= 50) baseFromAcc = 200 + (acc - 50) * (250 / 15);
  else baseFromAcc = Math.max(50, acc * 4);

  let rating = baseFromAcc;
  if (playerRating != null && playerRating > 0) {
    const expectedAcc =
      playerRating < 1000
        ? Math.max(40, Math.min(75, 40 + playerRating / 40))
        : Math.max(55, Math.min(95, playerRating / 100 + 64));
    const accDelta = acc - expectedAcc;
    if (accDelta >= 0) {
      const boost = Math.min(500, accDelta * 14);
      rating = Math.max(playerRating, Math.min(baseFromAcc, playerRating + boost));
      if (baseFromAcc > rating) rating = rating + (baseFromAcc - rating) * 0.35;
    } else {
      // Below expected accuracy → always drag rating down
      const drop = Math.min(playerRating - 50, Math.abs(accDelta) * 40);
      rating = Math.max(50, playerRating - drop);
      rating = Math.min(rating, baseFromAcc + playerRating * 0.1);
    }
    if (playerRating < 600) rating = baseFromAcc * 0.65 + rating * 0.35;
  }

  // Errors always lower game rating (never neutral / boost)
  const { blunders, mistakes, misses } = errors;
  const inaccuracies = errors.inaccuracies ?? 0;
  const errorPenalty =
    blunders * 90 +
    mistakes * 55 +
    misses * 45 +
    inaccuracies * 25 +
    (blunders + mistakes >= 4 ? 80 : 0) +
    (blunders >= 2 ? 60 : 0);

  rating = rating - errorPenalty;

  // Floor when the game was messy
  if (acc <= 55 && blunders + mistakes + misses + inaccuracies >= 4) {
    rating = Math.min(rating, 200);
  }
  if (acc <= 50 && blunders >= 2) {
    rating = Math.min(rating, 120);
  }

  // Cap: game rating should not sit far above player rating if there were real errors
  if (playerRating != null && playerRating > 0) {
    const errorCount = blunders + mistakes + misses + inaccuracies;
    if (errorCount >= 3) {
      rating = Math.min(rating, playerRating + 80);
    }
    if (blunders >= 2 || mistakes >= 3) {
      rating = Math.min(rating, playerRating);
    }
  }

  return Math.round(Math.max(50, Math.min(3200, rating)));
}

function pickTimeClass(timeControl?: string | null): 'chess_bullet' | 'chess_blitz' | 'chess_rapid' | 'chess_daily' {
  if (!timeControl) return 'chess_rapid';
  const tc = timeControl.toLowerCase();
  const base = parseInt(tc.split('+')[0], 10);
  if (!Number.isNaN(base)) {
    if (base < 180) return 'chess_bullet';
    if (base < 600) return 'chess_blitz';
    if (base < 1800) return 'chess_rapid';
    return 'chess_daily';
  }
  if (tc.includes('bullet')) return 'chess_bullet';
  if (tc.includes('blitz')) return 'chess_blitz';
  if (tc.includes('rapid')) return 'chess_rapid';
  if (tc.includes('daily') || tc.includes('correspondence')) return 'chess_daily';
  return 'chess_rapid';
}

/** https://api.chess.com/pub/player/{username}/stats */
async function fetchChessComRating(username: string, timeControl?: string | null): Promise<number | null> {
  const clean = username.trim().toLowerCase().replace(/\s+/g, '');
  if (!clean || clean === 'white' || clean === 'black') return null;
  try {
    const res = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(clean)}/stats`, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const preferred = pickTimeClass(timeControl);
    const order = [preferred, 'chess_rapid', 'chess_blitz', 'chess_bullet', 'chess_daily'] as const;
    const seen = new Set<string>();
    for (const key of order) {
      if (seen.has(key)) continue;
      seen.add(key);
      const rating = data?.[key]?.last?.rating;
      if (typeof rating === 'number' && rating > 0) return rating;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Press-and-hold repeat for the Back / Forward buttons: one step on press, then it keeps stepping
 * (slow at first, then faster) while the finger stays down. `step` returns false when it cannot go further.
 */
function useHoldRepeat(step: () => boolean) {
  const stepRef = useRef(step);
  stepRef.current = step;
  const timer = useRef<number | undefined>(undefined);
  const stop = () => { window.clearTimeout(timer.current); timer.current = undefined; };
  useEffect(() => stop, []);
  const schedule = (delay: number, next: number) => {
    timer.current = window.setTimeout(() => {
      if (!stepRef.current()) { stop(); return; }
      schedule(next, Math.max(40, next * 0.9));
    }, delay);
  };
  return {
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      stop();
      if (!stepRef.current()) return;
      schedule(380, 120);
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onPointerLeave: stop,
    onContextMenu: (e: { preventDefault: () => void }) => e.preventDefault(),
    onKeyDown: (e: ReactKeyboardEvent) => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); stepRef.current(); } },
    style: { touchAction: 'none' as const, WebkitTouchCallout: 'none' as const },
  };
}

interface AnalysisViewProps {
  analysis: AnalysisResult;
  currentIndex: number;
  onIndexChange: (index: number) => void;
  /** Engine depth used to review free/explore moves. Defaults to 12 if not provided. */
  depth?: number;
  /** Settings → Advanced coach mode. */
  advancedCoach?: boolean;
  /** Settings → Speak explanations (Puter.js TTS). */
  coachVoice?: boolean;
  coachVoiceName?: string;
  /** Settings switch for the end-of-game animations (default on). */
  endAnimations?: boolean;
  /** Phone layout: lets the Options sheet switch the review to the Coach / Drills tab or re-run the analysis. */
  onViewChange?: (v: 'analysis' | 'coach' | 'drills') => void;
  onReanalyze?: () => void;
}

export function AnalysisView({ analysis, currentIndex, onIndexChange, depth = 12, advancedCoach = false, coachVoice = false, coachVoiceName, endAnimations = true, onViewChange, onReanalyze }: AnalysisViewProps) {
  const [optionsOpen, setOptionsOpen] = useState(false);
  /** App (neon skin) on a phone: the game screen fits the screen, and the details live in tabs under the board. */
  const [neonTab, setNeonTab] = useState<'coach' | 'moves' | 'graph' | 'report'>('coach');
  /** The details sheet: a peek under the board, or pulled up over it to read. */
  const [neonOpen, setNeonOpen] = useState(false);
  const neonTouch = useRef<number | null>(null);
  const [neonBox, setNeonBox] = useState<HTMLDivElement | null>(null);
  const [neonH, setNeonH] = useState(0);
  useEffect(() => {
    if (!neonBox) return;
    const ro = new ResizeObserver(() => setNeonH(neonBox.clientHeight));
    ro.observe(neonBox);
    setNeonH(neonBox.clientHeight);
    return () => ro.disconnect();
  }, [neonBox]);
  // Newest index, updated immediately so fast repeated steps never use a stale value.
  const idxRef = useRef(currentIndex);
  idxRef.current = currentIndex;
  // Explore mode: how many of your own moves are on the board, and how many can be redone (kept current between renders,
  // so a held Back / Forward button never acts on a stale count).
  const exploreArr = useRef<ExploreStep[]>([]);
  const redoArr = useRef<ExploreStep[]>([]);
  /**
   * Back / Forward (buttons, holding them, arrow keys). While you explore your own moves they step through those moves:
   * Back undoes your last one, Forward redoes one you undid. Once you are back on the game position, they move
   * through the game again.
   */
  const stepBy = (d: number) => () => {
    if (d < 0 && exploreArr.current.length > 0) { undoExploreMove(); return true; }
    if (d > 0 && exploreArr.current.length > 0) {
      if (redoArr.current.length === 0) return false; // at the end of your own line
      redoExploreMove();
      return true;
    }
    const next = Math.max(0, Math.min(moves.length - 1, idxRef.current + d));
    if (next === idxRef.current) return false;
    idxRef.current = next;
    onIndexChange(next);
    return true;
  };
  const holdBack = useHoldRepeat(stepBy(-1));
  const holdForward = useHoldRepeat(stepBy(1));
  const coachCardRef = useRef<HTMLDivElement>(null);
  const moves = analysis.moves;
  const move = moves[currentIndex] || null;
  const [videoOpen, setVideoOpen] = useState(false);
  const displayQuality: MoveQuality | null = move ? correctedQuality(move) : null;

  // Who the user is: saved username, matched against the two players of this game.
  const [username, setUsernameState] = useState<string>(() => getUsername());
  const youSide = useMemo(() => sideOfUser(analysis.game, username), [analysis.game, username]);
  function pickYou(side: 'w' | 'b') {
    const name = (side === 'w' ? analysis.game.white : analysis.game.black) || '';
    setUsername(name);
    setUsernameState(name);
  }
  const gameNames = { white: analysis.game.white || 'White', black: analysis.game.black || 'Black' };
  /** Who won (from the PGN result), so the whole-game coach can say what lost the game. */
  const gameWinner = useMemo<'w' | 'b' | 'draw' | null>(() => {
    const w = getGameOutcome(analysis.game).winner;
    return w === 'white' ? 'w' : w === 'black' ? 'b' : w;
  }, [analysis.game]);

  const [orientation, setOrientation] = useState<'white' | 'black'>(() => (sideOfUser(analysis.game, getUsername()) === 'b' ? 'black' : 'white'));
  // Opening a game (or picking who you are): you are at the bottom of the board, the opponent on top.
  useEffect(() => {
    if (youSide) setOrientation(youSide === 'b' ? 'black' : 'white');
  }, [analysis.game.id, youSide]);
  const handleFlip = () => setOrientation((prev) => (prev === 'white' ? 'black' : 'white'));

  const [theaterMode, setTheaterMode] = useState(false);
  const [theaterTab, setTheaterTab] = useState<'moves' | 'details' | 'summary'>('moves');
  const [playing, setPlaying] = useState(false);
  /** 'move' = the per-move advanced coach, 'game' = the whole-game review. */
  const [coachMode, setCoachMode] = useState<CoachMode>('move');
  const [viewport, setViewport] = useState(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  const handleToggleTheater = () => {
    setPlaying(false);
    setTheaterMode((prev) => !prev);
  };

  // Theater mode takes over the whole window: track its size, lock page scroll, Esc to leave.
  useEffect(() => {
    if (!theaterMode) return;
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPlaying(false);
        setTheaterMode(false);
      }
    };
    onResize();
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [theaterMode]);

  // Auto-play through the game (theater mode's play button)
  useEffect(() => {
    if (!playing) return;
    if (currentIndex >= moves.length - 1) {
      setPlaying(false);
      return;
    }
    const t = setTimeout(() => onIndexChange(currentIndex + 1), 900);
    return () => clearTimeout(t);
  }, [playing, currentIndex, moves.length, onIndexChange]);

  const [bestPreview, setBestPreview] = useState<{
    fen: string; from: Square; to: Square; san: string; uci: string; label?: string; arrows?: SceneArrow[];
    /** Squares the coach is talking about (lit up on the board). */
    squares?: Square[];
    /** Whole lines (file / rank / diagonal) the coach is talking about. */
    lines?: SceneLine[];
    /** Engine eval of the coach scene's position: the eval bar follows it. */
    evalInfo?: SceneEval | null;
    /** Stockfish's best move from the coach scene's position. */
    best?: { san: string; uci: string } | null;
    /** Engine verdict on the coach scene's move (best / great / brilliant...): drawn as the badge on the board. */
    quality?: string | null;
  } | null>(null);
  const lineTimerRef = useRef<number | null>(null);

  function stopLine() {
    if (lineTimerRef.current !== null) {
      window.clearTimeout(lineTimerRef.current);
      lineTimerRef.current = null;
    }
  }
  // Stop the line playback when the preview is closed or the component goes away
  useEffect(() => { if (!bestPreview) stopLine(); }, [bestPreview]);
  useEffect(() => stopLine, []);

  // Free-move exploration: leave the game line, try moves, then go back/forward through them
  const [exploreSteps, setExploreSteps] = useState<ExploreStep[]>([]); // moves made, oldest → newest (last = current)
  const [redoSteps, setRedoSteps] = useState<ExploreStep[]>([]); // undone moves, available to redo (last = next to redo)
  const stepIdRef = useRef(0);

  useEffect(() => {
    setBestPreview(null);
    setExploreSteps([]);
    setRedoSteps([]);
  }, [currentIndex]);

  const [openingBook, setOpeningBook] = useState<Map<string, OpeningHit> | null>(null);
  useEffect(() => {
    let cancelled = false;
    getOpeningBook().then((book) => {
      if (!cancelled) setOpeningBook(book);
    });
    return () => { cancelled = true; };
  }, []);

  const liveOpening = useMemo(() => {
    if (!openingBook || moves.length === 0) {
      // Fall back to analysis-provided opening
      if (analysis.opening?.name) {
        return { eco: analysis.opening.eco || '', name: analysis.opening.name };
      }
      return null;
    }
    return findOpeningForMoves(openingBook, moves, currentIndex);
  }, [openingBook, moves, currentIndex, analysis.opening]);

  const currentExploreStep = exploreSteps.length > 0 ? exploreSteps[exploreSteps.length - 1] : null;
  const isExploring = currentExploreStep != null;
  const exploreFen = currentExploreStep?.fenAfter ?? null;
  const exploreLastMove = currentExploreStep ? { from: currentExploreStep.from, to: currentExploreStep.to } : null;
  const exploreReview = currentExploreStep?.review ?? null;
  // eval bar: while exploring, the newest of your moves the engine has already looked at (the game move before that)
  const barEval: EngineEval | null = (() => {
    for (let i = exploreSteps.length - 1; i >= 0; i--) { const ev = exploreSteps[i].review.evalAfter; if (ev) return ev; }
    return move?.evalAfter ?? null;
  })();
  const canExploreUndo = exploreSteps.length > 0;
  const canExploreRedo = redoSteps.length > 0;
  exploreArr.current = exploreSteps;
  redoArr.current = redoSteps;

  function updateStepReview(id: number, review: ExploreReview) {
    setExploreSteps((prev) => prev.map((s) => (s.id === id ? { ...s, review } : s)));
    setRedoSteps((prev) => prev.map((s) => (s.id === id ? { ...s, review } : s)));
  }

  async function reviewStep(step: ExploreStep) {
    try {
      const playedUci = step.from + step.to + (step.promotion || '');
      const [evalBefore, evalAfter] = await Promise.all([
        analyzePosition(step.fenBefore, depth),
        analyzePosition(step.fenAfter, depth),
      ]);
      const { quality, evalLoss, winPercentLoss, isBest } = classifyMove(
        evalBefore,
        evalAfter,
        playedUci,
        step.color,
        false,
        step.san,
        step.fenBefore,
      );
      let finalQuality = quality;
      if (deliversMate({ san: step.san, fenAfter: step.fenAfter })) {
        if (['blunder', 'mistake', 'inaccuracy', 'miss', 'good', 'excellent'].includes(finalQuality)) finalQuality = 'best';
      } else if (finalQuality === 'blunder' || finalQuality === 'mistake') {
        const b = moverPawns(evalBefore, step.color as 'w' | 'b');
        const a = moverPawns(evalAfter, step.color as 'w' | 'b');
        if (b != null && a != null && b >= 1.2 && a >= -0.6 && a < b - 0.3) finalQuality = 'miss';
      }
      updateStepReview(step.id, {
        status: 'done',
        san: step.san,
        color: step.color,
        quality: finalQuality,
        evalLoss,
        winPercentLoss,
        isBest,
        bestMoveUci: evalBefore.bestMove,
        evalAfter,
      });
    } catch {
      updateStepReview(step.id, { status: 'error', san: step.san, color: step.color });
    }
  }

  function handleUserMove(m: { from: Square; to: Square; promotion?: string; san: string; fen: string }) {
    // A piece dragged while the coach is showing a scene is a "Why not this move?" question, not a free exploration step.
    if (bestPreview?.label === 'Coach' && offerCoachMove({ fen: bestPreview.fen, uci: m.from + m.to + (m.promotion ?? '') })) return;
    setPlaying(false);
    setBestPreview(null);
    const beforeFen = exploreFen ?? (move?.fenAfter ?? new Chess().fen());
    const color: PieceColor = beforeFen.split(' ')[1] === 'b' ? 'b' : 'w';
    const step: ExploreStep = {
      id: ++stepIdRef.current,
      fenBefore: beforeFen,
      fenAfter: m.fen,
      from: m.from,
      to: m.to,
      promotion: m.promotion,
      san: m.san,
      color,
      review: { status: 'loading', san: m.san, color },
    };
    setExploreSteps((prev) => [...prev, step]);
    setRedoSteps([]); // making a new move discards any redo history from a prior branch
    reviewStep(step);
  }

  // Undo / redo work on an up-to-date copy of both lists (refs), so quick repeated presses never act on a stale list,
  // and each list is set once (no state update nested inside another one's updater).
  function undoExploreMove() {
    setBestPreview(null);
    const e = exploreArr.current;
    if (!e.length) return;
    const popped = e[e.length - 1];
    exploreArr.current = e.slice(0, -1);
    redoArr.current = [...redoArr.current, popped];
    setExploreSteps(exploreArr.current);
    setRedoSteps(redoArr.current);
  }

  function redoExploreMove() {
    setBestPreview(null);
    const r = redoArr.current;
    if (!r.length) return;
    const popped = r[r.length - 1];
    redoArr.current = r.slice(0, -1);
    exploreArr.current = [...exploreArr.current, popped];
    setExploreSteps(exploreArr.current);
    setRedoSteps(redoArr.current);
  }

  function exitExplore() {
    setExploreSteps([]);
    setRedoSteps([]);
    setBestPreview(null);
  }

  // the latest step function, for the keyboard handler (explore-aware, like the buttons)
  const stepRef = useRef((d: number) => stepBy(d)());
  stepRef.current = (d: number) => stepBy(d)();
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        stepRef.current(1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        stepRef.current(-1);
      } else if (event.key === 'Home') { event.preventDefault(); onIndexChange(0); }
      else if (event.key === 'End') { event.preventDefault(); onIndexChange(moves.length - 1); }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentIndex, moves.length, onIndexChange]);

  const fen = useMemo(() => {
    if (exploreFen) return exploreFen;
    if (bestPreview) return bestPreview.fen;
    if (!move) return new Chess().fen();
    return move.fenAfter;
  }, [move, bestPreview, exploreFen]);

  // Resignation / time-loss board effects (only on the final position, never while exploring)
  const gameEnd = useMemo(() => detectGameEnd(analysis.game, moves), [analysis.game, moves]);
  const atFinalPosition = moves.length > 0 && currentIndex === moves.length - 1 && !isExploring && !bestPreview;

  // Auto-play: 1 second after the analysis opens, jump to the final position so the effect runs by itself.
  useEffect(() => {
    if (!gameEnd || moves.length === 0) return;
    const t = window.setTimeout(() => onIndexChange(moves.length - 1), 1000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analysis]);

  const moveCoords = useMemo(() => {
    if (exploreLastMove) return exploreLastMove;
    if (bestPreview) return { from: bestPreview.from, to: bestPreview.to };
    if (!move) return null;
    try {
      const chess = new Chess(move.fenBefore);
      const result = chess.move(move.san);
      if (result) return { from: result.from as Square, to: result.to as Square };
    } catch {}
    return null;
  }, [move, bestPreview, exploreLastMove]);

  const boardMaxSize = 580;
  const { ref: boardColRef, width: boardRenderedSize } = useElementSize<HTMLDivElement>();
  const boardSize = boardRenderedSize || boardMaxSize;

  const whiteName = analysis.game.white || 'White';
  const blackName = analysis.game.black || 'Black';
  const topName = orientation === 'white' ? blackName : whiteName;
  const bottomName = orientation === 'white' ? whiteName : blackName;
  const topColor: 'white' | 'black' = orientation === 'white' ? 'black' : 'white';
  const bottomColor: 'white' | 'black' = orientation === 'white' ? 'white' : 'black';

  // Eval-based accuracy (same method as the stored analysis): see computeAccuracy in lib/analysis.ts.
  // Bumped whenever the accuracy model learns from a new game, so the estimate is recomputed.
  const [modelVersion, setModelVersion] = useState(0);
  // Which formula: Chess.com-style (fitted on Chess.com reviews, self-calibrating) or Lichess (lila / NoRaincheck chess-accuracy).
  const [accMethod, setAccMethodState] = useState<AccuracyMethod>(loadMethod);
  const setAccMethod = (m: AccuracyMethod) => { setAccMethodState(m); saveMethod(m); };
  const realistic = useMemo(() => accuracyOf(moves, accMethod), [moves, modelVersion, accMethod]); // eslint-disable-line react-hooks/exhaustive-deps
  const phaseAcc = useMemo(() => phaseAccuracies(moves, accMethod), [moves, modelVersion, accMethod]); // eslint-disable-line react-hooks/exhaustive-deps
  // Games reviewed on Chess.com: show Chess.com's own accuracy, so the number is exactly the same as there.
  // It comes from the Chess.com API, or from the player typing it in. Either way the model also learns from it.
  const manualKey = `chesslens.ccAcc.${analysis.game?.id ?? ''}`;
  const readManual = (): { white: number; black: number } | null => {
    try { const v = JSON.parse(localStorage.getItem(manualKey) ?? 'null'); return v && v.white > 0 && v.black > 0 ? v : null; } catch { return null; }
  };
  const [officialAcc, setOfficialAcc] = useState<{ white: number; black: number } | null>(analysis.game?.chesscomAccuracy ?? readManual());
  const learnFrom = (acc: { white: number; black: number }) => {
    if (!moves.length || !analysis.game) return;
    addSample(analysis.game.id, moves, acc);
    setModelVersion((v) => v + 1);
  };
  useEffect(() => {
    let alive = true;
    const known = analysis.game?.chesscomAccuracy ?? readManual();
    setOfficialAcc(known);
    if (known) learnFrom(known);
    // Found on Chess.com (also for pasted PGNs): keep it, so the game shows Chess.com's number from now on, even offline.
    else if (analysis.game) fetchChesscomAccuracy(analysis.game).then((a) => {
      if (!alive || !a) return;
      try { localStorage.setItem(manualKey, JSON.stringify(a)); } catch { /* ignore */ }
      setOfficialAcc(a); learnFrom(a);
    }).catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analysis.game, moves.length]);
  const [enterAcc, setEnterAcc] = useState<{ white: string; black: string } | null>(null);
  const saveManual = () => {
    if (!enterAcc) return;
    const w = parseFloat(enterAcc.white.replace(',', '.')), b = parseFloat(enterAcc.black.replace(',', '.'));
    if (!(w > 0 && w <= 100 && b > 0 && b <= 100)) return;
    const acc = { white: w, black: b };
    try { localStorage.setItem(manualKey, JSON.stringify(acc)); } catch { /* ignore */ }
    setOfficialAcc(acc);
    learnFrom(acc);
    setEnterAcc(null);
  };
  const calibratedOn = useMemo(() => loadModel().samples, [modelVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  // Chess.com's real number wins in Chess.com mode; Lichess mode always shows the Lichess formula.
  const showOfficial = !!officialAcc && accMethod === 'chesscom';
  const whiteAccuracy = showOfficial ? officialAcc!.white : moves.length > 0 ? realistic.white : (analysis.accuracy?.white ?? 0);
  const blackAccuracy = showOfficial ? officialAcc!.black : moves.length > 0 ? realistic.black : (analysis.accuracy?.black ?? 0);
  const accuracySource = showOfficial ? 'Chess.com accuracy' : accMethod === 'lichess' ? 'Accuracy (Lichess)' : 'Accuracy (estimated)';

  const gameAny = analysis.game as any;
  const embeddedWhite: number | null =
    typeof gameAny.whiteRating === 'number' ? gameAny.whiteRating
    : typeof gameAny.whiteElo === 'number' ? gameAny.whiteElo
    : typeof gameAny.white_elo === 'number' ? gameAny.white_elo
    : null;
  const embeddedBlack: number | null =
    typeof gameAny.blackRating === 'number' ? gameAny.blackRating
    : typeof gameAny.blackElo === 'number' ? gameAny.blackElo
    : typeof gameAny.black_elo === 'number' ? gameAny.black_elo
    : null;

  const [fetchedRatings, setFetchedRatings] = useState<{ white: number | null; black: number | null }>({
    white: null, black: null,
  });

  useEffect(() => {
    let cancelled = false;
    const timeControl = analysis.game?.timeControl || gameAny.time_control || null;
    (async () => {
      const [w, b] = await Promise.all([
        embeddedWhite != null ? Promise.resolve(null) : fetchChessComRating(whiteName, timeControl),
        embeddedBlack != null ? Promise.resolve(null) : fetchChessComRating(blackName, timeControl),
      ]);
      if (!cancelled) setFetchedRatings({ white: w, black: b });
    })();
    return () => { cancelled = true; };
  }, [whiteName, blackName, embeddedWhite, embeddedBlack, analysis.game?.timeControl]);

  const whitePlayerRating = embeddedWhite ?? fetchedRatings.white;
  const blackPlayerRating = embeddedBlack ?? fetchedRatings.black;

  const whiteErrors = useMemo(() => ({
    blunders: moves.filter(m => m.color === 'w' && scoringQuality(m) === 'blunder').length,
    mistakes: moves.filter(m => m.color === 'w' && scoringQuality(m) === 'mistake').length,
    misses: moves.filter(m => m.color === 'w' && scoringQuality(m) === 'miss').length,
    inaccuracies: moves.filter(m => m.color === 'w' && scoringQuality(m) === 'inaccuracy').length,
  }), [moves]);
  const blackErrors = useMemo(() => ({
    blunders: moves.filter(m => m.color === 'b' && scoringQuality(m) === 'blunder').length,
    mistakes: moves.filter(m => m.color === 'b' && scoringQuality(m) === 'mistake').length,
    misses: moves.filter(m => m.color === 'b' && scoringQuality(m) === 'miss').length,
    inaccuracies: moves.filter(m => m.color === 'b' && scoringQuality(m) === 'inaccuracy').length,
  }), [moves]);

  // Game Rating from Maia 3 (what rating plays like this?), once computed; until then the accuracy-based guess.
  const maiaKey = `chesslens.maia.${analysis.game?.id ?? ''}`;
  const [maia, setMaia] = useState<MaiaEstimate | null>(() => {
    try { return JSON.parse(localStorage.getItem(maiaKey) ?? 'null'); } catch { return null; }
  });
  const [maiaBusy, setMaiaBusy] = useState<{ frac: number; label: string } | null>(null);
  const [maiaError, setMaiaError] = useState<string | null>(null);
  useEffect(() => {
    try { setMaia(JSON.parse(localStorage.getItem(maiaKey) ?? 'null')); } catch { setMaia(null); }
    setMaiaError(null);
  }, [maiaKey]);
  async function runMaia() {
    if (maiaBusy || !moves.length) return;
    setMaiaError(null);
    setMaiaBusy({ frac: 0, label: 'Loading the Maia model' });
    try {
      const game = moves.map((m) => {
        const mv = new Chess(m.fenBefore).move(m.san);
        return { fen: m.fenBefore, uci: mv.from + mv.to + (mv.promotion ?? '') };
      });
      const est = await estimateGameRatings(game, browserRunner(), { onProgress: (frac, label) => setMaiaBusy({ frac, label }) });
      if (!est) throw new Error('Not enough moves to estimate a rating');
      setMaia(est);
      try { localStorage.setItem(maiaKey, JSON.stringify(est)); } catch { /* ignore */ }
    } catch (e: any) {
      setMaiaError(e?.message ? String(e.message).slice(0, 120) : 'Could not run the Maia model');
    } finally {
      setMaiaBusy(null);
    }
  }
  const whiteGameRating = maia ? maia.white : estimateGameRating(whiteAccuracy, whitePlayerRating, whiteErrors);
  const blackGameRating = maia ? maia.black : estimateGameRating(blackAccuracy, blackPlayerRating, blackErrors);

  const qualityRows = useMemo(() => {
    const categories: { q: MoveQuality; label: string }[] = [
      { q: 'brilliant', label: 'Brilliant' },
      { q: 'great', label: 'Great' },
      { q: 'book', label: 'Book' },
      { q: 'best', label: 'Best' },
      { q: 'excellent', label: 'Excellent' },
      { q: 'good', label: 'Good' },
      { q: 'inaccuracy', label: 'Inaccuracy' },
      { q: 'mistake', label: 'Mistake' },
      { q: 'miss', label: 'Miss' },
      { q: 'blunder', label: 'Blunder' },
      // app-only labels: always listed in the app (with 0 when the game has none)
      ...(appRules ? [
        { q: 'interesting' as MoveQuality, label: 'Interesting' },
        { q: 'novelty' as MoveQuality, label: 'Novelty' },
        { q: 'forced' as MoveQuality, label: 'Forced' },
        { q: 'forcedLoss' as MoveQuality, label: 'Forced (lost)' },
      ] : []),
    ];
    return categories.map(({ q, label }) => ({
      q, label,
      whiteCount: moves.filter(m => m.color === 'w' && correctedQuality(m) === q).length,
      blackCount: moves.filter(m => m.color === 'b' && correctedQuality(m) === q).length,
      meta: QUALITY_META[q],
    }));
  }, [moves]);

  const playedUci = useMemo(() => {
    if (!move) return null;
    try {
      const chess = new Chess(move.fenBefore);
      const result = chess.move(move.san);
      if (!result) return null;
      return result.from + result.to + (result.promotion || '');
    } catch { return null; }
  }, [move]);

  const engineBestUci = move?.evalBefore?.bestMove || null;
  const isPlayedBest =
    !!playedUci && !!engineBestUci &&
    playedUci.slice(0, 4) === engineBestUci.slice(0, 4) &&
    (playedUci.length <= 4 || engineBestUci.length <= 4 || playedUci[4] === engineBestUci[4]);

  /** Brilliant / great move: play the move + the engine's follow-up line on the board, one ply per second. */
  function playBrilliantLine() {
    if (!move) return;
    stopLine();
    setPlaying(false);
    try {
      const chess = new Chess(move.fenBefore);
      const frames: { fen: string; from: Square; to: Square; san: string; uci: string }[] = [];
      const add = (r: { from: string; to: string; san: string; promotion?: string }) =>
        frames.push({ fen: chess.fen(), from: r.from as Square, to: r.to as Square, san: r.san, uci: r.from + r.to + (r.promotion ?? '') });
      add(chess.move(move.san));
      const line = (move.evalAfter?.continuation ?? '').split(/\s+/).filter(Boolean).slice(0, 8);
      for (const uci of line) {
        try {
          add(chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.length > 4 ? uci[4] : undefined }));
        } catch { break; }
      }
      let i = 0;
      const show = () => {
        const f = frames[i];
        setBestPreview({ ...f, label: `${displayQuality === 'great' ? 'Great' : 'Brilliant'} line ${i + 1}/${frames.length}` });
        i++;
        lineTimerRef.current = i < frames.length ? window.setTimeout(show, 1000) : null;
      };
      show();
    } catch {}
  }

  /** "Best move": shows just the engine's best move from the position BEFORE this move (arrow + preview). Tap again to hide it. */
  function showBestMove() {
    if (!move) return;
    if (bestPreview?.label === 'Best move') { stopLine(); setBestPreview(null); return; }
    const uci = engineBestUci;
    if (!uci || uci.length < 4) return;
    stopLine();
    setPlaying(false);
    try {
      const chess = new Chess(move.fenBefore);
      const r = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci.length > 4 ? uci[4] : undefined });
      setBestPreview({ fen: chess.fen(), from: r.from as Square, to: r.to as Square, san: r.san, uci, label: 'Best move' });
    } catch {}
  }

  /** Everything the advanced coach needs to explain the current move. */
  const explainInput = useMemo<ExplainInput | null>(() => {
    if (!advancedCoach || coachMode !== 'move' || !move || !displayQuality) return null;
    return {
      fenBefore: move.fenBefore,
      fenAfter: move.fenAfter,
      san: move.san,
      color: move.color as 'w' | 'b',
      quality: displayQuality,
      isPlayedBest,
      bestUci: engineBestUci,
      evalBefore: move.evalBefore,
      evalAfter: move.evalAfter,
      depth,
    };
  }, [advancedCoach, coachMode, move, displayQuality, isPlayedBest, engineBestUci, depth]);

  /** The advanced coach puts a scene (position + arrows) on the board, or null to go back to the game. */
  function showCoachScene(scene: Scene | null) {
    stopLine();
    setPlaying(false);
    if (!scene) { setBestPreview(null); return; }
    setBestPreview({ fen: scene.fen, from: scene.from, to: scene.to, san: scene.san, uci: scene.uci, label: 'Coach', arrows: scene.arrows, squares: sceneSquares(scene), lines: sceneLines(scene), evalInfo: scene.evalInfo ?? null, best: scene.best ?? null, quality: scene.quality ?? null });
  }

  /** Play a list of positions on the board, one per second (used by the tablebase sequence). */
  function playFrames(frames: { fen: string; from: Square; to: Square; san: string; uci: string }[], label: string) {
    if (frames.length === 0) return;
    stopLine();
    setPlaying(false);
    let i = 0;
    const show = () => {
      setBestPreview({ ...frames[i], label: `${label} ${i + 1}/${frames.length}` });
      i++;
      lineTimerRef.current = i < frames.length ? window.setTimeout(show, 1000) : null;
    };
    show();
  }

  function handleBestMoveClick(uci: string) {
    if (!move || uci.length < 4) return;
    if (playedUci && uci.slice(0, 4) === playedUci.slice(0, 4)) {
      setBestPreview(null);
      return;
    }
    try {
      const chess = new Chess(move.fenBefore);
      const result = chess.move({
        from: uci.slice(0, 2), to: uci.slice(2, 4),
        promotion: uci.length > 4 ? uci[4] : undefined,
      });
      if (result) {
        setBestPreview({
          fen: chess.fen(), from: result.from as Square, to: result.to as Square,
          san: result.san, uci,
        });
      }
    } catch {}
  }

  const moveMeta = displayQuality ? QUALITY_META[displayQuality] : null;

  // Knight fork: only celebrated when the move itself was sound.
  const forkTargets =
    move && displayQuality && ['brilliant', 'best', 'great', 'excellent', 'good', 'book'].includes(displayQuality)
      ? detectKnightFork(move.fenAfter, move.san, move.color)
      : null;
  const forkBlurb = forkTargets
    ? `Knight fork! ${move!.san} attacks ${forkTargets.map((t) => `${t.name} on ${t.square}`).join(' and ')}.`
    : null;

  const blurbText =
    forkBlurb ??
    (displayQuality === 'book'
      ? liveOpening
        ? `Book move — ${liveOpening.name} (${liveOpening.eco}).`
        : move?.opening
          ? `Book move — ${move.opening.name} (${move.opening.eco}).`
          : 'A known opening move.'
      : displayQuality
        ? qualityBlurb(displayQuality, isPlayedBest)
        : '');

  const exploreQuality: MoveQuality | null =
    exploreReview && exploreReview.status === 'done' && exploreReview.quality ? exploreReview.quality : null;
  const exploreBestUci: string | null =
    exploreReview && exploreReview.status === 'done' && !exploreReview.isBest
      ? exploreReview.bestMoveUci || null
      : null;

  const renderBoard = (boardPx: number) => (
    <GameEndBoard
      fen={fen}
      orientation={orientation}
      size={boardPx}
      end={gameEnd}
      atFinalPosition={atFinalPosition}
      whiteName={analysis.game?.white}
      blackName={analysis.game?.black}
      enabled={endAnimations}
    >
      {(boardFen, effectPlaying) => (
        <div className="relative">
            <ChessBoard
              fen={boardFen}
              orientation={orientation}
              lastMove={moveCoords}
              arrows={bestPreview?.arrows ?? null}
              bestMoveUci={
                bestPreview
                  ? null
                  : isExploring
                    ? exploreBestUci
                    : isPlayedBest
                      ? null
                      : (move?.evalBefore?.bestMove || null)
              }
              annotationSquare={
                bestPreview
                  ? (bestPreview.quality ? bestPreview.to : null)
                  : isExploring
                    ? (exploreQuality ? exploreLastMove?.to || null : null)
                    : (moveCoords?.to || null)
              }
              annotationColor={
                bestPreview
                  ? (bestPreview.quality ? QUALITY_META[bestPreview.quality as MoveQuality]?.color ?? null : null)
                  : isExploring
                    ? (exploreQuality ? QUALITY_META[exploreQuality]?.color : null)
                    : displayQuality
                      ? QUALITY_META[displayQuality]?.color
                      : null
              }
              moveQuality={bestPreview ? ((bestPreview.quality as MoveQuality | null | undefined) ?? null) : isExploring ? exploreQuality : displayQuality}
              size={boardPx}
              whiteName={whiteName}
              blackName={blackName}
              interactive={!effectPlaying}
              coachRun={!bestPreview && !isExploring && !effectPlaying}
              fenBefore={bestPreview || isExploring ? null : (move?.fenBefore ?? null)}
              edgeToEdge
              onUserMove={handleUserMove}
            />
            {((bestPreview?.squares?.length ?? 0) > 0 || (bestPreview?.lines?.length ?? 0) > 0) && (
              <CoachSquares squares={bestPreview?.squares ?? []} lines={bestPreview?.lines ?? []} orientation={orientation} />
            )}
        </div>
      )}
    </GameEndBoard>
  );

  const exploreBanner = (isExploring || canExploreRedo) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-sm text-amber-200">
            <span>
              <span className="font-semibold">Explore mode</span>
              <span className="text-amber-200/70"> — drag pieces freely. Engine arrows hide until you return.</span>
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={undoExploreMove}
                disabled={!canExploreUndo}
                className="btn-ghost text-xs px-2 py-1 disabled:opacity-40 disabled:cursor-default"
                title="Undo last free move"
              >
                ← Undo
              </button>
              <button
                onClick={redoExploreMove}
                disabled={!canExploreRedo}
                className="btn-ghost text-xs px-2 py-1 disabled:opacity-40 disabled:cursor-default"
                title="Redo next free move"
              >
                Redo →
              </button>
              <button
                onClick={exitExplore}
                className="btn-secondary text-xs px-2.5 py-1"
                title="Return to the game position"
              >
                Back to game
              </button>
            </div>
          </div>
  );

  const bestPreviewBanner = bestPreview && (
          <div className="flex items-center justify-between gap-2 rounded-lg bg-brand-500/10 border border-brand-500/30 px-3 py-2 text-sm text-brand-300">
            <span>
              {bestPreview.label ?? 'Previewing engine best'}: <span className="font-mono font-semibold">{bestPreview.san}</span>{' '}
              <span className="text-brand-400/70">({bestPreview.uci})</span>
              {bestPreview.evalInfo && (
                <span className="ml-2 font-mono text-ink-300">eval {bestPreview.evalInfo.label}</span>
              )}
              {bestPreview.best && (
                <span className="ml-2 text-ink-300">
                  · best: <span className="font-mono font-semibold text-brand-300">{bestPreview.best.san}</span>
                </span>
              )}
            </span>
            <button onClick={() => setBestPreview(null)} className="btn-ghost text-xs px-2 py-1 shrink-0">
              <X size={12} /> Back
            </button>
          </div>
  );

  const moveDetailsCard = move && (
          <div className="card p-4">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-ink-300">Move Details</h3>
              <QualityBadge quality={displayQuality!} />
            </div>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-ink-400">Move</span>
                <span className="font-mono font-medium">{Math.floor(move.index / 2) + 1}. {move.color === 'w' ? '' : '...'}{move.san}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-400">Eval before</span>
                <span className="font-mono">{move.evalBefore ? formatEval(move.evalBefore) : '—'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-400">Eval after</span>
                <span className="font-mono">{move.evalAfter ? formatEval(move.evalAfter) : '—'}</span>
              </div>
              {move.evalLoss !== null && (
                <div className="flex justify-between items-center">
                  <span className="text-ink-400 flex items-center gap-1">Loss <Info size={12} className="opacity-50" /></span>
                  <span className="font-mono text-accent-400">{move.evalLoss.toFixed(2)}</span>
                </div>
              )}
              <div className="flex justify-between items-center">
                <span className="text-ink-400">Engine best</span>
                {isPlayedBest ? (
                  <span className="font-mono text-brand-300 flex items-center gap-1.5">
                    {move.evalBefore?.bestMove || '—'}
                    <span className="text-[10px] uppercase tracking-wide text-ink-500 font-sans">(same)</span>
                  </span>
                ) : (
                  <button
                    onClick={() => showBestMove()}
                    className="font-mono text-brand-300 hover:text-brand-200 hover:underline decoration-dotted underline-offset-2 cursor-pointer"
                    title="Click to preview this move on the board"
                  >
                    {move.evalBefore?.bestMove || '—'}
                  </button>
                )}
              </div>
            </div>
          </div>
  );

  const PHASE_LABEL = { opening: 'Opening', middlegame: 'Middlegame', endgame: 'Endgame' } as const;
  const accuracyCard = (
        <div className="card p-4">
          {/* Formula: Chess.com-style (default) or Lichess */}
          <div className="mb-3 flex gap-1 rounded-lg bg-ink-900/40 p-0.5 text-[11px] font-semibold" role="group" aria-label="Accuracy formula">
            {([['chesscom', 'Chess.com style'], ['lichess', 'Lichess']] as [AccuracyMethod, string][]).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setAccMethod(k)}
                aria-pressed={accMethod === k}
                className={`flex-1 rounded-md px-2 py-1 transition-colors ${accMethod === k ? 'bg-ink-600 text-white' : 'text-ink-400 hover:text-ink-200'}`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="flex items-center justify-between mb-4">
            <div className="flex-1 flex flex-col items-center">
              <div className="flex items-center gap-2 mb-1">
                <span className="w-3 h-3 rounded-full bg-white border border-ink-500" />
                <span className="text-sm font-semibold text-ink-100 truncate max-w-[120px]">{whiteName}</span>
              </div>
              <span className="text-3xl font-bold text-ink-100">{whiteAccuracy.toFixed(1)}</span>
              <span className="text-[10px] uppercase tracking-wide text-ink-500 mt-0.5" title={showOfficial ? 'Taken from Chess.com Game Review' : accMethod === 'lichess' ? 'Lichess formula on Stockfish evaluations' : 'Chess.com-style estimate from Stockfish evaluations'}>{accuracySource}</span>
              {whitePlayerRating != null && (
                <span className="text-xs text-ink-400 mt-0.5 font-mono">{whitePlayerRating}</span>
              )}
            </div>
            <div className="flex-1 flex flex-col items-center">
              <div className="flex items-center gap-2 mb-1">
                <span className="w-3 h-3 rounded-full bg-[#16251f] border border-ink-500" />
                <span className="text-sm font-semibold text-ink-100 truncate max-w-[120px]">{blackName}</span>
              </div>
              <span className="text-3xl font-bold text-ink-100">{blackAccuracy.toFixed(1)}</span>
              <span className="text-[10px] uppercase tracking-wide text-ink-500 mt-0.5" title={showOfficial ? 'Taken from Chess.com Game Review' : accMethod === 'lichess' ? 'Lichess formula on Stockfish evaluations' : 'Chess.com-style estimate from Stockfish evaluations'}>{accuracySource}</span>
              {blackPlayerRating != null && (
                <span className="text-xs text-ink-400 mt-0.5 font-mono">{blackPlayerRating}</span>
              )}
            </div>
          </div>
          {phaseAcc.phases.length > 0 && (
            <div className="mb-3 rounded-lg bg-ink-900/30 px-2 py-1.5" aria-label="Accuracy by game phase">
              {phaseAcc.phases.map((ph) => (
                <div key={ph.phase} className="flex items-center py-0.5" title={`Moves ${Math.floor(ph.from / 2) + 1}–${Math.floor(ph.to / 2) + 1}`}>
                  <span className="w-24 text-xs text-ink-300 shrink-0">{PHASE_LABEL[ph.phase]}</span>
                  <span className="flex-1 text-right pr-4 text-sm font-bold font-mono text-ink-100">{ph.white != null ? ph.white.toFixed(1) : '–'}</span>
                  <span className="w-6 shrink-0 text-center text-[10px] text-ink-500">{ph.phase === 'opening' ? '♙' : ph.phase === 'middlegame' ? '♘' : '♔'}</span>
                  <span className="flex-1 text-left pl-4 text-sm font-bold font-mono text-ink-100">{ph.black != null ? ph.black.toFixed(1) : '–'}</span>
                </div>
              ))}
              <p className="mt-0.5 text-center text-[10px] text-ink-500">
                {phaseAcc.division.middle != null ? `Middlegame from move ${Math.floor(phaseAcc.division.middle / 2) + 1}` : 'No middlegame'}
                {phaseAcc.division.end != null ? ` · endgame from move ${Math.floor(phaseAcc.division.end / 2) + 1}` : ''}
              </p>
            </div>
          )}
          <div className="space-y-0.5">
            {qualityRows.map(({ q, label, whiteCount, blackCount, meta }) => (
              <div key={q} className="flex items-center py-1">
                <span className="w-24 text-sm text-ink-300 shrink-0">{label}</span>
                <span className="flex-1 text-right pr-4 text-sm font-bold font-mono" style={{ color: meta.color }}>{whiteCount}</span>
                <div className="w-6 h-6 rounded-full flex items-center justify-center shrink-0" style={{ backgroundColor: meta.color }}>
                  {q === 'brilliant' && <span className="text-[9px] font-bold text-white leading-none">!!</span>}
                  {q === 'great' && <span className="text-[10px] font-bold text-white leading-none">!</span>}
                  {q === 'book' && <BookOpen size={12} className="text-white" />}
                  {q === 'best' && <Star size={12} className="text-white" />}
                  {q === 'excellent' && <ThumbsUp size={12} className="text-white" />}
                  {q === 'good' && <CheckCircle2 size={12} className="text-white" />}
                  {q === 'inaccuracy' && <span className="text-[9px] font-bold text-white leading-none">?!</span>}
                  {q === 'mistake' && <span className="text-[10px] font-bold text-white leading-none">?</span>}
                  {q === 'miss' && <XCircle size={12} className="text-white" />}
                  {q === 'blunder' && <span className="text-[9px] font-bold text-white leading-none">??</span>}
                  {q === 'interesting' && <span className="text-[9px] font-bold text-white leading-none">?✦</span>}
                  {q === 'forced' && <span className="text-[11px] font-bold text-white leading-none">⊣</span>}
                  {q === 'forcedLoss' && <span className="text-[9px] font-bold text-white leading-none">⊣?</span>}
                  {q === 'novelty' && <span className="text-[10px] font-bold text-white leading-none">✺</span>}
                </div>
                <span className="flex-1 text-left pl-4 text-sm font-bold font-mono" style={{ color: meta.color }}>{blackCount}</span>
              </div>
            ))}
          </div>
          <div className="mt-4 pt-3 border-t border-ink-700/50">
            <div className="flex items-center">
              <span className="w-24 text-sm text-ink-400 shrink-0" title={maia ? `Maia 3: the ratings whose human moves best explain this game (${maia.positions} positions)` : 'Quick estimate from accuracy and errors. Press "Maia game rating" for the AI estimate.'}>
                Game Rating{maia && <span className="block text-[10px] text-brand-400">Maia AI</span>}
              </span>
              <span className="flex-1 text-right pr-4 text-sm font-bold text-ink-100 font-mono">
                {whiteGameRating}
                {maia && <span className="ml-0.5 text-[10px] font-normal text-ink-500">±{maia.whiteStd}</span>}
                {whitePlayerRating != null && (
                  <span className={`ml-1 text-xs font-normal ${whiteGameRating >= whitePlayerRating ? 'text-brand-400' : 'text-accent-400'}`}>
                    {whiteGameRating >= whitePlayerRating ? '+' : ''}{whiteGameRating - whitePlayerRating}
                  </span>
                )}
              </span>
              <div className="w-6 shrink-0" />
              <span className="flex-1 text-left pl-4 text-sm font-bold text-ink-100 font-mono">
                {blackGameRating}
                {maia && <span className="ml-0.5 text-[10px] font-normal text-ink-500">±{maia.blackStd}</span>}
                {blackPlayerRating != null && (
                  <span className={`ml-1 text-xs font-normal ${blackGameRating >= blackPlayerRating ? 'text-brand-400' : 'text-accent-400'}`}>
                    {blackGameRating >= blackPlayerRating ? '+' : ''}{blackGameRating - blackPlayerRating}
                  </span>
                )}
              </span>
            </div>
            {(whitePlayerRating != null || blackPlayerRating != null) && (
              <p className="text-[10px] text-ink-500 mt-1.5 text-center">Compared to your rating · higher = played above your level</p>
            )}
            <div className="mt-2 text-center">
              {maiaBusy ? (
                <div className="mx-auto max-w-[16rem]" role="status" aria-live="polite">
                  <div className="flex items-center justify-center gap-1.5 text-[11px] text-ink-300">
                    <Loader2 size={11} className="animate-spin" /> {maiaBusy.label}… {Math.round(maiaBusy.frac * 100)}%
                  </div>
                  <div className="mt-1 h-1 rounded-full bg-ink-700 overflow-hidden">
                    <div className="h-full bg-brand-500 transition-[width]" style={{ width: `${Math.max(3, maiaBusy.frac * 100)}%` }} />
                  </div>
                </div>
              ) : (
                <button type="button" onClick={runMaia} className="inline-flex items-center gap-1.5 rounded-md bg-ink-700/60 px-2.5 py-1 text-[11px] font-semibold text-ink-100 hover:bg-ink-600/70">
                  <Sparkles size={12} className="text-brand-400" /> {maia ? 'Recompute Maia game rating' : 'Maia game rating (AI, ~1 min)'}
                </button>
              )}
              {maiaError && <p className="mt-1 text-[10px] text-amber-300/90">{maiaError}</p>}
            </div>
          </div>
          {/* Teach the estimate: type Chess.com's accuracy for this game. It is shown as-is and the model re-fits on it. */}
          <div className="mt-3 pt-3 border-t border-ink-700/50 text-center">
            {enterAcc ? (
              <form onSubmit={(e) => { e.preventDefault(); saveManual(); }} className="flex flex-wrap items-center justify-center gap-2 text-xs">
                <span className="text-ink-400">Chess.com accuracy:</span>
                <input inputMode="decimal" value={enterAcc.white} onChange={(e) => setEnterAcc({ ...enterAcc, white: e.target.value })} placeholder="White" aria-label="White accuracy on Chess.com" className="w-16 rounded-md bg-ink-800 border border-ink-700 px-2 py-1 text-ink-100 font-mono" />
                <input inputMode="decimal" value={enterAcc.black} onChange={(e) => setEnterAcc({ ...enterAcc, black: e.target.value })} placeholder="Black" aria-label="Black accuracy on Chess.com" className="w-16 rounded-md bg-ink-800 border border-ink-700 px-2 py-1 text-ink-100 font-mono" />
                <button type="submit" className="rounded-md bg-brand-500 px-2.5 py-1 font-semibold text-ink-900">Save</button>
                <button type="button" onClick={() => setEnterAcc(null)} className="rounded-md px-2 py-1 text-ink-400 hover:text-ink-200">Cancel</button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setEnterAcc({ white: officialAcc ? String(officialAcc.white) : '', black: officialAcc ? String(officialAcc.black) : '' })}
                className="text-[11px] text-ink-400 hover:text-ink-200 underline underline-offset-2"
              >
                {officialAcc ? 'Edit Chess.com accuracy' : 'Enter Chess.com accuracy'}
              </button>
            )}
            <p className="mt-1 text-[10px] text-ink-500">
              {calibratedOn > 0
                ? `Estimates are calibrated on ${calibratedOn} of your Chess.com game${calibratedOn > 1 ? 's' : ''}.`
                : 'Each Chess.com accuracy you add makes the estimates closer for your other games.'}
            </p>
          </div>
        </div>
  );

  const keyMomentsCard = (() => {
          const blunders = moves.filter(m => correctedQuality(m) === 'blunder');
          const mistakes = moves.filter(m => correctedQuality(m) === 'mistake');
          return (blunders.length > 0 || mistakes.length > 0) ? (
            <div className="card p-4">
              <h3 className="text-sm font-semibold text-ink-300 mb-3">Key Moments</h3>
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {blunders.slice(0, 5).map((m) => (
                  <button key={m.index} onClick={() => onIndexChange(m.index)} className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-ink-700/50 transition-colors text-left">
                    <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: QUALITY_META.blunder.color }} />
                    <span className="font-mono">{Math.floor(m.index / 2) + 1}. {m.color === 'w' ? '' : '...'}{m.san}</span>
                    <span className="ml-auto text-xs font-bold" style={{ color: QUALITY_META.blunder.color }}>Blunder</span>
                  </button>
                ))}
                {mistakes.slice(0, 5).map((m) => (
                  <button key={m.index} onClick={() => onIndexChange(m.index)} className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-ink-700/50 transition-colors text-left">
                    <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: QUALITY_META.mistake.color }} />
                    <span className="font-mono">{Math.floor(m.index / 2) + 1}. {m.color === 'w' ? '' : '...'}{m.san}</span>
                    <span className="ml-auto text-xs font-bold" style={{ color: QUALITY_META.mistake.color }}>Mistake</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null;
  })();

  // ─────────────────────────────────────────────────────────────────────────
  // Theater mode: full-window layout — players | board | tabbed panel
  // ─────────────────────────────────────────────────────────────────────────
  if (theaterMode) {
    const LEFT_W = 176;
    const PANEL_W = 380;
    const EVAL_W = 40;
    const GAP = 24;
    const PAD = 32;

    const isWide = viewport.w >= 1024;
    const theaterBoardPx = Math.max(
      isWide ? 320 : 260,
      Math.floor(
        isWide
          ? Math.min(viewport.h - PAD, viewport.w - LEFT_W - PANEL_W - EVAL_W - GAP * 2 - PAD)
          : viewport.w - PAD - EVAL_W
      )
    );

    const toMove: 'white' | 'black' = fen.split(' ')[1] === 'b' ? 'black' : 'white';
    const ratingFor = (c: 'white' | 'black') => (c === 'white' ? whitePlayerRating : blackPlayerRating);
    const accuracyFor = (c: 'white' | 'black') => (c === 'white' ? whiteAccuracy : blackAccuracy);

    // Totals for both players, e.g. "6 Best · 6 Excellent · 1 Blunder"
    const summaryChips = qualityRows.filter(
      (r) => r.q !== 'good' && r.q !== 'book' && r.whiteCount + r.blackCount > 0
    );

    const bookText =
      liveOpening
        ? `Book move — ${liveOpening.name} (${liveOpening.eco}).`
        : move?.opening
          ? `Book move — ${move.opening.name} (${move.opening.eco}).`
          : 'A known opening move.';

    const theaterCoach = isExploring ? (
      <FreeMoveReviewCard review={exploreReview} />
    ) : move && moveMeta ? (
      <div className="rounded-xl bg-ink-800/80 border border-ink-700/60 p-2">
        <CoachBubble
          compact
          san={move.san}
          quality={displayQuality!}
          color={moveMeta.color}
          evalText={move.evalAfter ? formatEval(move.evalAfter) : null}
          moveKey={move.index}
                fork={!!forkTargets}
                fen={move.fenAfter}
                onPlayTablebase={playFrames}
                advanced={advancedCoach && coachMode === 'move'}
                voice={coachVoice}
                voiceName={coachVoiceName}
                explainInput={explainInput}
                previewActive={!!bestPreview}
                onScene={showCoachScene}
        />
        <p className="px-2 pt-2 pb-1 text-xs text-ink-400">
          {forkBlurb ?? (displayQuality === 'book' ? bookText : qualityBlurb(displayQuality!, isPlayedBest))}
        </p>
        {(displayQuality === 'brilliant' || displayQuality === 'great') && <BrilliantLineButton compact onClick={playBrilliantLine} />}
      </div>
    ) : null;

    const navBtn =
      'flex items-center justify-center rounded-lg bg-ink-700/60 hover:bg-ink-600/70 py-3 text-ink-200 transition-colors disabled:opacity-40 disabled:cursor-default';

    const tabs: { id: 'moves' | 'details' | 'summary'; label: string }[] = [
      { id: 'moves', label: 'Moves' },
      { id: 'details', label: 'Details' },
      { id: 'summary', label: 'Summary' },
    ];

    return (
      <div className="fixed inset-0 z-50 bg-ink-900 overflow-y-auto">
        <div
          className={
            isWide
              ? 'min-h-full flex items-center justify-center gap-6 p-4'
              : 'min-h-full flex flex-col items-center justify-center gap-4 p-4'
          }
        >
          {/* Players — aligned with the board's top and bottom edges */}
          {isWide && (
            <div className="flex flex-col justify-between shrink-0" style={{ width: LEFT_W, height: theaterBoardPx }}>
              <PlayerCard
                name={topName}
                color={topColor}
                rating={ratingFor(topColor)}
                accuracy={accuracyFor(topColor)}
                active={toMove === topColor}
                fen={fen}
              />
              <PlayerCard
                name={bottomName}
                color={bottomColor}
                rating={ratingFor(bottomColor)}
                accuracy={accuracyFor(bottomColor)}
                active={toMove === bottomColor}
                fen={fen}
              />
            </div>
          )}

          {/* Board */}
          <div className="flex flex-col gap-2 shrink-0">
            {!isWide && <PlayerBar name={topName} color={topColor} fen={fen} />}
            <div className="flex items-stretch gap-2">
              <EvalBar evaluation={barEval} override={bestPreview?.evalInfo ?? null} orientation={orientation} height={theaterBoardPx} />
              <div style={{ width: theaterBoardPx }}>{renderBoard(theaterBoardPx)}</div>
            </div>
            {!isWide && <PlayerBar name={bottomName} color={bottomColor} fen={fen} />}
          </div>

          {/* Side panel */}
          <div
            className="flex flex-col rounded-xl border border-ink-700/60 bg-ink-800/50 overflow-hidden shrink-0"
            style={isWide ? { width: PANEL_W, height: theaterBoardPx } : { width: '100%', maxWidth: 560 }}
          >
            <div className="flex items-center border-b border-ink-700/60 shrink-0">
              <div className="flex flex-1">
                {tabs.map((t) => (
                  <button
                    key={t.id}
                    onClick={() => setTheaterTab(t.id)}
                    className={`flex-1 px-3 py-3 text-sm font-medium border-b-2 transition-colors ${
                      theaterTab === t.id
                        ? 'border-brand-400 text-brand-300'
                        : 'border-transparent text-ink-400 hover:text-ink-200'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <button
                onClick={handleToggleTheater}
                className="btn-ghost p-2 mx-1 shrink-0"
                title="Exit theater mode (Esc)"
              >
                <X size={18} />
              </button>
            </div>

            <div className={`flex-1 min-h-0 overflow-y-auto ${isWide ? '' : 'max-h-[50vh]'}`}>
              {theaterTab === 'moves' && (
                <>
                  {liveOpening && !isExploring && (
                    <div className="flex items-center gap-2 px-4 py-2.5 text-xs text-ink-400 border-b border-ink-700/40">
                      <BookOpen size={12} className="text-[#a88865] shrink-0" />
                      <span className="font-mono text-ink-500">{liveOpening.eco}</span>
                      <span className="truncate" title={liveOpening.name}>{liveOpening.name}</span>
                    </div>
                  )}
                  <div className="p-3">
                    <MoveList moves={moves} currentIndex={currentIndex} onSelect={onIndexChange} qualityOf={correctedQuality} />
                  </div>
                </>
              )}

              {theaterTab === 'details' && (
                <div className="p-3 space-y-3">
                  {moveDetailsCard || <p className="text-sm text-ink-400 p-2">Select a move to see its details.</p>}
                </div>
              )}

              {theaterTab === 'summary' && (
                <div className="p-3 space-y-3">
                  <div className="card p-2">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-medium text-ink-400">Evaluation</span>
                      {move?.evalAfter && (
                        <span className="text-sm font-mono font-semibold">{formatEval(move.evalAfter)}</span>
                      )}
                    </div>
                    <EvalGraph moves={moves} currentIndex={currentIndex} onSelect={onIndexChange} />
                  </div>
                  {accuracyCard}
                  {keyMomentsCard}
                </div>
              )}
            </div>

            <div className={`shrink-0 min-h-0 flex flex-col border-t border-ink-700/60 bg-ink-900/40 ${isWide ? 'max-h-[72%]' : ''}`}>
             {/* Everything about the current move scrolls here, so the advanced coach is never squeezed out of the panel; the buttons below stay pinned. */}
             <div className="min-h-0 overflow-y-auto p-3 space-y-3">
              {exploreBanner}
              {bestPreviewBanner}

              {summaryChips.length > 0 && (
                <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5">
                  {summaryChips.map((r) => (
                    <span
                      key={r.q}
                      className="inline-flex items-center gap-1.5 text-sm font-semibold"
                      style={{ color: r.meta.color }}
                    >
                      <QualityGlyph q={r.q} size={18} />
                      {r.whiteCount + r.blackCount} {r.label}
                    </span>
                  ))}
                </div>
              )}

              <CoachModeTabs mode={coachMode} onChange={setCoachMode} />
              {coachMode === 'game' ? (
                <GameCoach
                  moves={moves}
                  currentIndex={currentIndex}
                  onIndexChange={onIndexChange}
                  previewActive={!!bestPreview}
                  onScene={showCoachScene}
                  depth={depth}
                  you={youSide}
                  names={gameNames}
                  onPickYou={pickYou}
                  winner={gameWinner}
                  gameId={analysis.game.id}
                  voice={coachVoice}
                  voiceName={coachVoiceName}
                  compact
                />
              ) : (
                theaterCoach
              )}
             </div>

             <div className="shrink-0 p-3 pt-0 space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => move && showBestMove()}
                  disabled={!move || !engineBestUci}
                  className="btn-secondary justify-center py-2.5 text-sm disabled:opacity-40"
                  title="Show the best move on the board, then how the game continues"
                >
                  <Sparkles size={14} /> Best move
                </button>
                <button onClick={handleFlip} className="btn-secondary justify-center py-2.5 text-sm" title="Flip board">
                  <RotateCcw size={14} /> Flip board
                </button>
              </div>

              <div className="grid grid-cols-5 gap-2">
                <button onClick={() => onIndexChange(0)} disabled={currentIndex === 0} className={navBtn} title="First move (Home)">
                  <ChevronsLeft size={20} />
                </button>
                <button onClick={() => onIndexChange(Math.max(0, currentIndex - 1))} disabled={currentIndex === 0} className={navBtn} title="Previous (←)">
                  <ChevronLeft size={20} />
                </button>
                <button
                  onClick={() => setPlaying((p) => !p)}
                  disabled={!playing && currentIndex >= moves.length - 1}
                  className={navBtn}
                  title={playing ? 'Pause' : 'Play through the game'}
                >
                  {playing ? <Pause size={20} /> : <Play size={20} />}
                </button>
                <button onClick={() => onIndexChange(Math.min(moves.length - 1, currentIndex + 1))} disabled={currentIndex >= moves.length - 1} className={navBtn} title="Next (→)">
                  <ChevronRight size={20} />
                </button>
                <button onClick={() => onIndexChange(moves.length - 1)} disabled={currentIndex >= moves.length - 1} className={navBtn} title="Last move (End)">
                  <ChevronsRight size={20} />
                </button>
              </div>
             </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Phones (the app and the website): one screen with the details in a slide-up sheet.
  const neonPhone = viewport.w < 640;
  const phoneToolbar = (
    <>
      {/* Phone: bottom toolbar (Options · Coach · Back · Forward) */}
      <div className="gtoolbar sm:hidden">
        <button className="gtool" onClick={() => setOptionsOpen(true)} aria-label="Options"><SlidersHorizontal size={22} /><span>Options</span></button>
        <button
          className="gtool"
          aria-label="Coach explanation"
          onClick={() => {
            if (neonPhone) { setNeonTab('coach'); return; }
            const el = coachCardRef.current;
            if (!el) return;
            const near = el.getBoundingClientRect().top < window.innerHeight * 0.75;
            if (near) window.scrollTo({ top: 0, behavior: 'smooth' }); else el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }}
        ><Sparkles size={22} /><span>Coach</span></button>
        <button
          className="gtool-main"
          aria-label="Show the best move"
          disabled={!engineBestUci}
          onClick={() => showBestMove()}
        ><Star size={26} /><span>Best move</span></button>
        <button className="gtool" {...holdBack} disabled={!isExploring && currentIndex === 0} aria-label={isExploring ? 'Undo your last explored move' : 'Previous move (hold to rewind)'}><ChevronLeft size={26} /><span>Back</span></button>
        <button className="gtool" {...holdForward} disabled={isExploring ? !canExploreRedo : currentIndex >= moves.length - 1} aria-label={isExploring ? 'Redo your next explored move' : 'Next move (hold to fast-forward)'}><ChevronRight size={26} /><span>Forward</span></button>
      </div>

    </>
  );
  const optionsSheet = (
    <>
      {videoOpen && (
        <GameVideoSheet
          analysis={analysis}
          orientation={orientation}
          accuracy={{ white: whiteAccuracy, black: blackAccuracy }}
          qualityOf={correctedQuality}
          onClose={() => setVideoOpen(false)}
        />
      )}
      {optionsOpen && (
        <div className="fixed inset-0 z-[60] flex items-end bg-black/60 backdrop-blur-sm animate-fade-in sm:hidden" onClick={() => setOptionsOpen(false)}>
          <div className="card w-full rounded-b-none rounded-t-3xl sheet-up pb-[calc(env(safe-area-inset-bottom)+1rem)]" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-handle" />
            <div className="grid grid-cols-3 gap-2 p-4">
              <SheetTile icon={RotateCcw} label="Flip board" onClick={() => { handleFlip(); setOptionsOpen(false); }} />
              <SheetTile icon={Sparkles} label="Best move" disabled={!engineBestUci} onClick={() => { showBestMove(); setOptionsOpen(false); }} />
              <SheetTile icon={Layers} label={coachMode === 'move' ? 'Whole game' : 'This move'} onClick={() => { setCoachMode(coachMode === 'move' ? 'game' : 'move'); setOptionsOpen(false); if (neonPhone) { setNeonTab('coach'); return; } window.setTimeout(() => coachCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60); }} />
              <SheetTile icon={GraduationCap} label="Coach tab" disabled={!onViewChange} onClick={() => { setOptionsOpen(false); onViewChange?.('coach'); }} />
              <SheetTile icon={Target} label="Drills" disabled={!onViewChange} onClick={() => { setOptionsOpen(false); onViewChange?.('drills'); }} />
              <SheetTile icon={RefreshCw} label="Re-analyze" disabled={!onReanalyze} onClick={() => { setOptionsOpen(false); onReanalyze?.(); }} />
              {isNeon && <SheetTile icon={Film} label="Save as video" onClick={() => { setOptionsOpen(false); setVideoOpen(true); }} />}
            </div>
          </div>
        </div>
      )}
    </>
  );

  // ─────────────────────────────────────────────────────────────────────────
  // App (neon skin) on a phone: one screen, no page scrolling, like a chess app's analysis board.
  // Moves strip · coach comment · thin eval bar · full-width board · tabs (Coach / Moves / Graph / Report).
  // Only the tab panel scrolls, inside itself.
  // ─────────────────────────────────────────────────────────────────────────
  if (neonPhone) {
    // The board takes the full width; under it there is just a peek of the details (tabs + a line or two).
    // App: Chess.com-style engine lines (2 rows) under the eval bar.
    const LINES = isNeon ? 53 : 0;
    const STRIP = 40, BUBBLE = 70, EVAL = 16 + LINES, PEEK = 92;
    const fitPx = Math.max(240, Math.min(viewport.w, (neonH || viewport.h) - STRIP - BUBBLE - EVAL - PEEK));
    // within a few pixels of the screen width: take the full width (the peek gives up those pixels)
    const boardPx = viewport.w - fitPx <= 16 ? viewport.w : fitPx;
    const pickTab = (t: typeof neonTab) => {
      if (t === neonTab && neonOpen) setNeonOpen(false);
      else { setNeonTab(t); setNeonOpen(true); }
    };
    const onSheetTouchStart = (e: React.TouchEvent) => { neonTouch.current = e.touches[0]?.clientY ?? null; };
    const onSheetTouchEnd = (e: React.TouchEvent, scroller?: HTMLElement | null) => {
      const y0 = neonTouch.current;
      neonTouch.current = null;
      if (y0 == null) return;
      const y1 = e.changedTouches[0]?.clientY;
      if (y1 == null) return;
      const dy = y1 - y0;
      if (dy < -40) setNeonOpen(true);
      else if (dy > 50 && (!scroller || scroller.scrollTop <= 0)) setNeonOpen(false);
    };
    const tabs: { id: typeof neonTab; label: string }[] = [
      { id: 'coach', label: 'Coach' }, { id: 'moves', label: 'Moves' }, { id: 'graph', label: 'Graph' }, { id: 'report', label: 'Report' },
    ];
    return (
      <>
        <div
          ref={setNeonBox}
          className="fixed inset-x-0 top-[var(--appbar-h)] bottom-[calc(env(safe-area-inset-bottom)+64px)] z-20 flex flex-col bg-ink-950"
        >
          <MobileMoveStrip moves={moves} currentIndex={currentIndex} onSelect={onIndexChange} flat />
          <div className="shrink-0 px-3 py-1.5" style={{ minHeight: BUBBLE }}>
            {isExploring && exploreQuality && currentExploreStep ? (
              // your own move, reviewed like a game move
              <CoachBubble
                compact
                bubbleOnly
                san={currentExploreStep.san}
                quality={exploreQuality}
                color={QUALITY_META[exploreQuality].color}
                evalText={exploreReview?.evalAfter ? formatEval(exploreReview.evalAfter) : null}
                moveKey={100000 + currentExploreStep.id}
              />
            ) : isExploring && currentExploreStep && exploreReview?.status === 'loading' ? (
              <p className="flex h-full items-center gap-2 px-2 text-sm text-ink-300"><span className="h-3 w-3 animate-spin rounded-full border-2 border-brand-400 border-t-transparent" /> Checking {currentExploreStep.san}…</p>
            ) : !isExploring && move && moveMeta ? (
              <CoachBubble
                compact
                bubbleOnly
                san={move.san}
                quality={displayQuality!}
                color={moveMeta.color}
                evalText={move.evalAfter ? formatEval(move.evalAfter) : null}
                moveKey={move.index}
                fork={!!forkTargets}
              />
            ) : (
              <p className="flex h-full items-center px-2 text-sm text-ink-400">{isExploring ? 'Exploring your own moves.' : 'Start of the game.'}</p>
            )}
          </div>
          <div className="shrink-0">
            <EvalBar evaluation={barEval} override={bestPreview?.evalInfo ?? null} orientation={orientation} horizontal />
          </div>
          {isNeon && <EngineLines fen={fen} />}
          <div className="mx-auto shrink-0" style={{ width: boardPx }}>{renderBoard(boardPx)}</div>

          {/* Details sheet: peeks under the board; tap a tab or swipe up to pull it over the board, swipe down to close */}
          {neonOpen && <button aria-label="Close details" onClick={() => setNeonOpen(false)} className="fixed inset-0 z-30 bg-black/40 animate-fade-in" />}
          <div
            className={neonOpen
              ? 'neon-sheet fixed inset-x-0 z-40 top-[calc(var(--appbar-h)+40px)] bottom-[calc(env(safe-area-inset-bottom)+64px)] flex flex-col rounded-t-[1.75rem] border-t border-white/10 bg-ink-900 shadow-[0_-20px_40px_rgba(0,0,0,.5)]'
              : 'relative z-10 flex min-h-0 flex-1 flex-col rounded-t-[1.75rem] bg-ink-900'}
          >
            <div className="shrink-0 touch-none" onTouchStart={onSheetTouchStart} onTouchEnd={(e) => onSheetTouchEnd(e)}>
              <button onClick={() => setNeonOpen((o) => !o)} className="mx-auto block w-full py-2" aria-label={neonOpen ? 'Close details' : 'Open details'}>
                <span className="mx-auto block h-1.5 w-10 rounded-full bg-ink-600" />
              </button>
              <div className="flex gap-1 px-3 pb-2" role="tablist">
                {tabs.map((t) => (
                  <button
                    key={t.id}
                    role="tab"
                    aria-selected={neonTab === t.id}
                    onClick={() => pickTab(t.id)}
                    className={`h-9 flex-1 rounded-full text-[13px] font-bold transition-colors ${neonTab === t.id ? 'bg-brand-500 text-ink-950' : 'bg-ink-800 text-ink-300'}`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
          <div
            key={neonTab}
            className={`neon-tab-panel min-h-0 flex-1 px-3 pb-3 ${neonOpen ? 'overflow-y-auto overscroll-contain' : 'overflow-hidden'}`}
            onTouchStart={onSheetTouchStart}
            onTouchEnd={(e) => onSheetTouchEnd(e, e.currentTarget)}
          >
            {/* Banners (best move, exploring) stay visible and never open the sheet: their buttons just do their job */}
            {exploreBanner}
            {bestPreviewBanner}
            {/* The details only show once you swipe up or pick a tab */}
            {neonOpen && neonTab === 'coach' && (
              <div ref={coachCardRef} className="space-y-2">
                {isExploring ? (
                  <FreeMoveReviewCard review={exploreReview} />
                ) : move && moveMeta && (
                  <div className="card overflow-hidden p-0">
                    <div className="p-3 pb-0">
                      <CoachBubble
                        hideBubble
                        san={move.san}
                        quality={displayQuality!}
                        color={moveMeta.color}
                        evalText={move.evalAfter ? formatEval(move.evalAfter) : null}
                        moveKey={move.index}
                        fork={!!forkTargets}
                        fen={move.fenAfter}
                        onPlayTablebase={playFrames}
                        advanced={advancedCoach && coachMode === 'move'}
                        voice={coachVoice}
                        voiceName={coachVoiceName}
                        explainInput={explainInput}
                        previewActive={!!bestPreview}
                        onScene={showCoachScene}
                      />
                    </div>
                    <p className="px-4 py-3 text-sm text-ink-400">{blurbText}</p>
                    {(displayQuality === 'brilliant' || displayQuality === 'great') && <BrilliantLineButton onClick={playBrilliantLine} />}
                  </div>
                )}
                <CoachModeTabs mode={coachMode} onChange={setCoachMode} />
                {coachMode === 'game' && (
                  <GameCoach
                    moves={moves}
                    currentIndex={currentIndex}
                    onIndexChange={onIndexChange}
                    previewActive={!!bestPreview}
                    onScene={showCoachScene}
                    depth={depth}
                    you={youSide}
                    names={gameNames}
                    onPickYou={pickYou}
                    winner={gameWinner}
                    gameId={analysis.game.id}
                    voice={coachVoice}
                    voiceName={coachVoiceName}
                    compact
                  />
                )}
              </div>
            )}
            {neonOpen && neonTab === 'moves' && <MoveList moves={moves} currentIndex={currentIndex} onSelect={onIndexChange} qualityOf={correctedQuality} />}
            {neonOpen && neonTab === 'graph' && (
              <div className="card p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-semibold uppercase tracking-wide text-ink-400">Evaluation</span>
                  {move?.evalAfter && <span className="font-mono text-sm font-semibold">{formatEval(move.evalAfter)}</span>}
                </div>
                <EvalGraph moves={moves} currentIndex={currentIndex} onSelect={onIndexChange} />
              </div>
            )}
            {neonOpen && neonTab === 'report' && (
              <div className="space-y-3">
                {isNeon && (
                  <button onClick={() => setVideoOpen(true)} className="btn-primary h-12 w-full justify-center text-base">
                    <Film size={18} /> Save game as video
                  </button>
                )}
                {accuracyCard}
                {keyMomentsCard}
                {moveDetailsCard}
              </div>
            )}
          </div>
          </div>
        </div>
        {phoneToolbar}
        {optionsSheet}
      </>
    );
  }

  return (
    <div
      className="grid grid-cols-1 lg:grid-cols-[minmax(0,580px)_1fr_380px] gap-4 sm:gap-6"
    >
      <div className="flex flex-col gap-4 min-w-0">
        {/* Phone: move strip (1. e4 e6 2. Nf3 ...) like a chess app */}
        <MobileMoveStrip moves={moves} currentIndex={currentIndex} onSelect={onIndexChange} />

        {/* Mobile: coach bubble pinned at the top so it stays visible together with the board */}
        {!isExploring && move && moveMeta && (
          <div className="lg:hidden sticky top-[calc(var(--appbar-h)+var(--strip-h))] z-30 -mx-4 px-4 pb-2 pt-1 bg-ink-900">
            <CoachBubble
              compact
              bubbleOnly
              san={move.san}
              quality={displayQuality!}
              color={moveMeta.color}
              evalText={move.evalAfter ? formatEval(move.evalAfter) : null}
              moveKey={move.index}
              fork={!!forkTargets}
            />
          </div>
        )}

        {/* Mobile: row runs edge to edge (cancels the page's px-4). Desktop: unchanged. */}
        <div className="flex justify-center items-stretch gap-1.5 sm:gap-2 -mx-4 w-[calc(100%+2rem)] lg:mx-0 lg:w-full">
          <div className="hidden lg:flex">
            <EvalBar evaluation={barEval} override={bestPreview?.evalInfo ?? null} orientation={orientation} height={boardSize} />
          </div>
          <div ref={boardColRef} className="flex flex-col gap-1.5 flex-1 min-w-0" style={{ maxWidth: boardMaxSize }}>
            {/* Mobile: eval bar sits on top, above the players and board */}
            <div className="lg:hidden">
              <EvalBar evaluation={barEval} override={bestPreview?.evalInfo ?? null} orientation={orientation} horizontal />
            </div>
            <PlayerBar name={topName} color={topColor} fen={fen} />
            {renderBoard(boardMaxSize)}
            <div className="flex items-center justify-between gap-2 pr-3 lg:pr-0">
              <PlayerBar name={bottomName} color={bottomColor} fen={fen} />
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  onClick={handleToggleTheater}
                  className="btn-secondary px-2.5 py-1.5 hidden lg:inline-flex"
                  title="Theater mode — full-window board"
                >
                  <Maximize2 size={14} />
                </button>
                <button onClick={handleFlip} className="btn-secondary px-2.5 py-1.5 hidden sm:inline-flex" title="Flip board">
                  <RotateCcw size={14} />
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Navigation: big touch targets on phones, compact from sm: up */}
        <div className="hidden sm:flex sm:justify-center items-center gap-2">
          <button
            onClick={() => onIndexChange(0)}
            disabled={currentIndex === 0}
            className="btn-secondary h-14 justify-center text-2xl sm:h-auto sm:px-2.5 sm:text-base"
            title="First move (Home)"
          >«</button>
          <button
            onClick={() => onIndexChange(Math.max(0, currentIndex - 1))}
            disabled={currentIndex === 0}
            className="btn-secondary h-14 justify-center sm:h-auto sm:px-2.5"
            title="Previous (←)"
          >
            <ChevronLeft className="h-7 w-7 sm:h-4 sm:w-4" />
          </button>
          <span className="px-2 text-center font-mono text-base text-ink-400 sm:px-3 sm:text-sm">{currentIndex + 1} / {moves.length}</span>
          <button
            onClick={() => onIndexChange(Math.min(moves.length - 1, currentIndex + 1))}
            disabled={currentIndex === moves.length - 1}
            className="btn-secondary h-14 justify-center sm:h-auto sm:px-2.5"
            title="Next (→)"
          >
            <ChevronRight className="h-7 w-7 sm:h-4 sm:w-4" />
          </button>
          <button
            onClick={() => onIndexChange(moves.length - 1)}
            disabled={currentIndex === moves.length - 1}
            className="btn-secondary h-14 justify-center text-2xl sm:h-auto sm:px-2.5 sm:text-base"
            title="Last (End)"
          >»</button>
        </div>
        {liveOpening && !isExploring && (
          <div className="flex items-center justify-center gap-1.5 text-xs text-ink-400">
            <BookOpen size={12} className="text-[#a88865] shrink-0" />
            <span className="font-mono text-ink-500">{liveOpening.eco}</span>
            <span className="truncate max-w-[280px]" title={liveOpening.name}>{liveOpening.name}</span>
          </div>
        )}



        {/* Mobile: coach card right below the navigation buttons (bubble itself is pinned at the top) */}
        <div className="lg:hidden scroll-mt-[calc(var(--appbar-h)+var(--strip-h)+5rem)]" ref={coachCardRef}>
        {isExploring ? (
          <FreeMoveReviewCard review={exploreReview} />
        ) : move && moveMeta && (
          <div className="card p-0 overflow-hidden">
            <div className="p-3 pb-0">
              <CoachBubble
                hideBubble
                san={move.san}
                quality={displayQuality!}
                color={moveMeta.color}
                evalText={move.evalAfter ? formatEval(move.evalAfter) : null}
                moveKey={move.index}
                fork={!!forkTargets}
                fen={move.fenAfter}
                onPlayTablebase={playFrames}
                advanced={advancedCoach && coachMode === 'move'}
                voice={coachVoice}
                voiceName={coachVoiceName}
                explainInput={explainInput}
                previewActive={!!bestPreview}
                onScene={showCoachScene}
              />
            </div>
            <p className="px-4 py-3 text-sm text-ink-400">{blurbText}</p>
            {(displayQuality === 'brilliant' || displayQuality === 'great') && <BrilliantLineButton onClick={playBrilliantLine} />}
            <div className="grid grid-cols-2 gap-px bg-ink-700/50 border-t border-ink-700/50">
              <button
                onClick={() => showBestMove()}
                disabled={!engineBestUci}
                title={engineBestUci ? "Show the best move on the board, then how the game continues" : 'No engine best move'}
                className="flex items-center justify-center gap-2 py-2.5 text-sm text-ink-200 hover:bg-ink-700/50 transition-colors disabled:opacity-40 disabled:cursor-default"
              >
                <Sparkles size={14} className="text-brand-400" />
                Best move
              </button>
              <button
                onClick={() => onIndexChange(Math.min(moves.length - 1, currentIndex + 1))}
                disabled={currentIndex === moves.length - 1}
                className="flex items-center justify-center gap-2 py-2.5 text-sm text-ink-200 hover:bg-ink-700/50 transition-colors disabled:opacity-40"
              >
                <ChevronRight size={14} className="text-brand-400" /> Next
              </button>
            </div>
          </div>
        )}

        <CoachModeTabs mode={coachMode} onChange={setCoachMode} />
        {coachMode === 'game' && viewport.w < 1024 && (
          <GameCoach
            moves={moves}
            currentIndex={currentIndex}
            onIndexChange={onIndexChange}
            previewActive={!!bestPreview}
            onScene={showCoachScene}
            depth={depth}
            you={youSide}
            names={gameNames}
            onPickYou={pickYou}
            winner={gameWinner}
            gameId={analysis.game.id}
            voice={coachVoice}
            voiceName={coachVoiceName}
            compact
          />
        )}
        </div>

        {exploreBanner}

        {bestPreviewBanner}

        <div className="card p-2">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-medium text-ink-400 uppercase tracking-wide">Evaluation</span>
            {move?.evalAfter && (
              <span className="text-sm font-mono font-semibold">{formatEval(move.evalAfter)}</span>
            )}
          </div>
          <EvalGraph moves={moves} currentIndex={currentIndex} onSelect={onIndexChange} />
        </div>

      </div>

      <div className="card p-4 max-h-[320px] lg:max-h-[600px] overflow-y-auto">
        <h3 className="text-sm font-semibold text-ink-300 mb-3">Moves</h3>
        <MoveList moves={moves} currentIndex={currentIndex} onSelect={onIndexChange} qualityOf={correctedQuality} />
      </div>

      <div className="space-y-4">
        {/* Desktop: coach card in right column */}
        <div className="hidden lg:block">
        {isExploring ? (
          <FreeMoveReviewCard review={exploreReview} />
        ) : move && moveMeta && (
          <div className="card p-0 overflow-hidden">
            <div className="p-3 pb-0">
              <CoachBubble
                san={move.san}
                quality={displayQuality!}
                color={moveMeta.color}
                evalText={move.evalAfter ? formatEval(move.evalAfter) : null}
                moveKey={move.index}
                fork={!!forkTargets}
                fen={move.fenAfter}
                onPlayTablebase={playFrames}
                advanced={advancedCoach && coachMode === 'move'}
                voice={coachVoice}
                voiceName={coachVoiceName}
                explainInput={explainInput}
                previewActive={!!bestPreview}
                onScene={showCoachScene}
              />
            </div>
            <p className="px-4 py-3 text-sm text-ink-400">{blurbText}</p>
            {(displayQuality === 'brilliant' || displayQuality === 'great') && <BrilliantLineButton onClick={playBrilliantLine} />}
            <div className="grid grid-cols-2 gap-px bg-ink-700/50 border-t border-ink-700/50">
              <button
                onClick={() => showBestMove()}
                disabled={!engineBestUci}
                title={engineBestUci ? "Show the best move on the board, then how the game continues" : 'No engine best move'}
                className="flex items-center justify-center gap-2 py-2.5 text-sm text-ink-200 hover:bg-ink-700/50 transition-colors disabled:opacity-40 disabled:cursor-default"
              >
                <Sparkles size={14} className="text-brand-400" />
                Best move
              </button>
              <button
                onClick={() => onIndexChange(Math.min(moves.length - 1, currentIndex + 1))}
                disabled={currentIndex === moves.length - 1}
                className="flex items-center justify-center gap-2 py-2.5 text-sm text-ink-200 hover:bg-ink-700/50 transition-colors disabled:opacity-40"
              >
                <ChevronRight size={14} className="text-brand-400" /> Next
              </button>
            </div>
          </div>
        )}

        <CoachModeTabs mode={coachMode} onChange={setCoachMode} />
        {coachMode === 'game' && viewport.w >= 1024 && (
          <GameCoach
            moves={moves}
            currentIndex={currentIndex}
            onIndexChange={onIndexChange}
            previewActive={!!bestPreview}
            onScene={showCoachScene}
            depth={depth}
            you={youSide}
            names={gameNames}
            onPickYou={pickYou}
            winner={gameWinner}
            gameId={analysis.game.id}
            voice={coachVoice}
            voiceName={coachVoiceName}
          />
        )}
        </div>

        {moveDetailsCard}

        {accuracyCard}

        {keyMomentsCard}
      </div>

      {phoneToolbar}
      {optionsSheet}
    </div>
  );
}

function SheetTile({ icon: Icon, label, onClick, disabled }: { icon: any; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled} className="flex flex-col items-center gap-2 rounded-2xl bg-ink-700/60 py-4 text-xs font-medium text-ink-100 active:bg-ink-600 disabled:opacity-40">
      <Icon size={22} className="text-brand-400" />
      {label}
    </button>
  );
}

/** Horizontal, scrolling move list for phones: "1. e4 e6 2. Nf3 Nc6 ...". The current move is highlighted and kept in view. */
function MobileMoveStrip({ moves, currentIndex, onSelect, flat }: { moves: AnalyzedMove[]; currentIndex: number; onSelect: (i: number) => void; flat?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const c = box.current;
    const el = c?.querySelector<HTMLElement>('[data-current="true"]');
    if (c && el) c.scrollTo({ left: el.offsetLeft - c.clientWidth / 2 + el.clientWidth / 2, behavior: 'smooth' });
  }, [currentIndex]);
  return (
    <div
      ref={box}
      className={`sm:hidden ${flat ? 'shrink-0' : 'sticky top-[var(--appbar-h)] z-30 -mx-4 -mt-4'} px-3 h-10 flex items-center gap-0.5 overflow-x-auto whitespace-nowrap bg-ink-950 border-b border-ink-800 no-scrollbar`}
      aria-label="Moves"
    >
      {moves.map((m, i) => (
        <span key={i} className="flex items-center shrink-0">
          {m.color === 'w' && <span className="px-1.5 text-xs text-ink-500 font-mono">{Math.floor(i / 2) + 1}.</span>}
          <button
            data-current={i === currentIndex}
            onClick={() => onSelect(i)}
            className={`px-2 py-1 rounded-md text-[15px] font-medium ${isNeon ? 'inline-flex items-center gap-1' : ''} ${i === currentIndex ? 'bg-brand-500/25 text-brand-200' : 'text-ink-200 active:bg-ink-800'}`}
          >
            {isNeon && CC_SHOWN.has(correctedQuality(m)) && <CcBadge quality={correctedQuality(m)} size={15} />}
            {m.san}
          </button>
        </span>
      ))}
    </div>
  );
}

function FreeMoveReviewCard({ review }: { review: ExploreReview | null }) {
  if (!review) return null;

  if (review.status === 'loading') {
    return (
      <div className="card p-0 overflow-hidden">
        <div className="flex items-center gap-3 p-4">
          <div className="w-12 h-12 rounded-full bg-gradient-to-br from-brand-400 to-brand-600 flex items-center justify-center shrink-0 shadow-lg animate-pulse">
            <Zap size={22} className="text-white" />
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-base font-semibold text-ink-100">
              {review.color === 'w' ? 'White' : 'Black'} played {review.san}
            </h3>
            <p className="text-sm text-ink-400 mt-0.5">Reviewing this move…</p>
          </div>
        </div>
      </div>
    );
  }

  if (review.status === 'error' || !review.quality) {
    return (
      <div className="card p-0 overflow-hidden">
        <div className="flex items-center gap-3 p-4">
          <div className="w-12 h-12 rounded-full bg-gradient-to-br from-brand-400 to-brand-600 flex items-center justify-center shrink-0 shadow-lg">
            <Zap size={22} className="text-white" />
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-base font-semibold text-ink-100">
              {review.color === 'w' ? 'White' : 'Black'} played {review.san}
            </h3>
            <p className="text-sm text-ink-400 mt-0.5">Couldn't reach the engine for this move.</p>
          </div>
        </div>
      </div>
    );
  }

  const meta = QUALITY_META[review.quality];
  const Icon = meta.icon;

  return (
    <div className="card p-0 overflow-hidden">
      <div className="flex items-start gap-3 p-4">
        <div className="w-12 h-12 rounded-full bg-gradient-to-br from-brand-400 to-brand-600 flex items-center justify-center shrink-0 shadow-lg">
          <Zap size={22} className="text-white" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold" style={{ backgroundColor: meta.bg, color: meta.color }}>
              <Icon size={10} />
              {meta.label}
            </span>
            {review.evalLoss != null && review.evalLoss > 0.05 && (
              <span className="text-xs font-mono font-semibold text-ink-300">+{review.evalLoss.toFixed(2)}</span>
            )}
          </div>
          <h3 className="text-base font-semibold text-ink-100">
            {review.color === 'w' ? 'White' : 'Black'} played {review.san}
          </h3>
          <p className="text-sm text-ink-400 mt-0.5">{qualityBlurb(review.quality, !!review.isBest)}</p>
        </div>
      </div>
    </div>
  );
}

function PlayerBar({ name, color, fen }: { name: string; color: 'white' | 'black'; fen?: string }) {
  return (
    <div className="flex items-center gap-2.5 sm:gap-2 px-3 py-1 sm:py-0 lg:px-0.5">
      <span
        className="sm:hidden w-9 h-9 rounded-lg flex items-center justify-center text-base font-bold shrink-0 border border-ink-600"
        style={{ backgroundColor: color === 'white' ? '#f5ecd9' : '#16251f', color: color === 'white' ? '#16251f' : '#f5ecd9' }}
      >{(name || '?').trim().charAt(0).toUpperCase()}</span>
      <span className="hidden sm:inline-block w-2.5 h-2.5 rounded-full border border-ink-600 shrink-0" style={{ backgroundColor: color === 'white' ? '#f5ecd9' : '#16251f' }} />
      <span className="text-[15px] sm:text-sm font-semibold sm:font-medium text-ink-100 sm:text-ink-200 truncate">{name}</span>
      {fen && <CapturedPieces fen={fen} color={color} />}
    </div>
  );
}

function QualityBadge({ quality }: { quality: MoveQuality }) {
  const meta = QUALITY_META[quality] || QUALITY_META.good;
  const Icon = meta.icon;
  return (
    <span className="chip inline-flex items-center gap-1" style={{ backgroundColor: meta.bg, color: meta.color }}>
      {quality === 'brilliant' || quality === 'great' ? (
        <span
          className="w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-black text-white leading-none tracking-tighter"
          style={{ backgroundColor: meta.color }}
        >
          {quality === 'brilliant' ? '!!' : '!'}
        </span>
      ) : (
        <Icon size={12} />
      )}
      {meta.label}
    </span>
  );
}

function QualityGlyph({ q, size = 20 }: { q: MoveQuality; size?: number }) {
  const icon = Math.round(size * 0.6);
  return (
    <span
      className="rounded-full flex items-center justify-center shrink-0"
      style={{ width: size, height: size, backgroundColor: QUALITY_META[q].color }}
    >
      {q === 'brilliant' && <span className="text-[9px] font-bold text-white leading-none">!!</span>}
      {q === 'great' && <span className="text-[10px] font-bold text-white leading-none">!</span>}
      {q === 'book' && <BookOpen size={icon} className="text-white" />}
      {q === 'best' && <Star size={icon} className="text-white" />}
      {q === 'excellent' && <ThumbsUp size={icon} className="text-white" />}
      {q === 'good' && <CheckCircle2 size={icon} className="text-white" />}
      {q === 'inaccuracy' && <span className="text-[9px] font-bold text-white leading-none">?!</span>}
      {q === 'mistake' && <span className="text-[10px] font-bold text-white leading-none">?</span>}
      {q === 'miss' && <XCircle size={icon} className="text-white" />}
      {q === 'blunder' && <span className="text-[9px] font-bold text-white leading-none">??</span>}
    </span>
  );
}

/** Player tile for the left column of theater mode. */
function PlayerCard({
  name, color, rating, accuracy, active, fen,
}: {
  name: string;
  color: 'white' | 'black';
  rating: number | null;
  accuracy: number;
  active: boolean;
  fen?: string;
}) {
  const isWhite = color === 'white';
  return (
    <div className="flex flex-col items-center gap-2 text-center w-full">
      <div
        className={`w-24 h-24 rounded-xl flex items-center justify-center text-4xl font-bold select-none transition-shadow ${active ? 'ring-2 ring-brand-400' : 'ring-1 ring-ink-700'}`}
        style={{ backgroundColor: isWhite ? '#f5ecd9' : '#16251f', color: isWhite ? '#16251f' : '#f5ecd9' }}
        title={active ? 'To move' : undefined}
      >
        {name.trim().charAt(0).toUpperCase() || '?'}
      </div>
      <div className="min-w-0 w-full">
        <p className="text-sm font-semibold text-ink-100 truncate" title={name}>{name}</p>
        {rating != null && <p className="text-xs font-mono text-ink-400">{rating}</p>}
      </div>
      {fen && <div className="flex justify-center"><CapturedPieces fen={fen} color={color} /></div>}
      <span className="rounded-full bg-ink-800 px-2.5 py-0.5 text-xs text-ink-300">
        {accuracy.toFixed(1)}% accuracy
      </span>
    </div>
  );
}
