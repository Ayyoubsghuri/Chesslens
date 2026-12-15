import { Chess } from 'chess.js';
import type { AnalyzedMove, EngineEval, ImportedGame, MoveQuality, OpeningInfo, PieceColor } from './types';
import { analyzePositions, evalToPawns, evalToWinChance, resetEngine } from './engine';
import { getMoveHistory } from './pgn';
import { BookWalker } from './openings';
import { detectSacrifice, brilliantSacrifice, leavesPieceEnPrise } from './sacrifice';
import { markOnlyMoves } from './only-move';
import { appRules as isNeon } from '@/skin';
import { accuracyFromLosses, moveLosses } from './accuracy-model';

/**
 * Tuned to land close to Chess.com Game Review with in-browser Stockfish lite.
 *
 * Chess.com runs much deeper server-side Stockfish, so the same move often
 * shows a larger win%-loss there than here. We compensate with:
 *   1. A small depth-compensation multiplier on win%-loss
 *   2. Stricter classification thresholds
 *   3. A harsher power-mean (p = 0.3) so mistakes pull accuracy down more
 *
 * You still will not match Chess.com move-for-move; aim for same ranking and
 * accuracy within ~3–5 points on most games.
 */

/** Lichess per-move accuracy curve from win%-loss points. */
function moveAccuracyFromWinLoss(winPercentLoss: number): number {
  const raw = 103.1668 * Math.exp(-0.04354 * winPercentLoss) - 3.1669;
  return Math.max(0, Math.min(100, raw));
}

/** White's win% reframed from the mover's perspective. */
function winPercentFor(ev: EngineEval, color: PieceColor): number {
  const whiteWin = evalToWinChance(ev);
  return color === 'w' ? whiteWin : 100 - whiteWin;
}

/**
 * Depth compensation: lite SF underestimates tactical swings vs Chess.com.
 * Scale win%-loss up slightly so classification + accuracy behave closer to
 * a deeper engine. Clamp so we never invent absurd losses.
 */
function effectiveWinLoss(raw: number): number {
  return Math.min(100, raw * 1.25);
}

export function classifyMove(
  evalBefore: EngineEval,
  evalAfter: EngineEval,
  playedMove: string,
  color: PieceColor,
  isBook: boolean,
  san: string,
  fenBefore: string,
): { quality: MoveQuality; delta: number; isBest: boolean; evalLoss: number; winPercentLoss: number } {
  const beforePawns = evalToPawns(evalBefore);
  const afterPawns = evalToPawns(evalAfter);
  const delta = Math.abs(beforePawns - afterPawns);

  const sign = color === 'w' ? 1 : -1;
  const evalLoss = Math.max(0, sign * (beforePawns - afterPawns));

  const winBefore = winPercentFor(evalBefore, color);
  const winAfter = winPercentFor(evalAfter, color);
  const rawWinLoss = Math.max(0, winBefore - winAfter);
  // Store the compensated value so accuracy + UI both use the same number
  const winPercentLoss = effectiveWinLoss(rawWinLoss);

  const isBest = evalBefore.bestMove !== null && playedMove === evalBefore.bestMove;

  if (isBook) {
    return { quality: 'book', delta, isBest, evalLoss, winPercentLoss };
  }

  // Miss: winning position given away
  const playerMate =
    evalBefore.mate !== null
      ? color === 'w'
        ? evalBefore.mate
        : -evalBefore.mate
      : null;
  const hadForcedWin = playerMate !== null && playerMate > 0;
  const hadWin = hadForcedWin || winBefore > 80;

  // Chess.com "Miss": a winning / clearly better position, or a sharp tactical blow
  // (typically a sacrifice, i.e. a missed brilliant), was available and the player
  // did not play it, BUT the position is still playable afterwards.
  // If the move instead leaves the player worse/losing it is a mistake/blunder, not a miss.
  let missedSacrifice = false;
  if (!isBest && !hadWin && winBefore >= 55 && evalBefore.bestMove && winPercentLoss > 8) {
    // evalBefore.continuation starts with the best move itself; the sacrifice check
    // wants the line AFTER it, so drop the first token.
    const bestLine = (evalBefore.continuation ?? '').split(/\s+/).filter(Boolean);
    if (bestLine[0] === evalBefore.bestMove) {
      missedSacrifice = detectSacrifice(
        fenBefore,
        evalBefore.bestMove,
        bestLine.slice(1).join(' '),
        color,
      );
    }
  }
  const stillPlayable = winAfter >= 35;
  if ((hadWin || missedSacrifice) && !isBest && winPercentLoss > 6 && stillPlayable) {
    return { quality: 'miss', delta, isBest, evalLoss, winPercentLoss };
  }

  // Brilliant: a sacrifice of a valuable piece (knight, bishop, rook or queen; not a trade) that pays off:
  // it leads to checkmate, wins back a more valuable piece, or leaves a clearly better position.
  //  - it is the best move, or within 1.5 win% of it (depth-12 can disagree with itself on top-1 in sharp positions)
  //  - not a promotion
  //  - when the mover was already winning big, only a sacrifice that forces mate counts
  // (Only the label changes: accuracy is computed from the win% loss, not from the label.)
  const nearBest = isBest || rawWinLoss < 1.5;
  const isPromotion = playedMove.length > 4;
  if (nearBest && !isPromotion) {
    const moverMate = evalAfter.mate !== null ? (color === 'w' ? evalAfter.mate : -evalAfter.mate) : null;
    // App: the line's captures are played out, and a move that leaves you losing is never brilliant (Chess.com).
    const payoff = brilliantSacrifice(fenBefore, playedMove, evalAfter.continuation, color, moverMate !== null && moverMate > 0, winAfter, 10, 60, false, isNeon);
    // App: brilliants are decided afterwards by markChesscomBrilliants (stricter, Chess.com rules)
    if (payoff && !isNeon && (payoff === 'mate' || (!hadForcedWin && winBefore < 85))) {
      return { quality: 'brilliant', delta, isBest, evalLoss, winPercentLoss };
    }
  }

  // Great (rare; only on best moves)
  if (isBest) {
    const foundCrushing = winBefore < 55 && winAfter > 90 && rawWinLoss < 0.5;
    if (foundCrushing) return { quality: 'great', delta, isBest, evalLoss, winPercentLoss };
  }

  // Stricter thresholds (Chess.com-like)
  if (winPercentLoss < 0.4) return { quality: 'best', delta, isBest, evalLoss, winPercentLoss };
  if (winPercentLoss < 1.2) return { quality: 'excellent', delta, isBest, evalLoss, winPercentLoss };
  if (winPercentLoss < 2.5) return { quality: 'good', delta, isBest, evalLoss, winPercentLoss };
  if (winPercentLoss < 6) return { quality: 'inaccuracy', delta, isBest, evalLoss, winPercentLoss };
  if (winPercentLoss < 12) return { quality: 'mistake', delta, isBest, evalLoss, winPercentLoss };
  return { quality: 'blunder', delta, isBest, evalLoss, winPercentLoss };
}

/**
 * Analyze a whole game.
 *
 * Speed-ups vs. the old sequential version:
 *   1. Every position is searched exactly ONCE. Move i's "before" eval is
 *      move i-1's "after" eval (same position), so we no longer search each
 *      position twice.
 *   2. All positions are known up front from the PGN, so they're handed to
 *      the engine worker pool in one batch and searched in parallel.
 *
 * Results are identical to the old code at the same depth; only the time
 * taken changes. `onProgress(done, total)` counts positions (moves + 1).
 *
 * After classification, a short second pass (markOnlyMoves) re-searches only
 * the candidate "best" moves with 2 engine lines and upgrades the ones where
 * every alternative is clearly worse to 'great' (the only move that works).
 */
export async function analyzeGame(
  game: ImportedGame,
  depth: number,
  onProgress?: (current: number, total: number) => void,
): Promise<AnalyzedMove[]> {
  await resetEngine();
  const history = getMoveHistory(game.pgn);
  if (history.length === 0) return [];

  // Pass 1: walk the game once (cheap, no engine) to collect every position.
  // fens[0] = start position, fens[i + 1] = position after move i.
  // Start from the game's own first position (handles [FEN]/[SetUp] games too).
  const startFen: string = history[0].before ?? new Chess().fen();
  const walker = new Chess(startFen);
  const fens: string[] = [walker.fen()];
  const standardStart = startFen.startsWith('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w');
  for (const move of history) {
    walker.move(move.san);
    fens.push(walker.fen());
  }

  // Pass 2: search all positions in parallel across the worker pool.
  // Results come back in order; a position that failed is null.
  const evals = await analyzePositions(fens, depth, onProgress);

  // Diagnostics: positions the engine could not evaluate are skipped in the accuracy, so tell the app.
  const failed = evals.filter((e) => !e).length;
  if (failed > 0 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('chesslens:engine-warning', { detail: { failed, total: evals.length, depth } }));
  }

  // Pass 3: classify (pure CPU, effectively instant).
  const analyzed: AnalyzedMove[] = [];
  const book = new BookWalker();

  for (let i = 0; i < history.length; i++) {
    const move = history[i];
    const color: PieceColor = move.color;
    const fenBefore = fens[i];
    const fenAfter = fens[i + 1];
    const evalBefore = evals[i];
    const evalAfter = evals[i + 1];

    const isBook = standardStart ? book.step(move.lan) : false;
    const opening = isBook ? book.current() : null;

    if (evalBefore && evalAfter) {
      const { quality, delta, isBest, evalLoss, winPercentLoss } = classifyMove(
        evalBefore,
        evalAfter,
        move.lan,
        color,
        isBook,
        move.san,
        fenBefore,
      );
      analyzed.push({
        index: i,
        color,
        san: move.san,
        fenBefore,
        fenAfter,
        evalBefore,
        evalAfter,
        quality,
        evalDelta: delta,
        evalLoss,
        winPercentLoss,
        isBestMove: isBest,
        isCheck: move.san.includes('+'),
        opening,
      });
    } else {
      analyzed.push({
        index: i,
        color,
        san: move.san,
        fenBefore,
        fenAfter,
        evalBefore,
        evalAfter,
        quality: isBook ? 'book' : 'good',
        evalDelta: null,
        evalLoss: null,
        winPercentLoss: null,
        isBestMove: false,
        isCheck: move.san.includes('+'),
        opening,
      });
    }
  }

  // Pass 4: "great" = the only move that works. Re-searches candidate
  // positions with 2 lines. Never let a failure here break the analysis.
  try {
    await markOnlyMoves(analyzed, depth, (done, total) =>
      onProgress?.(fens.length + done, fens.length + total),
    );
  } catch (e) {
    console.warn('Only-move detection skipped', e);
  }

  // Sacrifices that led to the game's checkmate (the engine's short line may not see the mate yet).
  markGameSacrifices(analyzed);
  // App: Chess.com's wider brilliant rule (labels only).
  if (isNeon) { markChesscomBrilliants(analyzed); markAppLabels(analyzed); }

  return analyzed;
}

export function getOpening(moves: AnalyzedMove[]): OpeningInfo | null {
  for (let i = moves.length - 1; i >= 0; i--) {
    if (moves[i].opening) return moves[i].opening;
  }
  return null;
}

/**
 * Game accuracy in the style of Chess.com's Game Review. The model (a curve fitted on real Chess.com reviews,
 * and re-fitted on every game where the app learns Chess.com's real number) lives in accuracy-model.ts.
 */
export function computeAccuracy(moves: AnalyzedMove[]): { white: number; black: number } {
  if (moves.length === 0) return { white: 0, black: 0 };
  return accuracyFromLosses(moveLosses(moves));
}

export function computeACPL(moves: AnalyzedMove[]): { white: number; black: number } {
  let whiteSum = 0,
    whiteCount = 0,
    blackSum = 0,
    blackCount = 0;
  for (const m of moves) {
    if (m.evalLoss === null || m.quality === 'book') continue;
    const cpl = Math.round(m.evalLoss * 100);
    if (m.color === 'w') {
      whiteSum += cpl;
      whiteCount++;
    } else {
      blackSum += cpl;
      blackCount++;
    }
  }
  return {
    white: whiteCount ? Math.round(whiteSum / whiteCount) : 0,
    black: blackCount ? Math.round(blackSum / blackCount) : 0,
  };
}

export function countByQuality(moves: AnalyzedMove[]) {
  return {
    blunders: moves.filter((m) => m.quality === 'blunder').length,
    mistakes: moves.filter((m) => m.quality === 'mistake').length,
    inaccuracies: moves.filter((m) => m.quality === 'inaccuracy').length,
    bestMoves: moves.filter((m) => m.quality === 'best').length,
    greatMoves: moves.filter((m) => m.quality === 'great').length,
    brilliantMoves: moves.filter((m) => m.quality === 'brilliant').length,
    excellentMoves: moves.filter((m) => m.quality === 'excellent').length,
    goodMoves: moves.filter((m) => m.quality === 'good').length,
    missMoves: moves.filter((m) => m.quality === 'miss').length,
    bookMoves: moves.filter((m) => m.quality === 'book').length,
  };
}

/**
 * Brilliant from the game itself: a sound move (good or better) that gives up a valuable piece (knight, bishop, rook or
 * queen), the opponent takes it on the very next move, and the game then ends with the sacrificing side delivering
 * checkmate within the next few moves. The engine's own line is often too short to see that mate (it shows "-6" rather
 * than "mate in 4"), so this looks at what actually happened on the board.
 * Only labels change (in place): accuracy comes from each move's win% loss and does not use the labels.
 * Returns how many moves were upgraded.
 */
export function markGameSacrifices(moves: AnalyzedMove[], maxPlies = 12): number {
  let changed = 0;
  const GOOD: MoveQuality[] = ['best', 'great', 'excellent', 'good'];
  for (let i = 0; i < moves.length - 1; i++) {
    const m = moves[i];
    if (!GOOD.includes(m.quality) || (m.winPercentLoss ?? 0) >= 2.5) continue;
    if (gameMateSacrifice(moves, i, maxPlies)) {
      m.quality = 'brilliant';
      changed++;
    }
  }
  return changed;
}

/** Move i gave up a valuable piece and the game itself ended in mate by the sacrificing side within `maxPlies`. */
function gameMateSacrifice(moves: AnalyzedMove[], i: number, maxPlies = 12): boolean {
  const m = moves[i];
  try {
    const played = new Chess(m.fenBefore).move(m.san);
    if (!played || played.promotion) return false;
    const line: string[] = [];
    for (const n of moves.slice(i + 1, i + 1 + maxPlies)) {
      const r = new Chess(n.fenBefore).move(n.san);
      if (!r) break;
      line.push(r.from + r.to + (r.promotion ?? ''));
    }
    if (brilliantSacrifice(m.fenBefore, played.from + played.to, line.join(' '), m.color, false, 0, maxPlies) !== 'mate') return false;
    if (!isNeon) return true;
    // App (Chess.com): the mate must come from the sacrifice, not from the opponent blundering afterwards,
    // and the engine must rate the sacrifice itself as (nearly) the best move.
    if ((m.winPercentLoss ?? 0) >= 1 || !m.evalAfter || winPercentFor(m.evalAfter, m.color) < 50) return false;
    let mated = false;
    for (const n of moves.slice(i + 1, i + 1 + maxPlies)) {
      if (n.color !== m.color && ['inaccuracy', 'mistake', 'blunder', 'miss'].includes(n.quality)) return false;
      if (n.san.includes('#')) { mated = true; break; }
    }
    return mated;
  } catch {
    return false;
  }
}

/**
 * App only — Chess.com's brilliant: a real sacrifice of a valuable piece (same detection as everywhere: the opponent
 * takes a knight, bishop, rook or queen right away and it is not simply traded back) played as the best move or
 * within a hair of it, after which the mover is NOT worse. Unlike the website rule it also counts:
 *   - sacrifices made while already winning (e.g. a rook given to break open the king when +7),
 *   - sacrifices that only save the game (the one move that holds the draw).
 * Labels only, in place (accuracy uses the win% loss, never the label). Returns how many moves were upgraded.
 */
export function markChesscomBrilliants(moves: AnalyzedMove[]): number {
  let changed = 0;
  const GOOD: MoveQuality[] = ['best', 'great', 'excellent', 'good'];
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    if (m.quality === 'brilliant') {
      // re-check labels saved by older versions (e.g. a losing recapture once read as "material won")
      if (!appBrilliant(m) && !gameMateSacrifice(moves, i)) {
        m.quality = m.isBestMove || (m.winPercentLoss ?? 0) < 0.4 ? 'best' : 'excellent';
        changed++;
      }
      continue;
    }
    if (GOOD.includes(m.quality) && appBrilliant(m)) { m.quality = 'brilliant'; changed++; }
  }
  return changed;
}

function appBrilliant(m: AnalyzedMove): boolean {
  if (!m.evalBefore || !m.evalAfter) return false;
  try {
    const played = new Chess(m.fenBefore).move(m.san);
    if (!played || played.promotion) return false;
    const winBefore = winPercentFor(m.evalBefore, m.color);
    const winAfter = winPercentFor(m.evalAfter, m.color);
    const rawLoss = Math.max(0, winBefore - winAfter);
    const isBest = m.isBestMove || (m.evalBefore.bestMove ?? '').slice(0, 4) === played.from + played.to;
    // Chess.com: the best move (or within a hair of it) ...
    if (!isBest && rawLoss >= 0.5) return false;
    const moverMate = m.evalAfter.mate !== null ? (m.color === 'w' ? m.evalAfter.mate : -m.evalAfter.mate) : null;
    const mating = moverMate !== null && moverMate > 0;
    // ... not when you were already completely winning anyway (unless it forces mate) ...
    if (!mating && winBefore >= 90) return false;
    // ... and you must stand clearly well afterwards, not just "not lost".
    if (!mating && winAfter < 55) return false;
    if (brilliantSacrifice(m.fenBefore, played.from + played.to, m.evalAfter.continuation, m.color, mating, winAfter, 10, 65, true, true)) return true;
    // a piece left hanging that the opponent must not take (e.g. a queen move ignoring an attacked rook, mating instead)
    if (!mating && winAfter < 60) return false;
    const reply = m.evalAfter.bestMove ?? m.evalAfter.continuation.split(/\s+/)[0];
    return leavesPieceEnPrise(m.fenBefore, played.from + played.to + (played.promotion ?? ''), m.color, reply);
  } catch {
    return false;
  }
}

/**
 * App only — extra annotation labels (labels only: accuracy never reads them):
 *   □  forced      the only legal move
 *   ?□ forcedLoss  the only legal move, and the position is lost (every move loses)
 *   !? interesting not the engine's top move and a little worse, but it sets a real trap: it offers a piece that the
 *                  opponent must not take, or makes a sacrifice that is sound enough to play
 *   N  novelty     the first sound move after the game leaves known opening theory (when there was some theory)
 * Returns how many moves changed.
 */
export function markAppLabels(moves: AnalyzedMove[]): number {
  let changed = 0;
  const set = (m: AnalyzedMove, q: MoveQuality) => { if (m.quality !== q) { m.quality = q; changed++; } };
  let bookPlies = 0;
  let noveltyDone = false;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    if (m.quality === 'book') { bookPlies++; continue; }
    let legal = 2;
    try { legal = new Chess(m.fenBefore).moves().length; } catch { /* keep */ }
    if (legal === 1) {
      // ?□ when the only move leaves the mover lost (no move could save it), □ otherwise
      const lost = !!m.evalAfter && winPercentFor(m.evalAfter, m.color) < 10;
      set(m, lost ? 'forcedLoss' : 'forced');
      continue;
    }
    // novelty: the first move out of theory, after at least 3 moves each of known theory, if it is sound
    if (!noveltyDone && bookPlies >= 6 && i > 0 && moves[i - 1].quality === 'book') {
      noveltyDone = true;
      if (['best', 'excellent', 'good', 'great'].includes(m.quality)) { set(m, 'novelty'); continue; }
    }
    if (['good', 'excellent', 'inaccuracy'].includes(m.quality) && isInteresting(m)) set(m, 'interesting');
  }
  return changed;
}

function isInteresting(m: AnalyzedMove): boolean {
  if (!m.evalBefore || !m.evalAfter || m.isBestMove) return false;
  try {
    const played = new Chess(m.fenBefore).move(m.san);
    if (!played || played.promotion) return false;
    const winBefore = winPercentFor(m.evalBefore, m.color);
    const winAfter = winPercentFor(m.evalAfter, m.color);
    const loss = winBefore - winAfter;
    // a small price (not the best, not a real mistake), and the game is still fine for the mover
    if (loss < 1 || loss > 9 || winAfter < 35) return false;
    const uci = played.from + played.to;
    const reply = m.evalAfter.bestMove ?? m.evalAfter.continuation.split(/\s+/)[0];
    if (leavesPieceEnPrise(m.fenBefore, uci, m.color, reply)) return true;
    return !!brilliantSacrifice(m.fenBefore, uci, m.evalAfter.continuation, m.color, false, winAfter, 10, 35, true, true);
  } catch {
    return false;
  }
}
