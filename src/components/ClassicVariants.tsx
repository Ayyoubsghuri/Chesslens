import { createElement, useEffect, useMemo, useRef, useState } from 'react';
import type { Key } from '@lichess-org/chessground/types';
import { ArrowLeft, Bot, Crown, Flag, Loader2, RotateCcw, Shuffle, Users } from 'lucide-react';
import { VariantBoard } from './VariantBoard';
import {
  VARIANTS, variantById, loadFfish, ffishWasmUrl, makeBoard, placementOf, handsOf, checksLeft, endReason, random960,
  trapdoorFallen, wallsOf, TRAPDOOR_PLY,
  type VariantId, type VariantInfo,
} from '@/lib/classic-variants';
import type { BotLevel } from '@/lib/variant-search';
import type { FairyStockfish } from 'ffish-es6';

const SAVE_KEY = 'chesslens:classic-variant:v1';

interface VGame {
  variant: VariantId;
  startFen: string;
  ucis: string[];
  sans: string[];
  /** 'both' = two players on this device */
  human: 'w' | 'b' | 'both';
  level: BotLevel;
  resigned: 'w' | 'b' | null;
}

function load(): VGame | null {
  try { const r = localStorage.getItem(SAVE_KEY); return r ? (JSON.parse(r) as VGame) : null; } catch { return null; }
}
function save(g: VGame | null) {
  try { if (g) localStorage.setItem(SAVE_KEY, JSON.stringify(g)); else localStorage.removeItem(SAVE_KEY); } catch { /* ignore */ }
}

const LEVELS: { id: BotLevel; label: string }[] = [
  { id: 'easy', label: 'Easy' }, { id: 'medium', label: 'Medium' }, { id: 'hard', label: 'Hard' },
];
const ROLE: Record<string, string> = { P: 'pawn', N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };

function PieceIcon({ letter, color, size = 30 }: { letter: string; color: 'white' | 'black'; size?: number }) {
  return (
    <span className="cg-wrap relative block" style={{ width: size, height: size }}>
      {createElement('piece', { className: `${ROLE[letter]} ${color}`, style: { width: '100%', height: '100%' } })}
    </span>
  );
}

/** "Classic" variants: Chess960, King of the Hill, Three-check, Atomic... against the computer or a friend. */
export function ClassicVariants() {
  const [game, setGame] = useState<VGame | null>(() => load());
  useEffect(() => { save(game); }, [game]);
  const [ff, setFf] = useState<FairyStockfish | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { loadFfish().then(setFf).catch((e) => setErr(String(e?.message || e))); }, []);
  const [picked, setPicked] = useState<VariantId | null>(null);
  const [level, setLevel] = useState<BotLevel>('medium');

  if (err) return <p className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-300">Could not load the variant rules: {err}</p>;
  if (game) {
    if (!ff) return <div className="flex justify-center py-16 text-ink-400"><Loader2 className="animate-spin" /></div>;
    return <VariantGame ff={ff} game={game} setGame={setGame} onLeave={() => setGame(null)} />;
  }

  if (picked) {
    const v = variantById(picked);
    const start = (human: 'w' | 'b' | 'random' | 'both') => {
      const startFen = picked === 'chess960' ? random960() : ff ? ff.startingFen(v.uci) : '';
      if (!startFen) return;
      const h = human === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : human;
      setGame({ variant: picked, startFen, ucis: [], sans: [], human: h, level, resigned: null });
      setPicked(null);
    };
    return (
      <div className="mx-auto max-w-md space-y-3">
        <button onClick={() => setPicked(null)} className="flex items-center gap-1 text-xs text-ink-400 hover:text-ink-200"><ArrowLeft size={13} /> All variants</button>
        <div className="card p-4">
          <p className="flex items-center gap-2 text-lg font-bold"><span>{v.emoji}</span> {v.name}</p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-300">{v.rules.map((r) => <li key={r}>{r}</li>)}</ul>
          <p className="mt-4 mb-1 text-xs text-ink-400">Computer strength</p>
          <div className="grid grid-cols-3 gap-1 rounded-lg bg-ink-900/50 p-0.5">
            {LEVELS.map((l) => (
              <button key={l.id} onClick={() => setLevel(l.id)} className={`rounded-md py-1.5 text-xs font-semibold ${level === l.id ? 'bg-brand-500 text-ink-900' : 'text-ink-300'}`}>{l.label}</button>
            ))}
          </div>
          <p className="mt-3 mb-1 text-xs text-ink-400">Play the computer as</p>
          <div className="grid grid-cols-3 gap-2">
            <button disabled={!ff} onClick={() => start('w')} className="btn-secondary text-sm">White</button>
            <button disabled={!ff} onClick={() => start('random')} className="btn-secondary text-sm"><Shuffle size={14} /> Random</button>
            <button disabled={!ff} onClick={() => start('b')} className="btn-secondary text-sm">Black</button>
          </div>
          <button disabled={!ff} onClick={() => start('both')} className="btn-secondary mt-2 w-full justify-center text-sm"><Users size={14} /> Two players on this device</button>
          {!ff && <p className="mt-2 flex items-center gap-1.5 text-xs text-ink-400"><Loader2 size={12} className="animate-spin" /> Loading the rules…</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-ink-400">The variants played on lichess and chess.com. Rules by Fairy-Stockfish; play the computer or a friend.</p>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {VARIANTS.map((v) => (
          <button key={v.id} onClick={() => setPicked(v.id)} className="card flex items-start gap-3 p-3 text-left transition-colors hover:bg-ink-700/60">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-500/15 text-xl">{v.emoji}</span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-ink-100">{v.name}</span>
              <span className="block text-xs text-ink-400">{v.short}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

interface Snap {
  fen: string;
  legal: string[];
  white: boolean;
  check: boolean;
  over: boolean;
  result: string;
  reason: string;
}

function snapshot(ff: FairyStockfish, v: VariantInfo, g: VGame): Snap {
  const b = makeBoard(ff, v, g.startFen, g.ucis);
  try {
    const fell = v.id === 'trapdoor' ? trapdoorFallen(ff, g.startFen, g.ucis) : null;
    if (fell) {
      const result = fell.w && fell.b ? '1/2-1/2' : fell.w ? '0-1' : '1-0';
      const reason = fell.w && fell.b ? 'Both kings fell through the trap doors: draw.'
        : `${fell.w ? 'White' : 'Black'}'s king fell through a trap door.`;
      return { fen: b.fen(), legal: [], white: b.turn(), check: false, over: true, result, reason };
    }
    const legal = b.legalMoves().split(' ').filter(Boolean);
    const over = b.isGameOver(true) || legal.length === 0;
    return {
      fen: b.fen(), legal, white: b.turn(), check: b.isCheck(), over,
      result: over ? b.result(true) : '*', reason: over ? endReason(v, b) : '',
    };
  } finally { b.delete(); }
}

function VariantGame({ ff, game, setGame, onLeave }: { ff: FairyStockfish; game: VGame; setGame: (g: VGame | null) => void; onLeave: () => void }) {
  const v = variantById(game.variant);
  const snap = useMemo(() => snapshot(ff, v, game), [ff, v, game]);
  const turn: 'w' | 'b' = snap.white ? 'w' : 'b';
  const over = snap.over || !!game.resigned;
  const humanToMove = !over && (game.human === 'both' || game.human === turn);
  const [orientation, setOrientation] = useState<'white' | 'black'>(game.human === 'b' ? 'black' : 'white');
  const [promo, setPromo] = useState<{ from: string; to: string; options: string[] } | null>(null);
  const [drop, setDrop] = useState<string | null>(null);
  const [thinking, setThinking] = useState(false);

  // The computer, in a worker.
  const worker = useRef<Worker | null>(null);
  const reqId = useRef(0);
  useEffect(() => {
    const w = new Worker(new URL('../lib/variant-bot.worker.ts', import.meta.url), { type: 'module' });
    worker.current = w;
    return () => { w.terminate(); worker.current = null; };
  }, []);

  function play(uci: string) {
    const b = makeBoard(ff, v, game.startFen, game.ucis);
    let san = uci;
    try { san = b.sanMove(uci); } catch { /* keep the UCI */ } finally { b.delete(); }
    setDrop(null);
    setGame({ ...game, ucis: [...game.ucis, uci], sans: [...game.sans, san] });
  }

  useEffect(() => {
    if (over || game.human === 'both' || game.human === turn || !worker.current) return;
    const w = worker.current;
    const id = ++reqId.current;
    setThinking(true);
    const started = Date.now();
    const onMsg = (e: MessageEvent<{ id: number; move: string | null }>) => {
      if (e.data.id !== id) return;
      w.removeEventListener('message', onMsg);
      // a short pause so an instant reply doesn't feel like a jump
      const wait = Math.max(0, 350 - (Date.now() - started));
      window.setTimeout(() => {
        if (reqId.current !== id) return;
        setThinking(false);
        if (e.data.move && snap.legal.includes(e.data.move)) play(e.data.move);
      }, wait);
    };
    w.addEventListener('message', onMsg);
    w.postMessage({ id, wasm: new URL(ffishWasmUrl, location.href).href, uci: v.uci, variant: v.id, is960: v.id === 'chess960', startFen: game.startFen, ucis: game.ucis, level: game.level });
    return () => { w.removeEventListener('message', onMsg); reqId.current++; setThinking(false); };
  }, [snap.fen, over]); // eslint-disable-line react-hooks/exhaustive-deps

  const dests = useMemo(() => {
    const map = new Map<Key, Key[]>();
    if (!humanToMove) return map;
    for (const m of snap.legal) {
      if (m.includes('@')) continue;
      const from = m.slice(0, 2) as Key, to = m.slice(2, 4) as Key;
      const arr = map.get(from) ?? [];
      if (!arr.includes(to)) arr.push(to);
      map.set(from, arr);
    }
    return map;
  }, [snap, humanToMove]);

  function onMove(from: Key, to: Key) {
    const options = snap.legal.filter((m) => m.slice(0, 4) === from + to);
    if (options.length === 0) return;
    if (options.length > 1 || options[0].length > 4) {
      const promos = options.map((m) => m[4]).filter(Boolean);
      if (promos.length > 1) { setPromo({ from, to, options: promos }); return; }
    }
    play(options[0]);
  }

  // crazyhouse: drop squares for the picked piece
  const dropSquares = useMemo(() => (drop ? snap.legal.filter((m) => m.startsWith(`${drop}@`)).map((m) => m.slice(2, 4)) : []), [drop, snap.legal]);
  const marks = useMemo(() => new Map<Key, string>(dropSquares.map((s) => [s as Key, 'vb-drop'])), [dropSquares]);
  function onSelect(sq: Key) {
    if (drop && dropSquares.includes(sq)) play(`${drop}@${sq}`);
    else if (drop) setDrop(null);
  }

  const last = game.ucis[game.ucis.length - 1];
  const lastMove: [Key, Key] | null = last
    ? last.includes('@') ? [last.slice(2, 4) as Key, last.slice(2, 4) as Key] : [last.slice(0, 2) as Key, last.slice(2, 4) as Key]
    : null;

  const hands = v.id === 'crazyhouse' ? handsOf(snap.fen) : null;
  const walls = useMemo(() => wallsOf(snap.fen), [snap.fen]);
  const boardMarks = useMemo(() => {
    if (walls.length === 0) return marks;
    const m = new Map(marks);
    for (const w of walls) m.set(w as Key, 'vb-hole');
    return m;
  }, [marks, walls]);
  const dropIn = v.id === 'trapdoor' && game.ucis.length < TRAPDOOR_PLY ? TRAPDOOR_PLY - game.ucis.length : 0;
  const checks = v.id === '3check' ? checksLeft(snap.fen) : null;
  const youAre = game.human === 'both' ? null : game.human;
  const winner = game.resigned ? (game.resigned === 'w' ? 'b' : 'w') : snap.result === '1-0' ? 'w' : snap.result === '0-1' ? 'b' : null;
  const won = youAre && winner === youAre;
  const sideName = (c: 'w' | 'b') => (c === 'w' ? 'White' : 'Black');

  const hand = (c: 'w' | 'b') => {
    if (!hands) return null;
    const letters = hands[c];
    const counts = [...'QRBNP'].map((p) => [p, [...letters].filter((x) => x === p).length] as const).filter(([, n]) => n > 0);
    const mine = humanToMove && turn === c;
    return (
      <div className="flex min-h-[40px] items-center gap-1.5 rounded-lg bg-ink-800/70 px-2 py-1">
        <span className="w-12 text-[11px] text-ink-400">{sideName(c)}</span>
        {counts.length === 0 && <span className="text-xs text-ink-500">no pieces in hand</span>}
        {counts.map(([p, n]) => (
          <button key={p} disabled={!mine} onClick={() => setDrop(drop === p ? null : p)}
            className={`relative rounded-md p-0.5 ${drop === p && mine ? 'bg-brand-500/40 ring-2 ring-brand-400' : mine ? 'hover:bg-ink-700' : 'opacity-80'}`}>
            <PieceIcon letter={p} color={c === 'w' ? 'white' : 'black'} />
            {n > 1 && <span className="absolute -right-1 -top-1 rounded-full bg-ink-950 px-1 text-[10px] font-bold text-ink-100">{n}</span>}
          </button>
        ))}
      </div>
    );
  };
  const topSide: 'w' | 'b' = orientation === 'white' ? 'b' : 'w';

  return (
    <div className="vt-game mx-auto grid max-w-6xl gap-4 lg:grid-cols-[minmax(0,560px)_1fr]">
      <div className="min-w-0 space-y-2">
        {hand(topSide)}
        <div className="neon-board relative overflow-hidden rounded-lg">
          <VariantBoard fen={placementOf(snap.fen)} orientation={orientation} turn={turn} movable={humanToMove ? turn : null}
            dests={dests} lastMove={lastMove} marks={boardMarks} onMove={onMove} onSelect={onSelect} />
          {promo && (
            <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/50">
              <div className="flex gap-2 rounded-xl bg-ink-800 p-3">
                {promo.options.map((t) => (
                  <button key={t} onClick={() => { const p = promo; setPromo(null); play(p.from + p.to + t); }} className="rounded-lg bg-ink-700 p-1.5 hover:bg-ink-600">
                    <PieceIcon letter={t.toUpperCase()} color={turn === 'w' ? 'white' : 'black'} size={40} />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        {hand(topSide === 'w' ? 'b' : 'w')}
        <div className="flex items-center gap-2 text-sm">
          {!over && (
            <span className="font-semibold text-ink-100">
              {thinking ? <span className="flex items-center gap-1.5"><Loader2 size={14} className="animate-spin" /> The computer is thinking…</span>
                : humanToMove ? `${game.human === 'both' ? `${sideName(turn)} to move` : 'Your move'}${snap.check ? ': check!' : ''}` : ''}
            </span>
          )}
          <button onClick={() => setOrientation((o) => (o === 'white' ? 'black' : 'white'))} className="ml-auto flex items-center gap-1 rounded-md px-2 py-1 text-xs text-ink-300 hover:bg-ink-700"><RotateCcw size={13} /> Flip</button>
        </div>
      </div>

      <div className="min-w-0 space-y-3">
        <div className="rounded-xl border border-ink-700 bg-ink-800/70 p-3">
          <p className="flex items-center gap-2 font-semibold"><span>{v.emoji}</span> {v.name}
            <span className="ml-auto flex items-center gap-1 text-xs font-normal text-ink-400">{game.human === 'both' ? <><Users size={13} /> Two players</> : <><Bot size={13} /> Computer · {game.level}</>}</span>
          </p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-ink-300">{v.rules.map((r) => <li key={r}>{r}</li>)}</ul>
          {v.id === 'trapdoor' && !over && (
            <p className={`mt-2 rounded-lg px-2.5 py-1.5 text-sm ${dropIn > 0 && dropIn <= 6 ? 'bg-red-500/15 text-red-200' : 'bg-ink-900/60 text-brand-200'}`}>
              {dropIn > 0
                ? `The trap doors open in ${dropIn} half-move${dropIn === 1 ? '' : 's'} (after Black's 12th move). Get off the edge!`
                : 'The outer ring has fallen: the game goes on in the 6×6 middle.'}
            </p>
          )}
          {checks && (
            <p className="mt-2 rounded-lg bg-ink-900/60 px-2.5 py-1.5 text-sm text-brand-200">Checks given: White {3 - checks.w}/3 · Black {3 - checks.b}/3</p>
          )}
        </div>

        {over && (
          <div className={`rounded-xl border p-4 ${won ? 'border-brand-500/40 bg-brand-500/10' : 'border-ink-600 bg-ink-800/70'}`}>
            <p className="flex items-center gap-2 text-lg font-bold"><Crown size={18} className="text-brand-300" />
              {!winner ? 'Draw' : youAre ? (won ? 'You win!' : 'You lose') : `${sideName(winner)} wins`}
            </p>
            <p className="mt-1 text-sm text-ink-200">{game.resigned ? `${sideName(game.resigned)} resigned.` : snap.reason}</p>
            <div className="mt-3 flex gap-2">
              <button onClick={() => setGame({ ...game, startFen: v.id === 'chess960' ? random960() : game.startFen, ucis: [], sans: [], resigned: null })} className="btn-primary text-sm">Rematch</button>
              <button onClick={onLeave} className="btn-secondary text-sm">Other variants</button>
            </div>
          </div>
        )}

        <div className="rounded-xl border border-ink-700 bg-ink-800/70 p-3">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-400">Moves</p>
          {game.sans.length === 0 ? <p className="text-sm text-ink-500">No moves yet.</p> : (
            <ol className="grid max-h-48 grid-cols-[auto_1fr_1fr] gap-x-3 gap-y-0.5 overflow-y-auto font-mono text-sm">
              {Array.from({ length: Math.ceil(game.sans.length / 2) }, (_, i) => (
                <li key={i} className="contents">
                  <span className="text-ink-500">{i + 1}.</span>
                  <span className="text-ink-100">{game.sans[i * 2]}</span>
                  <span className="text-ink-100">{game.sans[i * 2 + 1] ?? ''}</span>
                </li>
              ))}
            </ol>
          )}
        </div>

        {!over && (
          <div className="flex gap-2">
            <button onClick={() => { if (window.confirm('Resign this game?')) setGame({ ...game, resigned: game.human === 'both' ? turn : game.human }); }} className="btn-secondary text-sm"><Flag size={14} /> Resign</button>
            <button onClick={onLeave} className="btn-secondary text-sm"><ArrowLeft size={14} /> Other variants</button>
          </div>
        )}
      </div>
    </div>
  );
}
