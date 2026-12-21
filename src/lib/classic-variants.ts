/**
 * Classic chess variants (the ones lichess and chess.com players know), with their rules from ffish:
 * the rules library of Fairy-Stockfish (GPL-3.0, github.com/fairy-stockfish/Fairy-Stockfish), compiled to wasm.
 * Fairy-Stockfish's engine itself needs threads (SharedArrayBuffer), which the site and the app don't have,
 * so the computer opponent is our own search on top of ffish (see variant-search.ts).
 */
import Module from 'ffish-es6';
import type { FairyStockfish, Board } from 'ffish-es6';
import wasmUrl from 'ffish-es6/ffish.wasm?url';

export type VariantId =
  | 'chess960' | 'kingofthehill' | '3check' | 'atomic' | 'antichess'
  | 'horde' | 'racingkings' | 'crazyhouse' | 'torpedo' | 'extinction';

export interface VariantInfo {
  id: VariantId;
  /** ffish's variant name */
  uci: string;
  name: string;
  /** one line for the list */
  short: string;
  /** the full rules, for the game screen */
  rules: string[];
  emoji: string;
}

export const VARIANTS: VariantInfo[] = [
  { id: 'chess960', uci: 'chess', name: 'Chess960', emoji: '🎲', short: 'The back-rank pieces start in a random order. No opening theory.',
    rules: ['Normal chess rules, but the pieces behind the pawns are shuffled (the same for both sides; bishops on opposite colours, king between the rooks).', 'Castling puts the king and rook on the same squares as in normal chess: drag the king onto the rook to castle.'] },
  { id: 'kingofthehill', uci: 'kingofthehill', name: 'King of the Hill', emoji: '⛰️', short: 'Get your king to one of the 4 centre squares to win.',
    rules: ['Normal chess rules.', 'You also win by bringing your king safely to d4, e4, d5 or e5.'] },
  { id: '3check', uci: '3check', name: 'Three-check', emoji: '3️⃣', short: 'Give check three times to win.',
    rules: ['Normal chess rules.', 'You also win by giving check 3 times in the game.'] },
  { id: 'atomic', uci: 'atomic', name: 'Atomic', emoji: '💥', short: 'Every capture explodes: nearby pieces (not pawns) die too.',
    rules: ['A capture is an explosion: the capturing piece and every piece next to the square are removed, except pawns.', 'Win by blowing up the enemy king (or by checkmate). Kings cannot capture, and kings touching each other are safe from checks.'] },
  { id: 'antichess', uci: 'antichess', name: 'Antichess', emoji: '🔄', short: 'Lose all your pieces to win. Captures are forced.',
    rules: ['If you can capture, you must (any capture you like).', 'The king is a normal piece: no check, no castling, and pawns may promote to a king.', 'Win by losing all your pieces, or by having no legal move.'] },
  { id: 'horde', uci: 'horde', name: 'Horde', emoji: '🐜', short: '36 white pawns against a normal black army.',
    rules: ['White has 36 pawns and no king. Black has a normal army.', 'Black wins by capturing every white piece. White wins by checkmating the black king.', 'White pawns on the 1st rank may move two squares.'] },
  { id: 'racingkings', uci: 'racingkings', name: 'Racing Kings', emoji: '🏁', short: 'Race your king to the 8th rank. Checks are not allowed.',
    rules: ['Both sides start on the first two ranks. No pawns.', 'First king to reach the 8th rank wins (if White gets there first, Black has one move to get there too: then it is a draw).', 'You may not give check.'] },
  { id: 'crazyhouse', uci: 'crazyhouse', name: 'Crazyhouse', emoji: '🃏', short: 'Pieces you capture join your army: drop them back on the board.',
    rules: ['Normal chess rules.', 'A piece you capture goes to your hand. On your turn you may drop it on any empty square instead of moving (pawns not on the 1st or 8th rank).', 'Tap a piece in your hand, then a square.'] },
  { id: 'torpedo', uci: 'torpedo', name: 'Torpedo', emoji: '🚀', short: 'Pawns can move two squares from any rank.',
    rules: ['Normal chess rules.', 'A pawn may always move two squares forward if both are empty, not only from its starting square (en passant works after it).'] },
  { id: 'extinction', uci: 'extinction', name: 'Extinction', emoji: '🦖', short: 'Lose all pieces of one kind (e.g. both rooks) and you lose.',
    rules: ['No check or checkmate: the king is a normal piece and can be captured.', 'You lose when every piece of one kind is gone: your king, your queen, both rooks, both bishops, both knights or all your pawns.', 'Pawns may promote to a king.'] },
];

export const variantById = (id: VariantId) => VARIANTS.find((v) => v.id === id) ?? VARIANTS[0];

let ffP: Promise<FairyStockfish> | null = null;
/** ffish, loaded once (0.9 MB wasm). */
export function loadFfish(): Promise<FairyStockfish> {
  if (!ffP) {
    ffP = Module({ locateFile: () => new URL(wasmUrl, location.href).href }).then((ff) => {
      // ffish sets up its variant table when the first board is made (startingFen() is empty before that)
      new ff.Board('chess').delete();
      return ff;
    });
    ffP.catch(() => { ffP = null; });
  }
  return ffP;
}
export { wasmUrl as ffishWasmUrl };

/** A random Chess960 start position (one of 960). */
export function random960(): string {
  const back: string[] = Array(8).fill('');
  const free = () => back.map((p, i) => (p ? -1 : i)).filter((i) => i >= 0);
  const pick = (arr: number[]) => arr[Math.floor(Math.random() * arr.length)];
  back[pick([0, 2, 4, 6])] = 'b';
  back[pick([1, 3, 5, 7])] = 'b';
  back[pick(free())] = 'q';
  back[pick(free())] = 'n';
  back[pick(free())] = 'n';
  const rest = free(); // three squares left: rook, king, rook in that order
  back[rest[0]] = 'r'; back[rest[1]] = 'k'; back[rest[2]] = 'r';
  const files = 'abcdefgh';
  const rookFiles = [rest[0], rest[2]].map((i) => files[i]);
  const castle = `${rookFiles[1].toUpperCase()}${rookFiles[0].toUpperCase()}${rookFiles[1]}${rookFiles[0]}`;
  const row = back.join('');
  return `${row}/pppppppp/8/8/8/8/PPPPPPPP/${row.toUpperCase()} w ${castle} - 0 1`;
}

/** A new ffish board for the variant, at `startFen`, with `ucis` played. */
export function makeBoard(ff: FairyStockfish, v: VariantInfo, startFen: string, ucis: string[]): Board {
  const b = new ff.Board(v.uci, startFen, v.id === 'chess960');
  for (const u of ucis) if (!b.push(u)) break;
  return b;
}

/** The piece placement for chessground: no pocket ("[...]") and no promoted-piece marks ("~"). */
export const placementOf = (fen: string) => fen.split(' ')[0].replace(/\[.*\]$/, '').replace(/~/g, '');

/** Crazyhouse hands from the FEN: { w: 'QPP', b: 'n' } (piece letters, upper case). */
export function handsOf(fen: string): { w: string; b: string } {
  const m = fen.split(' ')[0].match(/\[(.*)\]$/);
  const all = m ? m[1] : '';
  return { w: all.replace(/[a-z]/g, ''), b: all.replace(/[A-Z]/g, '').toUpperCase() };
}

/** Three-check: checks still needed by each side, from ffish's "3+3" FEN field. */
export function checksLeft(fen: string): { w: number; b: number } | null {
  const m = fen.match(/ (\d)\+(\d) /);
  return m ? { w: Number(m[1]), b: Number(m[2]) } : null;
}

/** How the game ended, in words (from the side that has to move in the final position). */
export function endReason(v: VariantInfo, b: Board): string {
  const r = b.result();
  const toMove = b.turn() ? 'White' : 'Black';
  const winner = r === '1-0' ? 'White' : r === '0-1' ? 'Black' : null;
  if (!winner) {
    if (b.isInsufficientMaterial()) return 'Draw: not enough material.';
    if (b.numberLegalMoves() === 0 && !b.isCheck()) return 'Draw by stalemate.';
    return 'Draw.';
  }
  const fen = b.fen();
  const place = placementOf(fen);
  const has = (p: string) => place.includes(p);
  switch (v.id) {
    case 'kingofthehill': {
      const rows = place.split('/');
      const kingOnHill = (k: string) => [3, 4].some((r) => [3, 4].some((f) => expand(rows[r])[f] === k));
      if (kingOnHill(winner === 'White' ? 'K' : 'k')) return `${winner}'s king reached the hill.`;
      break;
    }
    case '3check': {
      const c = checksLeft(fen);
      if (c && (c.w === 0 || c.b === 0)) return `${winner} gave the third check.`;
      break;
    }
    case 'atomic':
      if (!has(winner === 'White' ? 'k' : 'K')) return `${winner} blew up the enemy king.`;
      break;
    case 'antichess':
      return b.numberLegalMoves() === 0 && place.replace(/[^A-Za-z]/g, '').length > 0
        ? `${winner} has no legal move left, and wins.`
        : `${winner} lost every piece, and wins.`;
    case 'horde':
      if (!/[A-Z]/.test(place)) return 'Black captured the whole horde.';
      break;
    case 'racingkings':
      return `${winner}'s king reached the 8th rank first.`;
    case 'extinction':
      return `${winner === 'White' ? 'Black' : 'White'} lost every piece of one kind.`;
  }
  if (b.isCheck()) return `${winner} wins by checkmate.`;
  if (b.numberLegalMoves() === 0) return `${toMove} has no legal move: ${winner} wins.`;
  return `${winner} wins.`;
}

function expand(row: string) {
  return row.replace(/\d/g, (d) => '1'.repeat(Number(d)));
}
